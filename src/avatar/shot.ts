// The "shot": the still picture an avatar clip is animated from. Plain portrait, a portrait re-framed upright,
// or the person composited into a room. Also locates the face so the render stage can crop and zoom.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, extname, join } from "node:path";
import { z } from "zod";
import type { Llm } from "../llm/types.js";
import type { Settings } from "../core/settings.js";
import type { ProjectStore } from "../core/store.js";
import type { Aspect, Character, FaceBox } from "../core/types.js";
import { LAYOUT } from "../core/paths.js";
import { ffmpeg, mediaTypeFromExt } from "../core/media.js";
import { SafetyRejection, generateImageOpenRouter } from "../core/openrouter.js";

export const SHOT_SUBDIR = `${LAYOUT.avatarDir}/shots`;
export const SHARPEN_FILTER = "unsharp=5:5:0.6";

export interface ShotCost {
  model: string;
  usd: number;
  estimated: boolean;
}

export interface ShotRequest {
  store: ProjectStore;
  settings: Settings;
  character: Character;
  settingId: string | null;
  aspect: Aspect;
  signal?: AbortSignal;
  onCost?: (c: ShotCost) => void;
}

export interface Shot {
  /** Absolute path of the finished still. */
  path: string;
  /** "portrait" is the character's own image, used as-is. */
  how: "portrait" | "reframed" | "room";
}

const fileStamp = (p: string): string => {
  const s = statSync(p);
  return `${p}|${s.size}|${Math.round(s.mtimeMs)}`;
};

/** Cache file name: changes when the portrait, the room image, the aspect or the image model changes. */
export function shotCacheName(character: Character, settingId: string | null, aspect: Aspect, portrait: string, room: string | null, model: string): string {
  const h = createHash("sha1")
    .update([fileStamp(portrait), room ? fileStamp(room) : "", aspect, model].join("\n"))
    .digest("hex")
    .slice(0, 8);
  const safe = (s: string) => s.replace(/[^\w-]+/g, "_");
  return `${safe(character.id)}-${safe(settingId ?? "none")}-${aspect.replace(":", "x")}-${h}.png`;
}

export const reframePrompt = (aspect: Aspect) =>
  `Edit the reference photo so it becomes a ${aspect === "9:16" ? "tall, upright phone-screen" : "wide"} composition. ` +
  `Keep the very same person: identical face, hair, skin, clothing and expression. Extend the surroundings naturally to fill the ` +
  `new frame, keep the person centred and facing the camera at the same distance, with natural lighting. Do not add text, logos or other people.`;

export const compositePrompt = (aspect: Aspect, roomName: string) =>
  `Two reference pictures are supplied. The first shows a person, the second shows an empty room (${roomName}). ` +
  `Make one photo of that exact person sitting or standing in that exact room, as if filmed on a webcam: same face, hair, ` +
  `skin and clothing as the first picture; same furniture, colours and lighting as the second. Keep the person centred, ` +
  `facing the camera, head and shoulders clearly visible, in a ${aspect === "9:16" ? "tall, upright" : "wide"} frame. ` +
  `Do not add text, logos or extra people.`;

async function makeImage(req: ShotRequest, prompt: string, refs: string[]): Promise<{ bytes: Buffer }> {
  const { settings } = req;
  const models = [settings.models.image, settings.models.imageFallback].filter((m, i, a) => !!m && a.indexOf(m) === i);
  let lastErr: unknown;
  for (const model of models) {
    try {
      const r = await generateImageOpenRouter(settings.keys.openRouter, { model, prompt, aspectRatio: req.aspect, referencePaths: refs, signal: req.signal });
      const usd = r.estimated ? settings.prices.imageUsd : r.usd;
      req.onCost?.({ model: r.model, usd, estimated: r.estimated });
      return { bytes: r.bytes };
    } catch (e) {
      if (req.signal?.aborted) throw e;
      lastErr = e;
      // Any failure (a safety refusal, an outage, a bad model id) is worth one try on the fallback model.
      if (!(e instanceof SafetyRejection) && models.indexOf(model) === models.length - 1) break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("image generation failed");
}

/** Lightly sharpen a still (webcam look). Writes `out` as PNG. */
export async function sharpen(src: string, out: string, signal?: AbortSignal): Promise<void> {
  await ffmpeg(["-i", src, "-vf", SHARPEN_FILTER, "-frames:v", "1", out], signal);
}

/** Build (or fetch from cache) the still for one (character, room, aspect). */
export async function ensureShot(req: ShotRequest): Promise<Shot> {
  const portrait = req.character.portraitPath;
  if (!portrait || !existsSync(portrait)) throw new Error("the character has no portrait image");
  const room = req.settingId ? req.character.rooms.find((r) => r.id === req.settingId) ?? null : null;
  const roomPath = room && existsSync(room.imagePath) ? room.imagePath : null;

  const dir = req.store.ensureDir(SHOT_SUBDIR);
  if (!roomPath && req.aspect === "16:9") {
    // copy it into the project: the render's asset server only serves files inside the project folder
    const copy = join(dir, `portrait${extname(portrait).toLowerCase()}`);
    if (!existsSync(copy)) copyFileSync(portrait, copy);
    return { path: copy, how: "portrait" };
  }

  const out = join(dir, shotCacheName(req.character, roomPath ? req.settingId : null, req.aspect, portrait, roomPath, req.settings.models.image));
  if (existsSync(out)) return { path: out, how: roomPath ? "room" : "reframed" };

  if (!roomPath) {
    const { bytes } = await makeImage(req, reframePrompt(req.aspect), [portrait]);
    writeFileSync(out, bytes);
    return { path: out, how: "reframed" };
  }
  const { bytes } = await makeImage(req, compositePrompt(req.aspect, room!.name), [portrait, roomPath]);
  const raw = out.replace(/\.png$/, `.raw${extname(out)}`);
  mkdirSync(dirname(raw), { recursive: true });
  writeFileSync(raw, bytes);
  try {
    await sharpen(raw, out, req.signal);
  } catch (e) {
    if (req.signal?.aborted) throw e;
    copyFileSync(raw, out); // sharpening is cosmetic; keep the unsharpened composite
  }
  return { path: out, how: "room" };
}

// ---------------------------------------------------------------------------------------------------------------
// Face location

const FaceSchema = z.object({
  found: z.boolean(),
  x: z.number().default(0),
  y: z.number().default(0),
  w: z.number().default(0),
  h: z.number().default(0),
});

/** Fit a box (fractions, top-left origin) inside the image. Null when it is empty or not a number. */
export function clampFace(f: { found?: boolean; x: number; y: number; w: number; h: number }): FaceBox | null {
  if (f.found === false) return null;
  const nums = [f.x, f.y, f.w, f.h];
  if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
  const w = Math.min(1, f.w);
  const h = Math.min(1, f.h);
  if (w <= 0 || h <= 0) return null;
  const x = Math.min(1 - w, Math.max(0, f.x));
  const y = Math.min(1 - h, Math.max(0, f.y));
  return { x: round4(x), y: round4(y), w: round4(w), h: round4(h) };
}
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** Ask the cheap vision model for the face box. Failures give null; the render then uses a default framing. */
export async function locateFace(llm: Llm, imagePath: string, signal?: AbortSignal): Promise<FaceBox | null> {
  try {
    const { object } = await llm.object({
      role: "visionCheap",
      schema: FaceSchema,
      name: "face_box",
      temperature: 0,
      signal,
      timeoutMs: 60_000,
      system:
        "You find the main face in a picture. Reply only with the JSON object. Coordinates are fractions of the picture's width " +
        "and height, measured from the top-left corner. The box runs from the hairline down to the chin and from ear to ear.",
      prompt:
        "Where is the face of the person who is the main subject? Give found=false if no real face is visible. " +
        "Otherwise give x and y (top-left corner of the box) and w and h (its size), all between 0 and 1.",
      images: [{ mediaType: mediaTypeFromExt(imagePath), data: readFileSync(imagePath) }],
    });
    return clampFace(object);
  } catch (e) {
    if (signal?.aborted) throw e;
    return null;
  }
}

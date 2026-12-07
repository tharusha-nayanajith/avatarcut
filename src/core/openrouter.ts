// Raw OpenRouter HTTP for media (images and video jobs). Chat goes through src/llm.
import { readFileSync } from "node:fs";
import { sleep } from "./pool.js";
import { extFromMediaType, mediaTypeFromExt } from "./media.js";

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
export const APP_HEADERS = { "HTTP-Referer": "https://github.com/tharusha-nayanajith/avatarcut", "X-Title": "AvatarCut" };

export function orHeaders(key: string | undefined): Record<string, string> {
  if (!key) throw new Error("No OpenRouter key. Set OPENROUTER_API_KEY in .env or keys.openRouter in settings.");
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...APP_HEADERS };
}

export const dataUri = (path: string) => `data:${mediaTypeFromExt(path)};base64,${readFileSync(path).toString("base64")}`;

export class SafetyRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyRejection";
  }
}

const SAFETY_RE = /safety|moderation|content policy|flagged|sensitive|inappropriate/i;

export interface ImageResult {
  bytes: Buffer;
  mediaType: string;
  ext: string;
  usd: number;
  estimated: boolean;
  model: string;
}

export async function generateImageOpenRouter(
  key: string | undefined,
  req: { model: string; prompt: string; aspectRatio?: string; resolution?: string; referencePaths?: string[]; signal?: AbortSignal },
): Promise<ImageResult> {
  const body: Record<string, unknown> = { model: req.model, prompt: req.prompt, n: 1 };
  if (req.aspectRatio) body.aspect_ratio = req.aspectRatio;
  if (req.resolution) body.resolution = req.resolution;
  if (req.referencePaths?.length) body.input_references = req.referencePaths.map((p) => ({ type: "image_url", image_url: { url: dataUri(p) } }));
  const res = await fetch(`${OPENROUTER_BASE}/images`, { method: "POST", headers: orHeaders(key), body: JSON.stringify(body), signal: req.signal });
  const text = await res.text();
  if (!res.ok) {
    const msg = `image generation failed (${res.status}): ${text.slice(0, 300)}`;
    if ([400, 403, 422].includes(res.status) && SAFETY_RE.test(text)) throw new SafetyRejection(msg);
    throw new Error(msg);
  }
  const json = JSON.parse(text);
  const d = json?.data?.[0];
  let bytes: Buffer;
  let mediaType: string = d?.media_type ?? "image/png";
  if (d?.b64_json) bytes = Buffer.from(d.b64_json, "base64");
  else if (d?.url) {
    const r = await fetch(d.url, { signal: req.signal });
    if (!r.ok) throw new Error(`image download failed (${r.status})`);
    bytes = Buffer.from(await r.arrayBuffer());
    mediaType = r.headers.get("content-type") ?? mediaType;
  } else throw new Error("image generation returned no image");
  const cost = json?.usage?.cost;
  return { bytes, mediaType, ext: extFromMediaType(mediaType), usd: typeof cost === "number" ? cost : 0, estimated: typeof cost !== "number", model: req.model };
}

export interface VideoJobRequest {
  model: string;
  prompt: string;
  imageUrl: string;
  audioUrl?: string;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  pollMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStatus?: (status: string, elapsedS: number) => void;
}

export class VideoRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VideoRefused";
  }
}

/** Async video job: POST /videos, poll every 8 s up to 30 min, download content. */
export async function runVideoJob(key: string | undefined, req: VideoJobRequest): Promise<{ bytes: Buffer; jobId: string; usd: number; estimated: boolean }> {
  const headers = orHeaders(key);
  const refs: unknown[] = [{ type: "image_url", image_url: { url: req.imageUrl } }];
  if (req.audioUrl) refs.push({ type: "audio_url", audio_url: { url: req.audioUrl } });
  const body: Record<string, unknown> = {
    model: req.model,
    prompt: req.prompt,
    aspect_ratio: req.aspectRatio ?? "16:9",
    resolution: req.resolution ?? "720p",
    input_references: refs,
  };
  if (req.duration) body.duration = req.duration;
  const res = await fetch(`${OPENROUTER_BASE}/videos`, { method: "POST", headers, body: JSON.stringify(body), signal: req.signal });
  const text = await res.text();
  if (!res.ok) {
    const msgs = [...text.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/g)];
    const msg = msgs.length ? JSON.parse(`"${msgs[msgs.length - 1][1]}"`) : text;
    throw new VideoRefused(`video job refused (${res.status}): ${String(msg).slice(0, 240)}`);
  }
  const id = JSON.parse(text)?.id;
  if (!id) throw new Error("video job returned no id");
  const t0 = Date.now();
  const timeout = req.timeoutMs ?? 30 * 60_000;
  let last: any = null;
  for (;;) {
    if (Date.now() - t0 > timeout) throw new Error("video job timed out");
    await sleep(req.pollMs ?? 8000, req.signal);
    const r = await fetch(`${OPENROUTER_BASE}/videos/${encodeURIComponent(id)}`, { headers, signal: req.signal });
    if (!r.ok) continue; // transient poll failure
    last = await r.json();
    req.onStatus?.(String(last?.status), Math.round((Date.now() - t0) / 1000));
    if (last?.status === "completed") break;
    if (["failed", "cancelled", "expired"].includes(last?.status)) {
      const err = last?.error?.message ?? last?.error ?? "";
      throw new VideoRefused(`video job ${last.status}: ${typeof err === "string" ? err : JSON.stringify(err)}`);
    }
  }
  const dl = await fetch(`${OPENROUTER_BASE}/videos/${encodeURIComponent(id)}/content?index=0`, { headers, signal: req.signal });
  if (!dl.ok) throw new Error(`video download failed (${dl.status})`);
  const cost = last?.usage?.cost;
  return { bytes: Buffer.from(await dl.arrayBuffer()), jobId: id, usd: typeof cost === "number" ? cost : 0, estimated: typeof cost !== "number" };
}

export interface MotionModel {
  id: string;
  label: string;
  minS: number;
  maxS: number;
  usdPerSec480: number;
}
export const MOTION_MODELS: MotionModel[] = [
  { id: "bytedance/seedance-1-5-pro", label: "Seedance 1.5 Pro", minS: 4, maxS: 12, usdPerSec480: 0.02306 },
  { id: "bytedance/seedance-2.0-mini", label: "Seedance 2.0 Mini", minS: 4, maxS: 15, usdPerSec480: 0.03363 },
  { id: "bytedance/seedance-2.0-fast", label: "Seedance 2.0 Fast", minS: 4, maxS: 15, usdPerSec480: 0.04035 },
];
export function motionRange(model: string): { min: number; max: number } {
  const m = MOTION_MODELS.find((x) => x.id === model);
  return m ? { min: m.minS, max: m.maxS } : { min: 4, max: 12 };
}
/** A moving picture runs its whole scene as one clip. */
export function motionClipSeconds(model: string, sceneSeconds: number): number {
  const { min, max } = motionRange(model);
  return Math.min(max, Math.max(min, Math.ceil(sceneSeconds)));
}
export function motionUsdPerSec(model: string, resolution: "480p" | "720p" | "1080p"): number | null {
  const m = MOTION_MODELS.find((x) => x.id === model);
  if (!m) return null;
  const f = resolution === "480p" ? 1 : resolution === "720p" ? 2.25 : 5.06;
  return Math.round(m.usdPerSec480 * f * 10000) / 10000;
}

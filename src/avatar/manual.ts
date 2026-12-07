// Manual avatar mode: write the audio packs to make by hand in HeyGen, take the returned videos back, and cut them
// into one presenter clip per segment for the render.
import { copyFileSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import type { AvatarMode, Beat, FaceBox, Project } from "../core/types.js";
import type { Settings } from "../core/settings.js";
import type { Llm } from "../llm/types.js";
import type { ProjectStore } from "../core/store.js";
import { readJson, writeJson, nowIso } from "../core/store.js";
import { LAYOUT } from "../core/paths.js";
import { FFPROBE, ffmpeg, hasVideoStream, probeDurationMs, probeSize, run } from "../core/media.js";
import { locateFace } from "./shot.js";
import { PACK_GAP_MS, clipTolerance, pieceWindow, piecesOf, planPacks, planSegments, type Pack, type Segment } from "./packs.js";

export const MANUAL_MODEL = "heygen/manual";
export const CLIP_EXT = [".mp4", ".mov", ".webm"];
const FPS = 30;

export interface ManifestPack extends Pack {
  /** Audio to give HeyGen, relative to the project. */
  audio: string;
  /** The returned video, relative to the project; null until uploaded. */
  clip: string | null;
  clipMs: number | null;
  importedAt: string | null;
}

export interface PackManifest {
  signature: string;
  createdAt: string;
  gapMs: number;
  packMs: number;
  segments: Segment[];
  packs: ManifestPack[];
}

export const avatarModeOf = (project: Project, settings: Settings): AvatarMode => project.avatarMode ?? settings.defaults.avatarMode ?? "api";

const manifestPath = (store: ProjectStore) => store.path(`${LAYOUT.avatarPacksDir}/manifest.json`);
export const loadManifest = (store: ProjectStore): PackManifest | null => readJson<PackManifest | null>(manifestPath(store), null);
const saveManifest = (store: ProjectStore, m: PackManifest) => writeJson(manifestPath(store), m);

const hasAvatarClip = (store: ProjectStore, b: Beat) => b.sourceType === "avatar" && !!b.assetPath && store.exists(b.assetPath);

const packOptions = (store: ProjectStore, settings: Settings, voiceMs: number) => ({
  projectAspect: store.project().aspect,
  voiceMs,
  packMs: Math.round(settings.heygen.packSeconds * 1000),
  gapMs: PACK_GAP_MS,
});

/**
 * The saved packs still fit when the beats they cover would group into the same segments. Their beats count as still
 * needing a clip, so clips already cut from the packs do not change the answer.
 */
function savedStillFits(store: ProjectStore, saved: PackManifest, voiceMs: number): boolean {
  const covered = new Set(saved.segments.flatMap((s) => s.beatIds));
  const segments = planSegments(store.beats(), { projectAspect: store.project().aspect, voiceMs, hasClip: (b) => !covered.has(b.id) && hasAvatarClip(store, b) });
  return JSON.stringify(segments) === JSON.stringify(saved.segments) && saved.packs.every((p) => store.exists(p.audio));
}

/** One pack's audio: its pieces of the narration with short silences between them. */
async function writePackAudio(voicePath: string, pack: Pack, gapMs: number, out: string, signal?: AbortSignal): Promise<void> {
  const n = pack.pieces.length;
  const parts: string[] = [n > 1 ? `[0:a]asplit=${n}${pack.pieces.map((_, i) => `[s${i}]`).join("")}` : "[0:a]anull[s0]"];
  const labels: string[] = [];
  pack.pieces.forEach((p, i) => {
    if (i > 0) {
      parts.push(`aevalsrc=0:c=mono:s=44100:d=${(gapMs / 1000).toFixed(3)}[g${i}]`);
      labels.push(`[g${i}]`);
    }
    parts.push(`[s${i}]atrim=start=${(p.fromMs / 1000).toFixed(3)}:end=${(p.toMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=mono[p${i}]`);
    labels.push(`[p${i}]`);
  });
  parts.push(`${labels.join("")}concat=n=${labels.length}:v=0:a=1[out]`);
  await ffmpeg(["-i", voicePath, "-filter_complex", parts.join(";"), "-map", "[out]", "-c:a", "libmp3lame", "-b:a", "192k", out], signal);
}

export interface BuildResult {
  manifest: PackManifest;
  /** True when a new set of packs was written (an older set, if any, was moved aside). */
  fresh: boolean;
}

/** Write the packs for the current beats, or keep the saved ones when the layout has not changed. */
export async function buildPacks(store: ProjectStore, settings: Settings, opts: { signal?: AbortSignal } = {}): Promise<BuildResult | null> {
  const voicePath = store.path(LAYOUT.voice);
  const voiceMs = await probeDurationMs(voicePath);
  const saved = loadManifest(store);
  if (saved && savedStillFits(store, saved, voiceMs)) return { manifest: saved, fresh: false };
  const plan = planPacks(store.beats(), store.timing(), { ...packOptions(store, settings, voiceMs), hasClip: (b) => hasAvatarClip(store, b) });
  if (!plan.packs.length) return null;

  const dir = store.path(LAYOUT.avatarPacksDir);
  if (existsSync(dir)) renameSync(dir, `${dir}-old-${Date.now()}`); // the scenes changed: keep earlier uploads, out of the way
  store.ensureDir(LAYOUT.avatarPacksDir);
  const packs: ManifestPack[] = [];
  for (const p of plan.packs) {
    const audio = `${LAYOUT.avatarPacksDir}/${p.id}.mp3`;
    await writePackAudio(voicePath, p, PACK_GAP_MS, store.path(audio), opts.signal);
    packs.push({ ...p, audio, clip: null, clipMs: null, importedAt: null });
  }
  const manifest: PackManifest = {
    signature: plan.signature,
    createdAt: nowIso(),
    gapMs: PACK_GAP_MS,
    packMs: Math.round(settings.heygen.packSeconds * 1000),
    segments: plan.segments,
    packs,
  };
  saveManifest(store, manifest);
  return { manifest, fresh: true };
}

async function hasAudioStream(path: string): Promise<boolean> {
  const r = await run(FFPROBE, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path]);
  return r.stdout.includes("audio");
}

const segmentReady = (store: ProjectStore, m: PackManifest, seg: Segment) =>
  piecesOf(seg.id, m.packs).every(({ pack }) => {
    const mp = pack as ManifestPack;
    return !!mp.clip && store.exists(mp.clip);
  });

/** Cut a segment's pieces out of the returned videos, join them, and point its beats at the result. */
async function assembleSegment(store: ProjectStore, m: PackManifest, seg: Segment, opts: { llm?: Llm; signal?: AbortSignal }): Promise<void> {
  const pieces = piecesOf(seg.id, m.packs) as { pack: ManifestPack; piece: Pack["pieces"][number] }[];
  const files = [...new Set(pieces.map((x) => store.path(x.pack.clip!)))];
  const size = (await probeSize(files[0])) ?? (seg.aspect === "9:16" ? { width: 720, height: 1280 } : { width: 1280, height: 720 });
  const W = size.width - (size.width % 2);
  const H = size.height - (size.height % 2);
  const withAudio = (await Promise.all(files.map(hasAudioStream))).every(Boolean);

  const graph: string[] = [];
  const labels: string[] = [];
  pieces.forEach(({ pack, piece }, i) => {
    const input = files.indexOf(store.path(pack.clip!));
    const w = pieceWindow(piece, pack.durationMs, pack.clipMs ?? pack.durationMs);
    const s = (w.startMs / 1000).toFixed(3);
    const d = (w.durationMs / 1000).toFixed(3);
    // back to the narration's own length, so the beats' offsets line up with the voice
    const k = w.durationMs / Math.max(1, piece.toMs - piece.fromMs);
    graph.push(
      `[${input}:v]trim=start=${s}:duration=${d},setpts=(PTS-STARTPTS)/${k.toFixed(6)},scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS}[v${i}]`,
    );
    labels.push(`[v${i}]`);
    if (withAudio) {
      graph.push(`[${input}:a]atrim=start=${s}:duration=${d},asetpts=PTS-STARTPTS,atempo=${Math.min(2, Math.max(0.5, k)).toFixed(6)},aresample=44100[a${i}]`);
      labels.push(`[a${i}]`);
    }
  });
  graph.push(`${labels.join("")}concat=n=${pieces.length}:v=1:a=${withAudio ? 1 : 0}${withAudio ? "[v][a]" : "[v]"}`);

  const dir = store.ensureDir(LAYOUT.avatarDir);
  const out = join(dir, `${seg.id}.mp4`);
  const still = join(dir, `${seg.id}.still.jpg`);
  await ffmpeg(
    [
      ...files.flatMap((f) => ["-i", f]),
      "-filter_complex", graph.join(";"),
      "-map", "[v]",
      ...(withAudio ? ["-map", "[a]", "-c:a", "aac", "-b:a", "128k"] : ["-an"]),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      out,
    ],
    opts.signal,
  );
  const clipMs = await probeDurationMs(out);
  if (!clipMs) throw new Error(`the presenter clip for ${seg.id} could not be read`);
  await ffmpeg(["-ss", (Math.min(500, clipMs / 2) / 1000).toFixed(3), "-i", out, "-frames:v", "1", "-q:v", "3", still], opts.signal);
  const face: FaceBox | null = opts.llm ? await locateFace(opts.llm, still, opts.signal) : null;
  const clipAspect = W >= H ? "16:9" : "9:16";

  const packIds = [...new Set(pieces.map((x) => x.pack.id))];
  for (const id of seg.beatIds) {
    const b = store.beat(id);
    if (!b) continue;
    store.updateBeat(id, {
      assetPath: store.rel(out),
      shotPath: store.rel(still),
      sourceType: "avatar",
      status: "done",
      error: null,
      sourceRef: {
        model: MANUAL_MODEL,
        jobId: undefined,
        durationMs: b.endMs - b.startMs,
        clipMs,
        clipAspect,
        clipOffsetMs: b.startMs - seg.fromMs,
        takeOf: seg.beatIds,
        face,
        avatarPacks: packIds,
      },
    });
  }
}

export interface ImportResult {
  pack: ManifestPack;
  /** Segments whose presenter clip was made now. */
  assembled: string[];
  /** Packs still waiting for a video. */
  waiting: string[];
}

/** Take the HeyGen video made from one pack, and cut every segment that now has all its pieces. */
export async function importPackClip(store: ProjectStore, packId: string, file: string, opts: { llm?: Llm; signal?: AbortSignal; ext?: string } = {}): Promise<ImportResult> {
  const m = loadManifest(store);
  if (!m) throw new Error("this project has no avatar packs; run the presenter step in manual mode first");
  const pack = m.packs.find((p) => p.id === packId);
  if (!pack) throw new Error(`no pack "${packId}"; the packs are ${m.packs.map((p) => p.id).join(", ")}`);
  const ext = (opts.ext ?? extname(file)).toLowerCase();
  if (!CLIP_EXT.includes(ext)) throw new Error(`expected a video (${CLIP_EXT.join(", ")})`);
  if (!(await hasVideoStream(file))) throw new Error("that file has no video in it");
  const clipMs = await probeDurationMs(file);
  if (!clipMs) throw new Error("the video's length could not be read");
  if (Math.abs(clipMs - pack.durationMs) > clipTolerance(pack.durationMs)) {
    throw new Error(`the video is ${(clipMs / 1000).toFixed(1)} s but ${pack.id} is ${(pack.durationMs / 1000).toFixed(1)} s; is it the video made from ${pack.id}.mp3?`);
  }

  const dir = store.ensureDir(LAYOUT.avatarPacksDir);
  for (const f of readdirSync(dir)) if (f.startsWith(`${pack.id}.clip.`)) rmSync(join(dir, f), { force: true });
  const dest = `${LAYOUT.avatarPacksDir}/${pack.id}.clip${ext}`;
  copyFileSync(file, store.path(dest));
  Object.assign(pack, { clip: dest, clipMs, importedAt: nowIso() });
  saveManifest(store, m);

  const assembled: string[] = [];
  for (const seg of m.segments) {
    if (!pieceTouches(m, seg, pack.id) || !segmentReady(store, m, seg)) continue;
    await assembleSegment(store, m, seg, opts);
    assembled.push(seg.id);
  }
  return { pack, assembled, waiting: m.packs.filter((p) => !p.clip || !store.exists(p.clip)).map((p) => p.id) };
}

const pieceTouches = (m: PackManifest, seg: Segment, packId: string) => piecesOf(seg.id, m.packs).some(({ pack }) => pack.id === packId);

/** Re-cut any segment whose videos are all in but whose beats lack the clip (e.g. after an interrupted import). */
export async function assembleReady(store: ProjectStore, opts: { llm?: Llm; signal?: AbortSignal } = {}): Promise<string[]> {
  const m = loadManifest(store);
  if (!m) return [];
  const done: string[] = [];
  for (const seg of m.segments) {
    const missing = seg.beatIds.some((id) => {
      const b = store.beat(id);
      return !!b && b.kind === "avatar" && !hasAvatarClip(store, b);
    });
    if (missing && segmentReady(store, m, seg)) {
      await assembleSegment(store, m, seg, opts);
      done.push(seg.id);
    }
  }
  return done;
}

export interface PackView {
  id: string;
  aspect: Pack["aspect"];
  durationMs: number;
  audio: string;
  clip: string | null;
  clipMs: number | null;
  /** Scene numbers (1-based) in this pack. */
  scenes: number[];
  /** Opening words, to tell packs apart. */
  preview: string;
}

/** Packs and what is still missing, for the UI and the CLI; null when the project is not in manual mode or has no packs. */
export function packStatus(store: ProjectStore, settings: Settings): { packs: PackView[]; waiting: string[]; signature: string } | null {
  if (avatarModeOf(store.project(), settings) !== "manual") return null;
  const m = loadManifest(store);
  if (!m) return null;
  const beats = store.beats();
  const byId = new Map(beats.map((b) => [b.id, b]));
  const segById = new Map(m.segments.map((s) => [s.id, s]));
  const words = store.timing()?.sentences.flatMap((s) => s.words) ?? [];
  const packs: PackView[] = m.packs.map((p) => {
    const scenes = new Set<number>();
    for (const piece of p.pieces) {
      for (const id of segById.get(piece.segmentId)?.beatIds ?? []) {
        const b = byId.get(id);
        if (b && b.endMs > piece.fromMs && b.startMs < piece.toMs) scenes.add(b.idx + 1);
      }
    }
    const first = p.pieces[0];
    const said = first ? words.filter((w) => w.startMs >= first.fromMs && w.endMs <= first.toMs).slice(0, 12).map((w) => w.text) : [];
    return {
      id: p.id,
      aspect: p.aspect,
      durationMs: p.durationMs,
      audio: p.audio,
      clip: p.clip && store.exists(p.clip) ? p.clip : null,
      clipMs: p.clipMs,
      scenes: [...scenes].sort((a, b) => a - b),
      preview: said.join(" "),
    };
  });
  return { packs, waiting: manualWaiting(store, settings), signature: m.signature };
}

/** Packs that still need a video before the render can use every presenter clip; [] outside manual mode. */
export function manualWaiting(store: ProjectStore, settings: Settings): string[] {
  if (avatarModeOf(store.project(), settings) !== "manual") return [];
  const m = loadManifest(store);
  if (!m) return [];
  const beats = new Map(store.beats().map((b) => [b.id, b]));
  const waiting = new Set<string>();
  for (const seg of m.segments) {
    const needs = seg.beatIds.some((id) => {
      const b = beats.get(id);
      return !!b && b.kind === "avatar" && !hasAvatarClip(store, b);
    });
    if (!needs) continue;
    for (const { pack } of piecesOf(seg.id, m.packs)) {
      const mp = pack as ManifestPack;
      if (!mp.clip || !store.exists(mp.clip)) waiting.add(mp.id);
    }
  }
  return [...waiting].sort();
}

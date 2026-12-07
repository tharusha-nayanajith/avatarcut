// Small ffmpeg-based helpers shared by the sourcing code: temp files, frames, image normalising, stillness, white share.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFMPEG, ffmpeg, probeSize, run } from "../core/media.js";

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "avatarcut-"));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export interface NormalizedImage {
  bytes: Buffer;
  width: number;
  height: number;
}

/** Re-encode any picture to a JPEG no wider than `maxWidth` (never upscaled). */
export async function normalizeImage(bytes: Buffer, maxWidth: number, signal?: AbortSignal): Promise<NormalizedImage> {
  return withTempDir(async (dir) => {
    const src = join(dir, "in.bin");
    const out = join(dir, "out.jpg");
    writeFileSync(src, bytes);
    await ffmpeg(["-i", src, "-vf", `scale='min(${Math.round(maxWidth)},iw)':-2`, "-frames:v", "1", "-q:v", "3", out], signal);
    const size = await probeSize(out);
    if (!size) throw new Error("could not read the picture");
    return { bytes: readFileSync(out), width: size.width, height: size.height };
  });
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * Store a generated PNG as a JPEG at its own size: about a tenth of the bytes on disk, in the Lambda upload and in
 * render memory, with no visible change for photo-like pictures. Keeps the original when ffmpeg can't convert it.
 */
export async function compactPicture(img: { bytes: Buffer; ext: string }, signal?: AbortSignal): Promise<{ bytes: Buffer; ext: string }> {
  if (!img.bytes.subarray(0, 4).equals(PNG_SIGNATURE)) return img;
  try {
    const jpg = await normalizeImage(img.bytes, 8192, signal);
    return { bytes: jpg.bytes, ext: "jpg" };
  } catch (e) {
    if (signal?.aborted) throw e;
    return img;
  }
}

/** Three frames at 1/6, 3/6 and 5/6 of the clip, as JPEG buffers `width` px wide. */
export async function extractFrames(path: string, durationMs: number, count = 3, width = 1280, signal?: AbortSignal): Promise<Buffer[]> {
  return withTempDir(async (dir) => {
    const out: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const at = ((2 * i + 1) / (2 * count)) * (durationMs / 1000);
      const f = join(dir, `f${i}.jpg`);
      await ffmpeg(["-ss", at.toFixed(3), "-i", path, "-frames:v", "1", "-vf", `scale='min(${width},iw)':-2`, "-q:v", "3", f], signal);
      out.push(readFileSync(f));
    }
    return out;
  });
}

/** Share of the clip that is frozen, from ffmpeg freezedetect (noise 0.003, minimum freeze 0.7 s). */
export async function frozenShare(path: string, durationMs: number): Promise<number> {
  const r = await run(FFMPEG, ["-hide_banner", "-i", path, "-vf", "freezedetect=n=0.003:d=0.7", "-an", "-f", "null", "-"]);
  let frozen = 0;
  for (const m of r.stderr.matchAll(/freeze_duration:\s*([\d.]+)/g)) frozen += parseFloat(m[1]);
  return durationMs > 0 ? frozen / (durationMs / 1000) : 1;
}

/** True when the clip is shorter than 0.5 s or at least 70% frozen. A failed check counts as moving. */
export async function isMostlyStill(path: string, durationMs: number): Promise<boolean> {
  if (durationMs < 500) return true;
  try {
    return (await frozenShare(path, durationMs)) >= 0.7;
  } catch {
    return false;
  }
}

/**
 * Share (0..1, 3 decimals) of near-white pixels in the middle band (80% wide x 40% high, offset 10%/30%).
 * Takes the middle frame of a clip, or the picture itself.
 */
export async function whiteMidShare(path: string, isVideo: boolean, durationMs = 0): Promise<number> {
  return withTempDir(async (dir) => {
    const raw = join(dir, "band.raw");
    const seek = isVideo && durationMs > 0 ? ["-ss", (durationMs / 2000).toFixed(3)] : [];
    await ffmpeg([...seek, "-i", path, "-frames:v", "1", "-vf", "crop=iw*0.8:ih*0.4:iw*0.1:ih*0.3,scale=192:-2", "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
    return whiteShareOfRgb(readFileSync(raw));
  });
}

export function whiteShareOfRgb(buf: Buffer): number {
  const px = Math.floor(buf.length / 3);
  if (!px) return 0;
  let white = 0;
  for (let i = 0; i < px; i++) {
    const r = buf[i * 3];
    const g = buf[i * 3 + 1];
    const b = buf[i * 3 + 2];
    if (r >= 205 && g >= 205 && b >= 205 && 0.299 * r + 0.587 * g + 0.114 * b >= 250) white++;
  }
  return Math.round((white / px) * 1000) / 1000;
}

/** Centre-crop a picture file in place to the given width/height ratio. */
export async function cropToRatio(path: string, ratio: number, signal?: AbortSignal): Promise<void> {
  const tmp = path.replace(/(\.\w+)$/, ".crop$1");
  const A = ratio.toFixed(5);
  await ffmpeg(["-i", path, "-vf", `crop='if(gt(iw/ih\,${A})\,ih*${A}\,iw)':'if(gt(iw/ih\,${A})\,ih\,iw/${A})'`, "-frames:v", "1", "-q:v", "2", tmp], signal);
  const { renameSync } = await import("node:fs");
  renameSync(tmp, path);
}

export const aspectRatioValue = (aspect: string) => (aspect === "9:16" ? 9 / 16 : 16 / 9);

export const beatSeconds = (b: { startMs: number; endMs: number }) => Math.max(0, (b.endMs - b.startMs) / 1000);

export function isAbort(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const m = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /AbortError|^cancelled$|\bcancelled\b/i.test(m);
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

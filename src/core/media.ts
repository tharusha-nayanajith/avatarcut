import { spawn } from "node:child_process";
import { renameSync, existsSync } from "node:fs";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a binary without a shell. Arguments are passed as-is, so untrusted values cannot inject commands. */
export function run(bin: string, args: string[], opts: { signal?: AbortSignal; input?: string | Buffer; cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, signal: opts.signal });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
export const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";
export const YTDLP = process.env.YTDLP_PATH ?? "yt-dlp";

export async function ffmpeg(args: string[], signal?: AbortSignal): Promise<RunResult> {
  const r = await run(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], { signal });
  if (r.code !== 0) throw new Error(`ffmpeg failed: ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
  return r;
}

/** Media duration in ms (0 if unknown). */
export async function probeDurationMs(path: string): Promise<number> {
  const r = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path]);
  const s = parseFloat(r.stdout.trim());
  return Number.isFinite(s) ? Math.round(s * 1000) : 0;
}

export async function probeSize(path: string): Promise<{ width: number; height: number } | null> {
  const r = await run(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path]);
  const m = r.stdout.trim().match(/^(\d+)x(\d+)/);
  return m ? { width: +m[1], height: +m[2] } : null;
}

export async function hasVideoStream(path: string): Promise<boolean> {
  const r = await run(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path]);
  return r.stdout.includes("video");
}

/** Cut [fromMs, toMs) of an audio file to MP3 128k. */
export async function sliceAudio(src: string, fromMs: number, toMs: number, out: string, signal?: AbortSignal): Promise<void> {
  await ffmpeg(["-ss", (fromMs / 1000).toFixed(3), "-to", (toMs / 1000).toFixed(3), "-i", src, "-c:a", "libmp3lame", "-b:a", "128k", out], signal);
}

/** Per-frame average luma (0-255) of a window of a video, using signalstats. */
export async function frameLumas(path: string, fromS: number, durS: number): Promise<{ t: number; y: number }[]> {
  const r = await run(FFMPEG, [
    "-hide_banner", "-ss", fromS.toFixed(3), "-t", durS.toFixed(3), "-i", path,
    "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-an", "-f", "null", "-",
  ]);
  const out: { t: number; y: number }[] = [];
  let t = 0;
  for (const line of r.stdout.split("\n")) {
    const tm = line.match(/pts_time:([\d.]+)/);
    if (tm) t = fromS + parseFloat(tm[1]);
    const ym = line.match(/YAVG=([\d.]+)/);
    if (ym) out.push({ t, y: parseFloat(ym[1]) });
  }
  return out;
}

export const FLASH_LOW = 22;
export const FLASH_HIGH = 225;

/**
 * Remove black or white flash frames from the head and/or tail of a clip (generated video often starts or ends
 * on one). Samples the first/last 1.5 s. Returns seconds trimmed (0 when nothing changed).
 */
export async function trimFlashFrames(path: string, opts: { head?: boolean; tail?: boolean } = { head: true, tail: true }): Promise<number> {
  const durMs = await probeDurationMs(path);
  if (!durMs) return 0;
  const dur = durMs / 1000;
  const win = Math.min(1.5, dur);
  const bad = (y: number) => y < FLASH_LOW || y > FLASH_HIGH;
  let start = 0;
  let end = dur;
  if (opts.head) {
    const f = await frameLumas(path, 0, win);
    const firstGood = f.find((x) => !bad(x.y));
    if (firstGood && firstGood.t > 0) start = firstGood.t;
  }
  if (opts.tail) {
    const f = await frameLumas(path, Math.max(0, dur - win), win);
    const good = f.filter((x) => !bad(x.y));
    const lastGood = good[good.length - 1];
    const frame = f.length > 1 ? f[1].t - f[0].t : 1 / 30;
    if (lastGood && lastGood.t + frame < dur) end = lastGood.t + frame;
  }
  const trimmed = start + (dur - end);
  if (trimmed < 0.02 || end - start < 0.6) return 0;
  const tmp = path.replace(/(\.\w+)$/, ".trim$1");
  await ffmpeg([
    "-ss", start.toFixed(3), "-to", end.toFixed(3), "-i", path,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", tmp,
  ]);
  if (existsSync(tmp)) renameSync(tmp, path);
  return trimmed;
}

export function mediaTypeFromExt(path: string): string {
  const ext = path.toLowerCase().split(".").pop();
  return (
    { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", mp4: "video/mp4" } as Record<string, string>
  )[ext ?? ""] ?? "application/octet-stream";
}

export function extFromMediaType(type: string | null | undefined): string {
  const t = (type ?? "").toLowerCase();
  if (t.includes("jpeg") || t.includes("jpg")) return "jpg";
  if (t.includes("webp")) return "webp";
  return "png";
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_END = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]); // the IEND chunk type and its CRC

/**
 * Why a PNG, JPEG or WebP file is cut short, or null when it is whole (or not one of those formats).
 * A download or a Codex copy that stops early still passes a size check, so look for each format's end marker.
 */
export function imageProblem(bytes: Buffer): string | null {
  const tail = bytes.subarray(Math.max(0, bytes.length - 64));
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return tail.includes(PNG_END) ? null : "the PNG is cut short (no end marker)";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return tail.includes(Buffer.from([0xff, 0xd9])) ? null : "the JPEG is cut short (no end marker)";
  }
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
    return bytes.length >= bytes.readUInt32LE(4) + 8 ? null : "the WebP is cut short";
  }
  return null;
}

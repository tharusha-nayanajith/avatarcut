import { ffmpeg, FFPROBE, run, probeDurationMs } from "../core/media.js";

export { probeDurationMs };

/** Duration in ms and whether the file has an audio stream. */
export async function probe(file: string): Promise<{ durationMs: number; hasAudio: boolean }> {
  const r = await run(FFPROBE, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file]);
  return { durationMs: await probeDurationMs(file), hasAudio: r.stdout.includes("audio") };
}

const OUT = ["-vn", "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k"];

/** Mono, 44.1 kHz, 128 kbps mp3. `out` must differ from `file`. */
export async function normalize(file: string, out: string, signal?: AbortSignal): Promise<void> {
  await ffmpeg(["-i", file, ...OUT, out], signal);
}

/** Join audio files in order with the concat filter into one mono 44.1 kHz 128 kbps mp3. */
export async function concat(files: string[], out: string, signal?: AbortSignal): Promise<void> {
  if (files.length === 1) return normalize(files[0], out, signal);
  const inputs = files.flatMap((f) => ["-i", f]);
  const graph = `${files.map((_, i) => `[${i}:a]`).join("")}concat=n=${files.length}:v=0:a=1[a]`;
  await ffmpeg([...inputs, "-filter_complex", graph, "-map", "[a]", ...OUT.filter((x) => x !== "-vn"), out], signal);
}

/** Pitch-preserving tempo change. The factor is clamped to 0.5 to 2 (the range one atempo stage supports). */
export async function changeTempo(file: string, out: string, factor: number, signal?: AbortSignal): Promise<number> {
  const f = Math.min(2, Math.max(0.5, factor));
  await ffmpeg(["-i", file, "-filter:a", `atempo=${f.toFixed(4)}`, ...OUT, out], signal);
  return f;
}

// Ordinary-microphone character (spec 7.3 step 3). Failure is the caller's to swallow.
import { copyFileSync, renameSync, existsSync, unlinkSync } from "node:fs";
import { ffmpeg } from "../core/media.js";

const dbToLinear = (db: number) => Math.pow(10, db / 20);

/** The filter chain: high-pass 110 Hz, low-pass 9.5 kHz, two EQ bands, gentle compression, limiter. */
export const MIC_FILTER = [
  "highpass=f=110",
  "lowpass=f=9500",
  "equalizer=f=260:t=q:w=1:g=-2",
  "equalizer=f=3200:t=q:w=1:g=1.5",
  // acompressor takes linear values: -18 dB threshold and 2 dB makeup.
  `acompressor=threshold=${dbToLinear(-18).toFixed(5)}:ratio=2.5:attack=8:release=90:makeup=${dbToLinear(2).toFixed(5)}`,
  "alimiter=limit=0.95",
].join(",");

/** Run the chain over `file`, writing mono 44.1 kHz 128 kbps mp3 to `out`. */
export async function micFilterTo(file: string, out: string, signal?: AbortSignal): Promise<void> {
  await ffmpeg(["-i", file, "-vn", "-af", MIC_FILTER, "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k", out], signal);
}

/** Shape `file` in place. If the filter fails the original stays untouched and the error is thrown. */
export async function plainMic(file: string, signal?: AbortSignal): Promise<void> {
  const tmp = file.replace(/(\.\w+)?$/, ".mic.mp3");
  try {
    await micFilterTo(file, tmp, signal);
    renameSync(tmp, file);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
}

export function backup(from: string, to: string): void {
  copyFileSync(from, to);
}

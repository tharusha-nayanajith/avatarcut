import type { TranscriptSegment, VoiceService } from "../../core/types.js";

export interface SpeakInput {
  apiKey: string;
  text: string;
  /** Engine inside the service (ai33 and genaipro proxy several). */
  provider: string | null;
  voiceId: string;
  /** 1 = normal. The provider decides whether it can pass this on (see `speedApplied` in the result). */
  speed: number;
  expressive: boolean;
  model: string | null;
  workDir: string;
  /** File name base, chunks become `<base>-001.mp3`, ... */
  base: string;
  timings: boolean;
  signal?: AbortSignal;
  progress?: (done: number, total: number) => void;
}

export interface SpeakPart {
  file: string;
  /** Provider word timings (seconds), or null when the service returns none. */
  transcript: TranscriptSegment[] | null;
}

export interface SpeakResult {
  parts: SpeakPart[];
  cost: { model: string; credits: number; unit: string };
  /** True when the service already changed the speed, so the app must not do it again. */
  speedApplied: boolean;
}

export interface VoiceProvider {
  service: VoiceService;
  speak(input: SpeakInput): Promise<SpeakResult>;
}

export type Word = TranscriptSegment["words"][number];

export const inRange = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;

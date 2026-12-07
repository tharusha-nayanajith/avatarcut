// Voice routing, speaking with fallback, joining chunks and aligning heard words to the script (spec 6.3, 6.8, 6.11).
import { mkdirSync, rmSync } from "node:fs";
import type { Settings } from "../core/settings.js";
import type { TranscriptSegment, VoiceRef, VoiceService } from "../core/types.js";
import { concat, changeTempo, normalize, probeDurationMs } from "./ff.js";
import { isTransient } from "./http.js";
import { stripTags } from "./tags.js";
import { realignTiming, timingFromWords, type TimedWord } from "./timing.js";
import { ai33Provider } from "./providers/ai33.js";
import { elevenProvider, ELEVEN_MODELS } from "./providers/elevenlabs.js";
import { fishProvider, FISH_FREE_MODEL } from "./providers/fishaudio.js";
import { genaiproProvider, CLONE_ENGINES } from "./providers/genaipro.js";
import { xaiProvider } from "./providers/xai.js";
import { windowsProvider } from "./providers/windows.js";
import type { SpeakPart, SpeakResult, VoiceProvider } from "./providers/types.js";

export const PROVIDERS: Record<VoiceService, VoiceProvider> = {
  fishaudio: fishProvider,
  ai33: ai33Provider,
  genaipro: genaiproProvider,
  elevenlabs: elevenProvider,
  xai: xaiProvider,
  windows: windowsProvider,
};

const KEY_FIELD: Record<Exclude<VoiceService, "windows">, keyof Settings["keys"]> = {
  fishaudio: "fishAudio",
  ai33: "ai33",
  genaipro: "genaipro",
  elevenlabs: "elevenLabs",
  xai: "xai",
};

/** The Windows voice needs no key; it reports a placeholder so it always counts as connected (on Windows). */
export const serviceKey = (settings: Settings, s: VoiceService): string | undefined =>
  s === "windows" ? (process.platform === "win32" ? "local" : undefined) : settings.keys[KEY_FIELD[s]]?.trim() || undefined;
export const isConnected = (settings: Settings, s: VoiceService) => !!serviceKey(settings, s);

// ---------------------------------------------------------------- candidates and models

const LIBRARY_SERVICES: VoiceService[] = ["ai33", "genaipro", "elevenlabs"];

/** True for a voice from the ElevenLabs library, which ai33, GenAIPro and ElevenLabs all share. */
export function isElevenLibrary(v: Pick<VoiceRef, "service" | "provider">): boolean {
  if (v.provider) return v.provider === "elevenlabs";
  return v.service === "elevenlabs";
}

export function isCloneVoice(v: Pick<VoiceRef, "service" | "provider" | "model">): boolean {
  return v.service === "genaipro" && (v.provider === "clone" || (CLONE_ENGINES as readonly string[]).includes(v.model ?? ""));
}

/** A service can speak a voice if it owns it, or if it is an ElevenLabs-library voice and the service shares that library. */
export function canSpeak(service: VoiceService, v: Pick<VoiceRef, "service" | "provider" | "model">): boolean {
  if (service === v.service) return true;
  return isElevenLibrary(v) && !isCloneVoice(v) && LIBRARY_SERVICES.includes(service);
}

/** Services to try, in order: own service first, then the rest of `order`; only connected ones that can speak it. */
export function voiceCandidates(order: readonly VoiceService[], connected: (s: VoiceService) => boolean, voice: VoiceRef): VoiceService[] {
  const seen = new Set<VoiceService>();
  const list = [voice.service, ...order].filter((s) => !seen.has(s) && seen.add(s));
  return list.filter((s) => connected(s) && canSpeak(s, voice));
}

export interface ModelInfo {
  id: string;
  /** Understands bracketed audio tags. */
  tags?: boolean;
}

const ELEVEN_INFO: ModelInfo[] = ELEVEN_MODELS.map((id) => ({ id, tags: id === "eleven_v3" }));
const CLONE_INFO: ModelInfo[] = CLONE_ENGINES.map((id) => ({ id }));
const FISH_INFO: ModelInfo[] = ["s2.1-pro", "s2.1-pro-free", "s2-pro", "s1"].map((id) => ({ id }));

export function modelsFor(service: VoiceService, voice: VoiceRef): ModelInfo[] {
  if (service === "fishaudio") return FISH_INFO;
  if (service === "xai" || service === "windows") return [];
  if (service === "genaipro" && isCloneVoice(voice)) return CLONE_INFO;
  if (service === "ai33") return isElevenLibrary(voice) ? ELEVEN_INFO : [];
  return ELEVEN_INFO;
}

/** The character's choice if the service has it; else in expressive mode the first tag-aware model; else the first plain one. */
export function resolveModel(models: ModelInfo[], chosen: string | null | undefined, expressive: boolean): string | null {
  if (!models.length) return null;
  if (chosen && models.some((m) => m.id === chosen)) return chosen;
  if (expressive) {
    const t = models.find((m) => m.tags);
    if (t) return t.id;
  }
  return (models.find((m) => !m.tags) ?? models[0]).id;
}

/** Whether the service reads bracketed audio tags with this model. */
export function actsOnTags(service: VoiceService, model: string | null, voice: VoiceRef): boolean {
  if (service === "xai") return true;
  if (service === "fishaudio" || service === "windows") return false;
  if (service === "genaipro" && isCloneVoice(voice)) return false;
  if (service === "ai33" && !isElevenLibrary(voice)) return false;
  return model === "eleven_v3";
}

// ---------------------------------------------------------------- speaking with fallback

export interface SpeakPlan {
  candidates: VoiceService[];
  voice: VoiceRef;
  /** Script with tags (expressive) or plain. */
  text: string;
  expressive: boolean;
  speed: number;
  base: string;
  workDir: string;
  /** Model per service, already resolved. */
  modelFor: (s: VoiceService) => string | null;
  apiKey: (s: VoiceService) => string;
  signal?: AbortSignal;
  progress?: (done: number, total: number) => void;
  note: (text: string) => void;
  providers?: Record<VoiceService, VoiceProvider>;
}

export class SpeechError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "SpeechError";
  }
}

/** Try each candidate in turn. A permanent failure stops at once; a transient one moves on to the next service. */
export async function speakWithFallback(plan: SpeakPlan): Promise<{ service: VoiceService; model: string | null; result: SpeakResult; text: string }> {
  const providers = plan.providers ?? PROVIDERS;
  let last: unknown;
  for (let i = 0; i < plan.candidates.length; i++) {
    const service = plan.candidates[i];
    rmSync(plan.workDir, { recursive: true, force: true });
    mkdirSync(plan.workDir, { recursive: true });
    const model = plan.modelFor(service);
    const text = actsOnTags(service, model, plan.voice) ? plan.text : stripTags(plan.text);
    try {
      const result = await providers[service].speak({
        apiKey: plan.apiKey(service),
        text,
        provider: plan.voice.provider ?? null,
        voiceId: plan.voice.id,
        speed: plan.speed,
        expressive: plan.expressive,
        model,
        workDir: plan.workDir,
        base: plan.base,
        timings: true,
        signal: plan.signal,
        progress: plan.progress,
      });
      if (i > 0) plan.note(`Voice made by ${service}, the first choice failed`);
      return { service, model, result, text };
    } catch (e) {
      last = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (plan.signal?.aborted || !isTransient(e)) throw new SpeechError(msg, e);
      const next = plan.candidates[i + 1];
      plan.note(next ? `${service} is not responding (${msg}); trying ${next}` : `${service} is not responding (${msg})`);
    }
  }
  const msg = last instanceof Error ? last.message : String(last ?? "no voice service answered");
  throw new SpeechError(`Every voice service failed. Last error: ${msg}`, last);
}

// ---------------------------------------------------------------- joining and speed

/** Add `offsetS` to every word time. */
export function shiftSegments(segs: TranscriptSegment[], offsetS: number): TranscriptSegment[] {
  return segs.map((s) => ({ ...s, words: s.words.map((w) => ({ ...w, start: w.start + offsetS, end: w.end + offsetS })) }));
}

/** Divide every word time by `factor` (a tempo change by `factor` shortens the audio by the same amount). */
export function scaleSegments(segs: TranscriptSegment[], factor: number): TranscriptSegment[] {
  return segs.map((s) => ({ ...s, words: s.words.map((w) => ({ ...w, start: w.start / factor, end: w.end / factor })) }));
}

/**
 * Write the parts as one mono 44.1 kHz mp3 at `out`. Provider transcripts are shifted by the summed durations of
 * the parts before them; if any part has none the combined transcript is null.
 */
export async function joinParts(parts: SpeakPart[], out: string, signal?: AbortSignal): Promise<TranscriptSegment[] | null> {
  if (!parts.length) throw new Error("the voice service returned no audio");
  if (parts.length === 1) await normalize(parts[0].file, out, signal);
  else await concat(parts.map((p) => p.file), out, signal);
  if (parts.some((p) => !p.transcript)) return null;
  const all: TranscriptSegment[] = [];
  let offset = 0;
  for (const p of parts) {
    all.push(...shiftSegments(p.transcript!, offset / 1000));
    offset += await probeDurationMs(p.file);
  }
  return all;
}

/** Change tempo in place when the service did not apply the speed itself. Returns the factor used (1 = none). */
export async function applySpeed(file: string, speed: number, speedApplied: boolean, tmp: string, signal?: AbortSignal): Promise<number> {
  if (speedApplied || Math.abs(speed - 1) <= 0.001) return 1;
  const { renameSync } = await import("node:fs");
  const f = await changeTempo(file, tmp, speed, signal);
  renameSync(tmp, file);
  return f;
}

// ---------------------------------------------------------------- aligning heard words to the script

export interface Aligned {
  words: TimedWord[];
  matched: number;
  total: number;
}

/**
 * Keep the script's own words and give them the times heard by speech-to-text. The script words start with
 * dummy times 300 ms apart and go through realignTiming. Returns null when too few words match.
 */
export function alignToScript(spokenScript: string, heard: TimedWord[]): Aligned | null {
  const tokens = stripTags(spokenScript).split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const dummy = timingFromWords(tokens.map((t, i) => ({ text: t, startMs: i * 300, endMs: i * 300 + 250 })));
  const r = realignTiming(dummy, heard);
  if (!r) return null;
  const words = r.timing.sentences.flatMap((s) => s.words.map((w) => ({ text: w.text, startMs: w.startMs, endMs: w.endMs })));
  return { words, matched: r.matched, total: r.total };
}

export function segmentFromWords(words: TimedWord[]): TranscriptSegment[] {
  return [
    {
      text: words.map((w) => w.text).join(" "),
      words: words.map((w) => ({ text: w.text, start: w.startMs / 1000, end: w.endMs / 1000, type: "word" as const })),
    },
  ];
}

// ---------------------------------------------------------------- video naming (6.2)

export const TITLE_MAX = 60;
export const NAMING_MIN_WORDS = 12;

/** Clean a model-proposed title: first line, no quotes or decoration, capped at TITLE_MAX. Empty string if unusable. */
export function cleanTitle(raw: string, max = TITLE_MAX): string {
  let t = (raw.split(/\r?\n/).find((l) => l.trim()) ?? "").trim();
  t = t.replace(/^(title|video title|name)\s*[:\-]\s*/i, "");
  t = t.replace(/^[\s"'`“”‘’*_#>\-]+|[\s"'`“”‘’*_#]+$/g, "").replace(/\s+/g, " ");
  if (t.length > max) {
    const cut = t.slice(0, max);
    const sp = cut.lastIndexOf(" ");
    t = (sp > max / 2 ? cut.slice(0, sp) : cut).trim();
  }
  return t;
}

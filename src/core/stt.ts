// Speech-to-text through AssemblyAI when its key is set, otherwise OpenRouter's /audio/transcriptions endpoint
// (JSON body with base64 input_audio).
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { ffmpeg, probeDurationMs } from "./media.js";
import { OPENROUTER_BASE, orHeaders } from "./openrouter.js";
import { sleep } from "./pool.js";
import type { Settings } from "./settings.js";

export const STT_SPLIT_OVER_S = 12 * 60;
export const STT_PIECE_S = 600;
export const STT_USD_PER_SECOND = 0.0001;
const FORMATS = new Set(["wav", "mp3", "flac", "m4a", "ogg", "webm", "aac"]);
/** Back-off between retries; tests set this to 0. */
export const STT_RETRY = { attempts: 3, backoffMs: 1500, timeoutMs: 300_000 };

export interface SttWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface SttResult {
  text: string;
  words: SttWord[];
  usd: number;
  model: string;
  /** True when the cost was priced per audio second because the response had no cost. */
  estimated?: boolean;
  /** True when the provider returned no word times and they were spread evenly across segments. */
  wordTimesSynthesised?: boolean;
  durationS?: number;
  language?: string;
}

interface Piece {
  path: string;
  offsetS: number;
}

interface PieceResult {
  text: string;
  words: { text: string; start: number; end: number }[];
  durationS: number;
  usd: number;
  estimated: boolean;
  synthesised: boolean;
  language?: string;
}

class SttHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function isTransient(e: unknown): boolean {
  const s = (e as { status?: number })?.status;
  if (typeof s === "number") return s === 408 || s === 425 || s === 429 || s >= 500;
  return /timed out|timeout|econnreset|etimedout|fetch failed|network|socket/i.test(e instanceof Error ? e.message : String(e));
}

/** Words from segments when the provider gave none: split each segment's text evenly over its duration. */
export function wordsFromSegments(segments: { start: number; end: number; text: string }[]): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  for (const seg of segments) {
    const toks = String(seg.text ?? "").trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    const span = Math.max(0, seg.end - seg.start);
    const step = span / toks.length;
    toks.forEach((tok, i) => out.push({ text: tok, start: seg.start + i * step, end: seg.start + (i + 1) * step }));
  }
  return out;
}

export function parseTranscription(json: any): Omit<PieceResult, "usd" | "estimated"> & { cost: number | null; seconds: number | null } {
  const rawWords: any[] = Array.isArray(json?.words) ? json.words : [];
  let words = rawWords
    .map((w) => ({ text: String(w?.word ?? w?.text ?? "").trim(), start: Number(w?.start), end: Number(w?.end) }))
    .filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end));
  let synthesised = false;
  if (!words.length && Array.isArray(json?.segments) && json.segments.length) {
    words = wordsFromSegments(
      json.segments.map((s: any) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text ?? "") })),
    );
    synthesised = words.length > 0;
  }
  const lastEnd = words.length ? words[words.length - 1].end : 0;
  const usageSeconds = Number(json?.usage?.seconds);
  const duration = Number(json?.duration);
  const durationS = Number.isFinite(duration) && duration > 0 ? duration : Number.isFinite(usageSeconds) && usageSeconds > 0 ? usageSeconds : lastEnd;
  const cost = typeof json?.usage?.cost === "number" ? json.usage.cost : null;
  return {
    text: String(json?.text ?? words.map((w) => w.text).join(" ")).trim(),
    words,
    durationS,
    synthesised,
    language: typeof json?.language === "string" ? json.language : undefined,
    cost,
    seconds: Number.isFinite(usageSeconds) ? usageSeconds : null,
  };
}

async function transcribePiece(settings: Settings, path: string, format: string, opts: { signal?: AbortSignal; language?: string }): Promise<PieceResult> {
  const key = settings.keys.openRouter;
  if (!key) throw new Error("No OpenRouter key. Set OPENROUTER_API_KEY in .env or keys.openRouter in settings.");
  const data = (await readFile(path)).toString("base64");
  const body: Record<string, unknown> = {
    model: settings.models.stt,
    input_audio: { data, format },
    response_format: "verbose_json",
    timestamp_granularities: ["word", "segment"],
    temperature: 0,
  };
  if (opts.language) body.language = opts.language;
  const payload = JSON.stringify(body);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= STT_RETRY.attempts; attempt++) {
    if (opts.signal?.aborted) throw new Error("cancelled");
    try {
      const timeout = AbortSignal.timeout(STT_RETRY.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      const res = await fetch(`${OPENROUTER_BASE}/audio/transcriptions`, { method: "POST", headers: orHeaders(key), body: payload, signal });
      const raw = await res.text();
      if (!res.ok) throw new SttHttpError(`speech-to-text failed (${res.status}): ${raw.slice(0, 300)}`, res.status);
      const parsed = parseTranscription(JSON.parse(raw));
      const estimated = parsed.cost == null;
      const seconds = parsed.seconds ?? parsed.durationS;
      return {
        text: parsed.text,
        words: parsed.words,
        durationS: parsed.durationS,
        usd: parsed.cost ?? seconds * STT_USD_PER_SECOND,
        estimated,
        synthesised: parsed.synthesised,
        language: parsed.language,
      };
    } catch (e) {
      if (opts.signal?.aborted) throw new Error("cancelled");
      lastErr = e;
      if (!isTransient(e) || attempt >= STT_RETRY.attempts) break;
      await sleep(STT_RETRY.backoffMs * attempt, opts.signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function splitAudio(path: string, signal?: AbortSignal): Promise<{ dir: string; pieces: Piece[] }> {
  const dir = await mkdtemp(join(tmpdir(), "avatarcut-stt-"));
  await ffmpeg(
    ["-i", path, "-vn", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", "-f", "segment", "-segment_time", String(STT_PIECE_S), "-reset_timestamps", "1", join(dir, "piece-%03d.mp3")],
    signal,
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith(".mp3")).sort();
  const pieces: Piece[] = [];
  let offset = 0;
  for (const f of files) {
    const p = join(dir, f);
    pieces.push({ path: p, offsetS: offset });
    offset += (await probeDurationMs(p)) / 1000;
  }
  return { dir, pieces };
}

export const ASSEMBLYAI_BASE = "https://api.assemblyai.com/v2";
/** AssemblyAI bills per audio hour; the API returns no cost, so this is an estimate. */
export const ASSEMBLYAI_USD_PER_HOUR = 0.27;
export const ASSEMBLYAI_POLL = { intervalMs: 3000, timeoutMs: 30 * 60_000 };

/** Upload, submit and poll one AssemblyAI transcript. Word times come back in milliseconds. */
export async function transcribeAssemblyAi(key: string, path: string, opts: { signal?: AbortSignal; language?: string } = {}): Promise<SttResult> {
  const call = async (url: string, init: RequestInit = {}) => {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= STT_RETRY.attempts; attempt++) {
      if (opts.signal?.aborted) throw new Error("cancelled");
      try {
        const timeout = AbortSignal.timeout(STT_RETRY.timeoutMs);
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
        const res = await fetch(url, { ...init, headers: { authorization: key, ...(init.headers ?? {}) }, signal });
        const raw = await res.text();
        if (!res.ok) throw new SttHttpError(`AssemblyAI failed (${res.status}): ${raw.slice(0, 300)}`, res.status);
        return JSON.parse(raw);
      } catch (e) {
        if (opts.signal?.aborted) throw new Error("cancelled");
        lastErr = e;
        if (!isTransient(e) || attempt >= STT_RETRY.attempts) break;
        await sleep(STT_RETRY.backoffMs * attempt, opts.signal);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  };

  const up = await call(`${ASSEMBLYAI_BASE}/upload`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: await readFile(path) });
  const body: Record<string, unknown> = { audio_url: up.upload_url, punctuate: true, format_text: true };
  if (opts.language) body.language_code = opts.language;
  else body.language_detection = true;
  const job = await call(`${ASSEMBLYAI_BASE}/transcript`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const until = Date.now() + ASSEMBLYAI_POLL.timeoutMs;
  let t = job;
  while (t.status !== "completed") {
    if (t.status === "error") throw new Error(`AssemblyAI could not transcribe the audio: ${t.error ?? "unknown error"}`);
    if (Date.now() > until) throw new Error("AssemblyAI took too long to transcribe the audio");
    await sleep(ASSEMBLYAI_POLL.intervalMs, opts.signal);
    t = await call(`${ASSEMBLYAI_BASE}/transcript/${job.id}`);
  }
  const words: SttWord[] = (Array.isArray(t.words) ? t.words : [])
    .map((w: any) => ({ text: String(w?.text ?? "").trim(), startMs: Math.round(Number(w?.start)), endMs: Math.round(Number(w?.end)) }))
    .filter((w: SttWord) => w.text && Number.isFinite(w.startMs) && Number.isFinite(w.endMs));
  const durationS = Number(t.audio_duration) || (words.length ? words[words.length - 1].endMs / 1000 : 0);
  const models = Array.isArray(t.speech_models) ? t.speech_models : [];
  return {
    text: String(t.text ?? words.map((w) => w.text).join(" ")).trim(),
    words,
    usd: (durationS / 3600) * ASSEMBLYAI_USD_PER_HOUR,
    model: `assemblyai/${t.speech_model_used ?? t.speech_model ?? models[0] ?? "universal"}`,
    estimated: true,
    durationS,
    language: typeof t.language_code === "string" ? t.language_code : undefined,
  };
}

export async function transcribeFile(
  settings: Settings,
  path: string,
  opts: { signal?: AbortSignal; language?: string } = {},
): Promise<{ text: string; words: SttWord[]; usd: number; model: string; estimated?: boolean; wordTimesSynthesised?: boolean; durationS?: number; language?: string }> {
  if (settings.keys.assemblyAi) return transcribeAssemblyAi(settings.keys.assemblyAi, path, opts);
  const model = settings.models.stt;
  if (!settings.keys.openRouter) throw new Error("No OpenRouter key. Set OPENROUTER_API_KEY in .env or keys.openRouter in settings.");

  const durationS = (await probeDurationMs(path)) / 1000;
  let pieces: Piece[];
  let tmpDir: string | null = null;
  let singleFormat = extname(path).slice(1).toLowerCase();
  if (durationS > STT_SPLIT_OVER_S) {
    const s = await splitAudio(path, opts.signal);
    tmpDir = s.dir;
    pieces = s.pieces;
    singleFormat = "mp3";
  } else {
    pieces = [{ path, offsetS: 0 }];
    if (!FORMATS.has(singleFormat)) {
      // unknown container (e.g. mp4/opus): re-encode to mp3 first
      tmpDir = await mkdtemp(join(tmpdir(), "avatarcut-stt-"));
      const out = join(tmpDir, "audio.mp3");
      await ffmpeg(["-i", path, "-vn", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", out], opts.signal);
      pieces = [{ path: out, offsetS: 0 }];
      singleFormat = "mp3";
    }
  }

  try {
    const words: SttWord[] = [];
    const texts: string[] = [];
    let usd = 0;
    let estimated = false;
    let synthesised = false;
    let total = 0;
    let language: string | undefined;
    for (const p of pieces) {
      const r = await transcribePiece(settings, p.path, singleFormat, opts);
      for (const w of r.words) {
        words.push({ text: w.text, startMs: Math.round((w.start + p.offsetS) * 1000), endMs: Math.round((w.end + p.offsetS) * 1000) });
      }
      if (r.text) texts.push(r.text);
      usd += r.usd;
      estimated ||= r.estimated;
      synthesised ||= r.synthesised;
      total += r.durationS;
      language ??= r.language;
    }
    return { text: texts.join(" ").trim(), words, usd, model, estimated, wordTimesSynthesised: synthesised, durationS: total, language };
  } finally {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

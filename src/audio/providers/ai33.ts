// ai33 (https://api.ai33.pro). The public site publishes no API reference, so this follows the behaviour in the
// project spec (6.10): submit an asynchronous task, poll it every 2.5 s, download an mp3 and a transcript JSON in
// segment/word format. Endpoint paths and field names below are best-effort and are kept in constants so they
// are easy to correct against a real account. Parsing of the task status is deliberately tolerant.
import { join } from "node:path";
import { chunkFileName } from "../chunk.js";
import { pollUntil, request, requestJson, speechTimeoutMs } from "./shared.js";
import { downloadTo } from "./common.js";
import { inRange, type SpeakInput, type SpeakResult, type VoiceProvider } from "./types.js";
import type { TranscriptSegment } from "../../core/types.js";

export const AI33_BASE = "https://api.ai33.pro";
export const AI33_PATHS = { submit: "/v1/task/text-to-speech", task: (id: string) => `/v1/task/${encodeURIComponent(id)}` };
export const AI33_MAX_CHARS = 1_000_000;

interface TaskInfo {
  id?: string;
  task_id?: string;
  status?: string;
  error?: string;
  message?: string;
  credit_cost?: number;
  credits?: number;
  audio_url?: string;
  transcript_url?: string;
  metadata?: { audio_url?: string; transcript_url?: string; transcript_credits?: number; [k: string]: unknown };
  [k: string]: unknown;
}

const DONE = new Set(["done", "completed", "complete", "success", "succeeded", "finished"]);
const FAILED = new Set(["failed", "error", "cancelled", "canceled"]);

export function ai33Result(t: TaskInfo): { audio?: string; transcript?: string; credits: number } {
  const audio = t.audio_url ?? t.metadata?.audio_url ?? (typeof t.result === "string" ? t.result : undefined);
  const transcript = t.transcript_url ?? t.metadata?.transcript_url;
  const credits = (Number(t.credit_cost ?? t.credits) || 0) + (Number(t.metadata?.transcript_credits) || 0);
  return { audio, transcript, credits };
}

export const ai33Provider: VoiceProvider = {
  service: "ai33",
  async speak(input: SpeakInput): Promise<SpeakResult> {
    const text = input.text.trim();
    if (!text) throw new Error("ai33 was given no text to speak");
    if (text.length > AI33_MAX_CHARS) throw new Error("the script is too long for ai33 (1,000,000 characters)");
    const headers = { Authorization: `Bearer ${input.apiKey}`, "xi-api-key": input.apiKey, "Content-Type": "application/json" };
    const speedApplied = inRange(input.speed, 0.5, 1.5) && Math.abs(input.speed - 1) > 0.001;
    const submit = await requestJson<TaskInfo>("ai33", AI33_BASE + AI33_PATHS.submit, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text,
        provider: input.provider ?? "elevenlabs",
        voice_id: input.voiceId,
        speed: speedApplied ? input.speed : 1,
        withTranscript: input.timings,
        file_name: input.base,
        ...(input.model ? { model_id: input.model } : {}),
      }),
      signal: input.signal,
    });
    const taskId = submit.json.task_id ?? submit.json.id;
    if (!taskId) throw new Error("ai33 did not return a task id");

    const done = await pollUntil<TaskInfo>(
      async () => {
        const { json } = await requestJson<TaskInfo>("ai33", AI33_BASE + AI33_PATHS.task(taskId), { headers, signal: input.signal });
        const st = String(json.status ?? "").toLowerCase();
        if (FAILED.has(st)) throw new Error(`ai33 could not make the voice: ${json.error ?? json.message ?? st}`);
        return DONE.has(st) ? { done: true, value: json } : { done: false };
      },
      { intervalMs: 2500, timeoutMs: speechTimeoutMs(text.length), signal: input.signal, what: "ai33 voice task" },
    );

    const r = ai33Result(done);
    if (!r.audio) throw new Error("ai33 finished the task without an audio file");
    if (input.timings && !r.transcript) throw new Error("ai33 finished the task without a transcript");
    const file = join(input.workDir, chunkFileName(input.base, 0));
    await downloadTo("ai33", r.audio, file, input.signal);
    let transcript: TranscriptSegment[] | null = null;
    if (r.transcript) {
      const res = await request("ai33", r.transcript, { signal: input.signal });
      transcript = normalizeSegments(await res.json());
    }
    input.progress?.(1, 1);
    return { parts: [{ file, transcript }], cost: { model: `ai33:${input.provider ?? "elevenlabs"}`, credits: r.credits || text.length, unit: "credits" }, speedApplied };
  },
};

/** Accept the transcript as an array of segments or as {segments}; keep only well-formed words. */
export function normalizeSegments(raw: unknown): TranscriptSegment[] | null {
  const arr = Array.isArray(raw) ? raw : Array.isArray((raw as { segments?: unknown })?.segments) ? (raw as { segments: unknown[] }).segments : null;
  if (!arr) return null;
  const segs: TranscriptSegment[] = [];
  for (const s of arr as { text?: string; words?: { text?: string; word?: string; start?: number; end?: number; type?: string }[] }[]) {
    const words = (s.words ?? [])
      .map((w) => ({ text: String(w.text ?? w.word ?? "").trim(), start: Number(w.start), end: Number(w.end), type: (w.type === "audio_event" ? "audio_event" : "word") as "word" | "audio_event" }))
      .filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end));
    if (words.length) segs.push({ text: s.text ?? words.map((w) => w.text).join(" "), words });
  }
  return segs.length ? segs : null;
}

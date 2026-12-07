// GenAIPro. Docs seen: https://github.com/WelliSolutions/GenAIPro-Labs (community wrapper; the vendor publishes
// no public reference). Library voices: POST {base}/v1/labs/task {input, voice_id, model_id, speed} returns
// {task_id}; the task is then polled until status "completed", whose `result` is an mp3 URL. Cloned voices use
// POST /v1/tts/{nova|sirius} {content, voice_asset_id, title}, polled at GET /v1/tts/{engine}/{id}. The status
// values and the cloned-voice shapes follow the project spec; they could not be checked against vendor docs.
import { join } from "node:path";
import { chunkFileName, splitForSpeech } from "../chunk.js";
import { downloadTo } from "./common.js";
import { pollUntil, requestJson, speechTimeoutMs } from "./shared.js";
import { elevenMaxChars } from "./elevenlabs.js";
import { inRange, type SpeakInput, type SpeakResult, type VoiceProvider } from "./types.js";

export const GENAIPRO_BASE = "https://genaipro.io/api";
export const CLONE_ENGINES = ["nova", "sirius"] as const;
export const CLONE_CREDITS_PER_CHAR: Record<string, number> = { nova: 0.7, sirius: 0.5 };
export const CLONE_MAX_CHARS = 10_000; // conservative: the spec gives no per-request limit for cloned voices

interface Task {
  task_id?: string;
  id?: string;
  status?: string;
  result?: string;
  error?: string;
  message?: string;
  [k: string]: unknown;
}

export const isCloneEngine = (m: string | null | undefined): m is (typeof CLONE_ENGINES)[number] => !!m && (CLONE_ENGINES as readonly string[]).includes(m);

export const genaiproProvider: VoiceProvider = {
  service: "genaipro",
  async speak(input: SpeakInput): Promise<SpeakResult> {
    const headers = { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" };
    const clone = isCloneEngine(input.model);
    const model = clone ? input.model! : input.model || (input.expressive ? "eleven_v3" : "eleven_multilingual_v2");
    const chunks = splitForSpeech(input.text, clone ? CLONE_MAX_CHARS : elevenMaxChars(model));
    if (!chunks.length) throw new Error("GenAIPro was given no text to speak");
    const speedApplied = !clone && inRange(input.speed, 0.7, 1.2) && Math.abs(input.speed - 1) > 0.001;
    const parts: SpeakResult["parts"] = [];
    let credits = 0;

    for (let i = 0; i < chunks.length; i++) {
      const text = chunks[i];
      const submitUrl = clone ? `${GENAIPRO_BASE}/v1/tts/${model}` : `${GENAIPRO_BASE}/v1/labs/task`;
      const body = clone
        ? { content: text, voice_asset_id: input.voiceId, title: `${input.base}-${i + 1}` }
        : { input: text, voice_id: input.voiceId, model_id: model, speed: speedApplied ? input.speed : 1 };
      const sub = await requestJson<Task>("GenAIPro", submitUrl, { method: "POST", headers, body: JSON.stringify(body), signal: input.signal });
      const id = sub.json.task_id ?? sub.json.id;
      if (!id) throw new Error("GenAIPro did not return a task id");
      const pollUrl = clone ? `${GENAIPRO_BASE}/v1/tts/${model}/${encodeURIComponent(id)}` : `${GENAIPRO_BASE}/v1/labs/task/${encodeURIComponent(id)}`;

      const task = await pollUntil<Task>(
        async () => {
          const { json } = await requestJson<Task>("GenAIPro", pollUrl, { headers, signal: input.signal });
          const st = String(json.status ?? "").toLowerCase();
          if (st === "completed") return { done: true, value: json };
          if (st === "failed" || st === "error") throw new Error(`GenAIPro could not make the voice: ${json.error ?? json.message ?? st}`);
          return { done: false };
        },
        { intervalMs: 2500, timeoutMs: speechTimeoutMs(text.length), signal: input.signal, what: "GenAIPro voice task" },
      );
      if (typeof task.result !== "string" || !task.result) throw new Error("GenAIPro finished the task without an audio file");
      const file = join(input.workDir, chunkFileName(input.base, i));
      await downloadTo("GenAIPro", task.result, file, input.signal);
      parts.push({ file, transcript: null });
      credits += clone ? Math.ceil(CLONE_CREDITS_PER_CHAR[model] * text.length) : text.length;
      input.progress?.(i + 1, chunks.length);
    }
    return { parts, cost: { model: `genaipro:${model}`, credits, unit: clone ? "credits" : "characters" }, speedApplied };
  },
};

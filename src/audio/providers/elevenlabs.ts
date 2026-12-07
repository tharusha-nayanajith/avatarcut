// ElevenLabs. Docs: https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps
// POST /v1/text-to-speech/{voice_id}/with-timestamps?output_format=mp3_44100_128, `xi-api-key` header.
// Body: text, model_id, voice_settings.speed, previous_request_ids. Response: audio_base64 + alignment
// (characters, character_start_times_seconds, character_end_times_seconds). The `request-id` response header
// is what previous_request_ids expects (documented under "Request IDs" in the ElevenLabs API reference).
import { join } from "node:path";
import { chunkFileName, splitForSpeech } from "../chunk.js";
import { requestJson } from "../http.js";
import { saveBytes, wordsFromChars } from "./common.js";
import { inRange, type SpeakInput, type SpeakResult, type VoiceProvider } from "./types.js";

export const ELEVEN_BASE = "https://api.elevenlabs.io";

/** Character limit for one request, per model. */
export function elevenMaxChars(model: string): number {
  if (model === "eleven_v3") return 4500;
  if (model === "eleven_multilingual_v2") return 9500;
  return 38_000; // turbo and flash
}

export const ELEVEN_MODELS = ["eleven_v3", "eleven_multilingual_v2", "eleven_turbo_v2_5", "eleven_flash_v2_5"] as const;

interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

export function elevenWords(a: Alignment) {
  return wordsFromChars({ chars: a.characters, starts: a.character_start_times_seconds, ends: a.character_end_times_seconds }, "event");
}

export const elevenProvider: VoiceProvider = {
  service: "elevenlabs",
  async speak(input: SpeakInput): Promise<SpeakResult> {
    const model = input.model || (input.expressive ? "eleven_v3" : "eleven_multilingual_v2");
    const chunks = splitForSpeech(input.text, elevenMaxChars(model));
    if (!chunks.length) throw new Error("ElevenLabs was given no text to speak");
    const speedApplied = inRange(input.speed, 0.7, 1.2) && Math.abs(input.speed - 1) > 0.001;
    const parts: SpeakResult["parts"] = [];
    const requestIds: string[] = [];
    let chars = 0;
    for (let i = 0; i < chunks.length; i++) {
      const body: Record<string, unknown> = { text: chunks[i], model_id: model };
      if (speedApplied) body.voice_settings = { speed: input.speed };
      // v3 does not take previous_request_ids; the other models use them for continuity between chunks.
      if (model !== "eleven_v3" && requestIds.length) body.previous_request_ids = requestIds.slice(-3);
      const { json, headers } = await requestJson<{ audio_base64: string; alignment?: Alignment | null; normalized_alignment?: Alignment | null }>(
        "ElevenLabs",
        `${ELEVEN_BASE}/v1/text-to-speech/${encodeURIComponent(input.voiceId)}/with-timestamps?output_format=mp3_44100_128`,
        { method: "POST", headers: { "xi-api-key": input.apiKey, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: input.signal },
      );
      const rid = headers.get("request-id");
      if (rid) requestIds.push(rid);
      if (!json.audio_base64) throw new Error("ElevenLabs returned no audio");
      const file = join(input.workDir, chunkFileName(input.base, i));
      await saveBytes(file, Buffer.from(json.audio_base64, "base64"));
      const al = json.alignment;
      const words = al?.characters?.length ? elevenWords(al) : [];
      parts.push({ file, transcript: words.length ? [{ text: words.filter((w) => w.type === "word").map((w) => w.text).join(" "), words }] : null });
      chars += chunks[i].length;
      input.progress?.(i + 1, chunks.length);
    }
    return { parts, cost: { model: `elevenlabs:${model}`, credits: chars, unit: "characters" }, speedApplied };
  },
};

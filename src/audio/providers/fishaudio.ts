// Fish Audio. Docs: https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech
// POST /v1/tts, Bearer auth, `model` header, JSON body, binary audio back. 402 = no credit.
// Credit check: https://docs.fish.audio/api-reference/endpoint/wallet/get-api-credit
import { join } from "node:path";
import { chunkFileName, splitForSpeech } from "../chunk.js";
import { HttpError, request, requestJson } from "../http.js";
import { stripAllBrackets } from "../tags.js";
import { saveBytes } from "./common.js";
import { inRange, type SpeakInput, type SpeakResult, type VoiceProvider } from "./types.js";

export const FISH_BASE = "https://api.fish.audio";
export const FISH_MAX_CHARS = 10_000;
export const FISH_DEFAULT_MODEL = "s2.1-pro";
export const FISH_FREE_MODEL = "s2.1-pro-free";

/** Remaining paid credit, or null if the account could not be queried. */
export async function fishCredit(apiKey: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const { json } = await requestJson<{ credit?: string | number }>("Fish Audio", `${FISH_BASE}/wallet/self/api-credit`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
    const n = Number(json.credit);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export const fishProvider: VoiceProvider = {
  service: "fishaudio",
  async speak(input: SpeakInput): Promise<SpeakResult> {
    const model = input.model || FISH_DEFAULT_MODEL;
    // No tag support: remove every bracket.
    const text = stripAllBrackets(input.text);
    const chunks = splitForSpeech(text, FISH_MAX_CHARS);
    if (!chunks.length) throw new Error("Fish Audio was given no text to speak");
    const speedApplied = inRange(input.speed, 0.5, 2);
    const speed = speedApplied ? input.speed : 1;
    const parts: SpeakResult["parts"] = [];
    let bytes = 0;
    for (let i = 0; i < chunks.length; i++) {
      const res = await request("Fish Audio", `${FISH_BASE}/v1/tts`, {
        method: "POST",
        headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json", model },
        body: JSON.stringify({
          text: chunks[i],
          reference_id: input.voiceId,
          format: "mp3",
          mp3_bitrate: 128,
          normalize: true,
          latency: "normal",
          prosody: { speed, volume: 0 },
        }),
        signal: input.signal,
      }).catch((e) => {
        if (e instanceof HttpError && e.status === 402) throw new HttpError("Fish Audio account is out of credit. Top it up or use another voice service.", 402);
        throw e;
      });
      const file = join(input.workDir, chunkFileName(input.base, i));
      await saveBytes(file, new Uint8Array(await res.arrayBuffer()));
      bytes += Buffer.byteLength(chunks[i], "utf8");
      parts.push({ file, transcript: null });
      input.progress?.(i + 1, chunks.length);
    }
    return { parts, cost: { model: `fishaudio:${model}`, credits: bytes, unit: "bytes" }, speedApplied };
  },
};

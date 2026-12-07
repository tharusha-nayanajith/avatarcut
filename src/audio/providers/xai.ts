// xAI text to speech. Docs: https://docs.x.ai/developers/model-capabilities/audio/text-to-speech
// POST /v1/tts: text, language, voice_id, speed (0.7-1.5), with_timestamps, output_format {codec, sample_rate, bit_rate}.
// Inline tags: [pause] [long-pause] [laugh] [cry] [smack] [click] [pop] [breath] [gasp].
// Wrapping tags: <loud> <soft> <whisper> <high> <low> <fast> <slow> <sing> <excited> <sad>.
// Without timestamps the body is raw audio; with them it is JSON {audio (base64), content_type, duration,
// audio_timestamps {graph_chars, graph_times [[start,end], ...]}}.
import { join } from "node:path";
import { chunkFileName, splitForSpeech } from "../chunk.js";
import { request } from "../http.js";
import { saveBytes, wordsFromChars } from "./common.js";
import { inRange, type SpeakInput, type SpeakResult, type VoiceProvider } from "./types.js";

export const XAI_BASE = "https://api.x.ai/v1";
export const XAI_MAX_CHARS = 50_000;

type Mapping = { kind: "inline"; tag: string } | { kind: "wrap"; tag: string } | { kind: "drop" };
const inline = (tag: string): Mapping => ({ kind: "inline", tag });
const wrap = (tag: string): Mapping => ({ kind: "wrap", tag });
const DROP: Mapping = { kind: "drop" };

/** Our tag vocabulary to xAI markup. Tags with no counterpart are dropped. */
export const XAI_TAG_MAP: Record<string, Mapping> = {
  laughs: inline("laugh"), chuckles: inline("laugh"), "laughs softly": inline("laugh"), snorts: inline("laugh"),
  sighs: inline("breath"), sigh: inline("breath"), exhales: inline("breath"),
  gasps: inline("gasp"), gasp: inline("gasp"), gulps: inline("gasp"), swallows: inline("click"),
  "clears throat": inline("click"), coughs: DROP, coughing: DROP,
  pause: inline("pause"), pauses: inline("pause"), hesitates: inline("pause"),
  whispers: wrap("whisper"), softly: wrap("soft"), calm: wrap("soft"), warmly: wrap("soft"), relieved: wrap("soft"),
  shouts: wrap("loud"), booming: wrap("loud"), angry: wrap("loud"), frustrated: wrap("loud"),
  excited: wrap("excited"), happy: wrap("excited"), happily: wrap("excited"), playfully: wrap("excited"), surprised: wrap("excited"), awe: wrap("excited"), mischievously: wrap("excited"),
  sad: wrap("sad"), sorrowful: wrap("sad"), tired: wrap("sad"),
  slow: wrap("slow"), slowly: wrap("slow"), "drawn out": wrap("slow"), thoughtful: wrap("slow"),
  rushed: wrap("fast"), nervous: wrap("fast"), stammers: wrap("fast"),
  serious: wrap("low"), flatly: wrap("low"), deadpan: wrap("low"), sarcastic: DROP, curious: DROP,
};

const WRAP_WORDS = 5;

/**
 * Translate our `[tag]` markers into xAI markup. Reactions become inline sound tags. Feelings and delivery
 * wrap the next few words, up to the end of the sentence.
 */
export function toXaiMarkup(text: string): string {
  const re = /\[([^\[\]\n]{1,40})\]/g;
  let out = "";
  let pos = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out += text.slice(pos, m.index);
    pos = m.index + m[0].length;
    const map = XAI_TAG_MAP[m[1].trim().toLowerCase()];
    if (!map || map.kind === "drop") continue;
    if (map.kind === "inline") {
      out += `[${map.tag}]`;
      continue;
    }
    const rest = text.slice(pos);
    // Take up to WRAP_WORDS words, stopping after sentence-ending punctuation or the next tag.
    const span = /^\s*(?:[^\s\[]+\s*)+/.exec(rest)?.[0] ?? "";
    const tokens = span.match(/\s*[^\s]+/g) ?? [];
    const take: string[] = [];
    for (const t of tokens) {
      take.push(t);
      if (take.length >= WRAP_WORDS || /[.!?…]["'”’)]*$/.test(t)) break;
    }
    const wrapped = take.join("");
    if (!wrapped.trim()) continue;
    const lead = /^\s*/.exec(wrapped)![0];
    out += `${lead}<${map.tag}>${wrapped.slice(lead.length)}</${map.tag}>`;
    pos += wrapped.length;
  }
  return (out + text.slice(pos)).replace(/[ \t]{2,}/g, " ").trim();
}

interface XaiJson {
  audio?: string;
  audio_timestamps?: { graph_chars: string[]; graph_times: [number, number][] };
}

export const xaiProvider: VoiceProvider = {
  service: "xai",
  async speak(input: SpeakInput): Promise<SpeakResult> {
    const text = toXaiMarkup(input.text);
    const chunks = splitForSpeech(text, XAI_MAX_CHARS);
    if (!chunks.length) throw new Error("xAI was given no text to speak");
    const speedApplied = inRange(input.speed, 0.7, 1.5) && Math.abs(input.speed - 1) > 0.001;
    const parts: SpeakResult["parts"] = [];
    let chars = 0;
    for (let i = 0; i < chunks.length; i++) {
      const res = await request("xAI", `${XAI_BASE}/tts`, {
        method: "POST",
        headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          text: chunks[i],
          voice_id: input.voiceId,
          language: "auto",
          speed: speedApplied ? input.speed : 1,
          with_timestamps: input.timings,
          output_format: { codec: "mp3", sample_rate: 44100 },
        }),
        signal: input.signal,
      });
      const file = join(input.workDir, chunkFileName(input.base, i));
      let transcript: SpeakResult["parts"][number]["transcript"] = null;
      if ((res.headers.get("content-type") ?? "").includes("json")) {
        const json = (await res.json()) as XaiJson;
        if (!json.audio) throw new Error("xAI returned no audio");
        await saveBytes(file, Buffer.from(json.audio, "base64"));
        const ts = json.audio_timestamps;
        if (ts?.graph_chars?.length) {
          const words = wordsFromChars({ chars: ts.graph_chars, starts: ts.graph_times.map((t) => t[0]), ends: ts.graph_times.map((t) => t[1]) }, "skip");
          if (words.length) transcript = [{ text: words.map((w) => w.text).join(" "), words }];
        }
      } else {
        await saveBytes(file, new Uint8Array(await res.arrayBuffer()));
      }
      parts.push({ file, transcript });
      chars += chunks[i].length;
      input.progress?.(i + 1, chunks.length);
    }
    return { parts, cost: { model: "xai:tts", credits: chars, unit: "characters" }, speedApplied };
  },
};

import { writeFile } from "node:fs/promises";
import { request } from "../http.js";
import type { Word } from "./types.js";

/** Download a (public) URL to a file. */
export async function downloadTo(service: string, url: string, file: string, signal?: AbortSignal): Promise<void> {
  const res = await request(service, url, { signal });
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

export async function saveBytes(file: string, bytes: Uint8Array): Promise<void> {
  await writeFile(file, bytes);
}

export interface CharAlignment {
  chars: string[];
  starts: number[];
  ends: number[];
}

/**
 * Build words from per-character timings by splitting at whitespace. A word runs from its first character's
 * start to its last character's end. `bracketTags: "event"` turns a `[tag]` into an audio_event word;
 * `"skip"` drops `[tag]` and `<tag>` / `</tag>` markup (and any character inside it) entirely.
 */
export function wordsFromChars(a: CharAlignment, bracketTags: "event" | "skip"): Word[] {
  const words: Word[] = [];
  let buf = "";
  let start = 0;
  let end = 0;
  const flush = () => {
    const text = buf.trim();
    if (text) words.push({ text, start, end, type: "word" });
    buf = "";
  };
  const n = a.chars.length;
  for (let i = 0; i < n; i++) {
    const c = a.chars[i];
    if (c === "[") {
      const close = a.chars.indexOf("]", i);
      if (close > i && close - i <= 42 && !a.chars.slice(i + 1, close).some((x) => x === "[" || x === "\n")) {
        flush();
        if (bracketTags === "event") {
          words.push({ text: a.chars.slice(i, close + 1).join(""), start: a.starts[i], end: a.ends[close], type: "audio_event" });
        }
        i = close;
        continue;
      }
    }
    if (bracketTags === "skip" && c === "<") {
      const close = a.chars.indexOf(">", i);
      const inner = close > i ? a.chars.slice(i + 1, close).join("") : "";
      if (close > i && /^\/?[a-z-]{2,20}$/.test(inner)) {
        flush();
        i = close;
        continue;
      }
    }
    if (/\s/.test(c)) {
      flush();
      continue;
    }
    if (!buf) start = a.starts[i];
    buf += c;
    end = a.ends[i];
  }
  flush();
  return words;
}

export function fileExtFor(contentType: string | null): string {
  return (contentType ?? "").includes("wav") ? "wav" : "mp3";
}

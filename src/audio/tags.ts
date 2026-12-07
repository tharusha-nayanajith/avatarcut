// Audio-tag vocabulary, script sanitising, expressive tagging and the tag transplant safeguard (spec 6.5, 6.6).
import { z } from "zod";
import type { Llm } from "../llm/types.js";
import { pool } from "../core/pool.js";

export const FEELING_TAGS = [
  "excited", "nervous", "frustrated", "sad", "sorrowful", "calm", "angry", "curious", "mischievously", "happy",
  "sarcastic", "serious", "thoughtful", "warmly", "surprised", "relieved", "happily", "awe", "tired",
] as const;
export const REACTION_TAGS = [
  "laughs", "chuckles", "laughs softly", "sighs", "sigh", "gasps", "gasp", "gulps", "swallows", "clears throat",
  "coughs", "coughing", "snorts", "exhales",
] as const;
export const DELIVERY_TAGS = [
  "whispers", "shouts", "softly", "pause", "pauses", "hesitates", "stammers", "rushed", "slow", "slowly",
  "drawn out", "booming", "flatly", "deadpan", "playfully",
] as const;

export const ALLOWED_TAGS: ReadonlySet<string> = new Set<string>([...FEELING_TAGS, ...REACTION_TAGS, ...DELIVERY_TAGS]);

const BRACKET = /\[([^\[\]\n]{1,40})\]/g;

export const isAllowedTag = (name: string) => ALLOWED_TAGS.has(name.trim().toLowerCase());

// ---------------------------------------------------------------- sanitising (6.5)

/**
 * Prepare the script for speech: drop bracketed notes that are not audio tags (allowed tags stay, lower-cased),
 * drop ">>" markers and lines made only of dashes, tidy spaces and blank lines.
 */
export function sanitizeScript(text: string): string {
  let t = text.replace(/\[([^\[\]\n]*)\]/g, (_m, inner: string) => (isAllowedTag(inner) ? `[${inner.trim().toLowerCase()}]` : ""));
  t = t.replace(/>>/g, "");
  t = t.replace(/^[ \t]*[-–—]{2,}[ \t]*$/gm, "");
  t = t.replace(/[ \t]{2,}/g, " ");
  t = t.replace(/[ \t]+([.,;:!?…])/g, "$1");
  t = t.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n");
  t = t.replace(/\n{3,}/g, "\n\n");
  return t.trim();
}

/** Remove every allowed audio tag (used for services that do not act on tags). */
export function stripTags(text: string): string {
  return text
    .replace(BRACKET, (m, inner: string) => (isAllowedTag(inner) ? "" : m))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?…])/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** Remove all bracketed content, tag or not (Fish Audio has no tag support). */
export function stripAllBrackets(text: string): string {
  return text.replace(/\[[^\[\]\n]*\]/g, "").replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([.,;:!?…])/g, "$1").trim();
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------- transplant (6.6 step 3)

export interface TagAt {
  tag: string;
  /** Number of plain words before the tag. */
  index: number;
}

/** Plain-word count and the (tag, word index) pairs of a text. Tags outside the vocabulary are ignored. */
export function extractTags(text: string): { words: number; tags: TagAt[]; rejected: number } {
  const tags: TagAt[] = [];
  let words = 0;
  let rejected = 0;
  let last = 0;
  const feed = (chunk: string) => {
    words += chunk.split(/\s+/).filter(Boolean).length;
  };
  for (const m of text.matchAll(/\[([^\[\]\n]{1,40})\]/g)) {
    feed(text.slice(last, m.index));
    const name = m[1].trim().toLowerCase();
    if (ALLOWED_TAGS.has(name)) tags.push({ tag: name, index: words });
    else rejected++;
    last = (m.index ?? 0) + m[0].length;
  }
  feed(text.slice(last));
  return { words, tags, rejected };
}

/**
 * Insert `tags` into `original` before the word at each index. The original text is only ever added to, never
 * edited, so its wording cannot change. Whitespace and line breaks are kept. Several tags at one index keep
 * their order; a tag past the last word goes at the end. Tags already present in the original count as
 * ordinary tokens, not words.
 */
export function insertTags(original: string, tags: TagAt[]): string {
  if (!tags.length) return original;
  const starts: number[] = [];
  for (const m of original.matchAll(/\S+/g)) {
    if (!/^\[[^\[\]]*\]$/.test(m[0])) starts.push(m.index ?? 0);
  }
  const byIndex = new Map<number, string[]>();
  for (const t of tags) {
    const i = Math.min(Math.max(0, t.index), starts.length);
    byIndex.set(i, [...(byIndex.get(i) ?? []), `[${t.tag}]`]);
  }
  let out = "";
  let pos = 0;
  for (const [i, group] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
    if (i >= starts.length) continue;
    out += original.slice(pos, starts[i]) + group.join(" ") + " ";
    pos = starts[i];
  }
  out += original.slice(pos);
  const tail = byIndex.get(starts.length);
  if (tail) out = out.replace(/\s*$/, "") + " " + tail.join(" ");
  return out;
}

/**
 * Take the tags out of the model's text and put them into the original at the same word positions. One tag per
 * position (no two in a row) and none outside the vocabulary. Returns null when the model's version has a
 * clearly different number of words, which means its positions cannot be trusted.
 */
export function transplantTags(original: string, modelText: string): { text: string; count: number } | null {
  const o = extractTags(original);
  const m = extractTags(modelText);
  const slack = Math.max(3, Math.round(o.words * 0.05));
  // The original may already carry tags; compare plain words only.
  if (Math.abs(m.words - o.words) > slack) return null;
  const seen = new Set<number>();
  const kept: TagAt[] = [];
  for (const t of m.tags) {
    if (seen.has(t.index)) continue;
    seen.add(t.index);
    kept.push(t);
  }
  return { text: insertTags(original, kept), count: kept.length };
}

// ---------------------------------------------------------------- pieces and the LLM pass

/** Cut text into pieces of at most `max` characters at sentence ends. Joined back with "" they equal the input. */
export function splitPieces(text: string, max = 2500): string[] {
  if (text.length <= max) return text ? [text] : [];
  const segs = text.match(/[^.!?…\n]*[.!?…]+["'”’)\]»]*\s*|[^.!?…\n]*\n\s*|[^.!?…\n]+$/g) ?? [text];
  const pieces: string[] = [];
  let cur = "";
  const push = (s: string) => {
    while (s.length > max) {
      // A segment longer than max: cut at the last whitespace before max.
      let cut = s.lastIndexOf(" ", max);
      if (cut < max / 2) cut = max;
      if (cur) {
        pieces.push(cur);
        cur = "";
      }
      pieces.push(s.slice(0, cut));
      s = s.slice(cut);
    }
    if (cur.length + s.length > max) {
      pieces.push(cur);
      cur = s;
    } else cur += s;
  };
  for (const s of segs) push(s);
  if (cur) pieces.push(cur);
  return pieces.filter((p) => p.length > 0);
}

export const TAG_GUIDE = [
  `Feelings: ${FEELING_TAGS.join(", ")}.`,
  `Reactions: ${REACTION_TAGS.join(", ")}.`,
  `Delivery: ${DELIVERY_TAGS.join(", ")}.`,
].join("\n");

const tagSchema = z.object({ script: z.string() });

export interface TagResult {
  text: string;
  tagCount: number;
  failedPieces: number;
}

function condense(s: string | undefined, max = 400): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

/** Ask the planner role to add performance tags, then transplant them so the user's words cannot change. */
export async function addExpressiveTags(
  llm: Llm,
  script: string,
  opts: { speaker: string; persona?: string; signal?: AbortSignal; concurrency?: number },
): Promise<TagResult> {
  const pieces = splitPieces(script, 2500);
  const system = [
    "You are a voice director. You add performance tags to a script that a narrator will read aloud, so the delivery sounds alive and fits the narrator's personality.",
    "Rules:",
    "- Return the same text, word for word. The only change you may make is inserting tags. Do not fix, reword, add or remove anything else.",
    "- A tag is a lowercase word or phrase in square brackets, for example [warmly]. Use only tags from the vocabulary you are given. Anything else will be thrown away.",
    "- Use tags sparingly, as seasoning: about one for every three to six sentences. Never put two tags next to each other.",
    "- Do not tag lines that ask the audience to buy, comment, like or subscribe.",
    "- A tag colours the next four or five words, so put it right before the words it should affect.",
    "Answer with the full text in the script field.",
  ].join("\n");

  let failed = 0;
  const results = await pool(pieces, opts.concurrency ?? 4, async (piece) => {
    const prompt = [
      `Narrator: ${opts.speaker}`,
      opts.persona ? `Personality: ${condense(opts.persona)}` : "",
      `Tag vocabulary:\n${TAG_GUIDE}`,
      `Script piece:\n${piece}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const { object } = await llm.object({ role: "textPlanner", schema: tagSchema, system, prompt, temperature: 0.3, timeoutMs: 90_000, name: "voice_tags", signal: opts.signal });
    const t = transplantTags(piece, object.script);
    if (!t) throw new Error("model changed the length of the text");
    return t;
  });

  let tagCount = 0;
  const out = results.map((r, i) => {
    if (r.status === "fulfilled") {
      tagCount += r.value.count;
      return r.value.text;
    }
    if (opts.signal?.aborted) throw r.reason;
    failed++;
    return pieces[i];
  });
  const joined = out.join("");
  // Final check: with tags removed the text must still equal the original.
  if (norm(stripTags(joined)) !== norm(stripTags(script))) return { text: script, tagCount: 0, failedPieces: failed };
  return { text: joined, tagCount, failedPieces: failed };
}

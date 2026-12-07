// Pure timing algorithms (spec 8.x) plus call-to-action detection (7.6).
import { z } from "zod";
import type { Llm } from "../llm/types.js";
import type { CtaSlot, Sentence, Timing, TranscriptSegment, Word } from "../core/types.js";

export interface TimedWord {
  text: string;
  startMs: number;
  endMs: number;
}

// ---------------------------------------------------------------- joining and tokens

const NO_SPACE_BEFORE = /^[.,;:!?…)\]}”’»%]+$/;
const NO_SPACE_AFTER = /^[(\[{“‘«¿¡]+$/;

/** Join words with single spaces, except none before closing punctuation and none after opening brackets. */
export function joinWords(words: { text: string }[]): string {
  let out = "";
  for (let i = 0; i < words.length; i++) {
    const t = words[i].text;
    if (i > 0 && !NO_SPACE_BEFORE.test(t) && !NO_SPACE_AFTER.test(words[i - 1].text)) out += " ";
    out += t;
  }
  return out;
}

/** Matching token: lower-case with everything except a-z and 0-9 removed. */
export function normToken(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// ---------------------------------------------------------------- 8.1 sentence segmentation

const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "st", "vs", "etc", "e.g", "i.e", "no", "jr", "sr", "inc", "co", "ft", "lb", "oz", "gal", "min", "sec", "hr"]);
const CLOSERS = `["'”’)\\]»]*`;
const SENTENCE_END = new RegExp(`[.!?…]${CLOSERS}$`);
const CLOSERS_END = new RegExp(`${CLOSERS}$`);

function endsSentence(word: string): boolean {
  if (!SENTENCE_END.test(word)) return false;
  const bare = word.replace(CLOSERS_END, "");
  if (bare.endsWith(".") && ABBREVIATIONS.has(bare.slice(0, -1).toLowerCase())) return false;
  return true;
}

function makeSentence(idx: number, words: TimedWord[]): Sentence {
  const ws: Word[] = words.map((w, i) => ({ idx: i, text: w.text, startMs: w.startMs, endMs: w.endMs }));
  return { idx, text: joinWords(ws), startMs: ws[0].startMs, endMs: ws[ws.length - 1].endMs, words: ws };
}

/** Group timed words into sentences. */
export function timingFromWords(words: TimedWord[]): Timing {
  const sentences: Sentence[] = [];
  let cur: TimedWord[] = [];
  for (const w of words) {
    cur.push(w);
    if (endsSentence(w.text)) {
      sentences.push(makeSentence(sentences.length, cur));
      cur = [];
    }
  }
  if (cur.length) sentences.push(makeSentence(sentences.length, cur));
  return { sentences, durationMs: sentences.length ? sentences[sentences.length - 1].endMs : 0 };
}

/** transcript.json (seconds) to timing: keep type "word", trim, drop empties, round to integer ms. */
export function timingFromTranscript(segments: TranscriptSegment[]): Timing {
  const words: TimedWord[] = [];
  for (const seg of segments) {
    for (const w of seg.words ?? []) {
      if (w.type !== "word") continue;
      const text = (w.text ?? "").trim();
      if (!text) continue;
      words.push({ text, startMs: Math.round(w.start * 1000), endMs: Math.round(w.end * 1000) });
    }
  }
  return timingFromWords(words);
}

// ---------------------------------------------------------------- 8.3 realign

export interface RealignResult {
  timing: Timing;
  matched: number;
  total: number;
  shiftMaxMs: number;
  shiftMeanMs: number;
}

/**
 * Move the (script-faithful) words of `old` onto the times heard in `fresh`. Wording is never taken from the
 * fresh words. Returns null when fewer than `minMatch` of the old words are found.
 */
export function realignTiming(old: Timing, fresh: TimedWord[], opts: { window?: number; minMatch?: number } = {}): RealignResult | null {
  const window = opts.window ?? 40;
  const minMatch = opts.minMatch ?? 0.8;
  const flat = old.sentences.flatMap((s) => s.words);
  const total = flat.length;
  if (!total) return null;
  const freshTok = fresh.map((f) => normToken(f.text));

  const hit: (number | null)[] = new Array(total).fill(null);
  let cursor = 0;
  let matched = 0;
  for (let i = 0; i < total; i++) {
    const tok = normToken(flat[i].text);
    if (!tok) continue;
    const stop = Math.min(freshTok.length, cursor + window);
    for (let j = cursor; j < stop; j++) {
      if (freshTok[j] === tok) {
        hit[i] = j;
        cursor = j + 1;
        matched++;
        break;
      }
    }
  }
  if (matched / total < minMatch) return null;

  const start = new Array<number>(total);
  const end = new Array<number>(total);
  for (let i = 0; i < total; i++) {
    if (hit[i] != null) {
      start[i] = fresh[hit[i]!].startMs;
      end[i] = fresh[hit[i]!].endMs;
    }
  }

  let i = 0;
  let prevEnd: number | null = null;
  while (i < total) {
    if (hit[i] != null) {
      prevEnd = end[i];
      i++;
      continue;
    }
    let j = i;
    while (j < total && hit[j] == null) j++;
    const n = j - i;
    if (j < total) {
      const nextStart = start[j];
      const gapStart: number = prevEnd ?? Math.max(0, nextStart - 300 * n);
      const gap = Math.max(0, nextStart - gapStart);
      for (let k = 0; k < n; k++) {
        const s = Math.round(gapStart + (gap * k) / n);
        const e = Math.round(gapStart + (gap * (k + 1)) / n);
        start[i + k] = s;
        end[i + k] = Math.max(s + 1, e);
      }
    } else {
      // After the final match: keep each word's old duration (at least 80 ms), 60 ms apart.
      let at: number = prevEnd ?? 0;
      for (let k = 0; k < n; k++) {
        const ow = flat[i + k];
        const dur = Math.max(80, ow.endMs - ow.startMs);
        start[i + k] = at + 60;
        end[i + k] = at + 60 + dur;
        at = end[i + k];
      }
    }
    prevEnd = end[j - 1];
    i = j;
  }

  let shiftSum = 0;
  let shiftMax = 0;
  for (let k = 0; k < total; k++) {
    if (hit[k] == null) continue;
    const d = Math.abs(start[k] - flat[k].startMs);
    shiftSum += d;
    shiftMax = Math.max(shiftMax, d);
  }

  const sentences: Sentence[] = [];
  let p = 0;
  let prevSentEnd = 0;
  for (const s of old.sentences) {
    const words: Word[] = s.words.map((w) => {
      const r = { ...w, startMs: start[p], endMs: end[p] };
      p++;
      return r;
    });
    let sStart = words.length ? words[0].startMs : s.startMs;
    let sEnd = words.length ? words[words.length - 1].endMs : s.endMs;
    sStart = Math.max(sStart, prevSentEnd);
    sEnd = Math.max(sEnd, sStart + 1);
    prevSentEnd = sEnd;
    sentences.push({ ...s, startMs: sStart, endMs: sEnd, words });
  }
  return {
    timing: { sentences, durationMs: sentences.length ? sentences[sentences.length - 1].endMs : 0 },
    matched,
    total,
    shiftMaxMs: shiftMax,
    shiftMeanMs: matched ? shiftSum / matched : 0,
  };
}

// ---------------------------------------------------------------- 8.4 long sentence splitting

const CONJUNCTIONS = new Set(["while", "but", "because", "and", "so", "until", "before", "after", "which", "when", "where", "whereas", "unless", "or", "then", "though", "although", "since", "yet", "as", "if"]);
const PUNCT_SEAM = new RegExp(`[,;:—–-]${CLOSERS}$`);

export const SPLIT = {
  maxWords: 10,
  maxMs: 4500,
  forceWords: 12,
  forceMs: 5000,
  minSideWords: 3,
  minSideMs: 1000,
} as const;

function splitWords(words: Word[]): Word[][] {
  const n = words.length;
  const spanStart = words[0].startMs;
  const spanEnd = words[n - 1].endMs;
  const span = Math.max(1, spanEnd - spanStart);
  if (!(n > SPLIT.maxWords || spanEnd - spanStart > SPLIT.maxMs)) return [words];

  let best = -1;
  let bestScore = -Infinity;
  for (let i = SPLIT.minSideWords - 1; i < n - SPLIT.minSideWords; i++) {
    let seam = 0;
    if (PUNCT_SEAM.test(words[i].text)) seam = 1;
    else if (CONJUNCTIONS.has(words[i + 1].text.toLowerCase().replace(/[^a-z]/g, ""))) seam = 0.7;
    if (!seam) continue;
    if (words[i].endMs - spanStart < SPLIT.minSideMs) continue;
    if (spanEnd - words[i + 1].startMs < SPLIT.minSideMs) continue;
    const at = (words[i].endMs + words[i + 1].startMs) / 2;
    const score = seam - Math.abs((at - spanStart) / span - 0.5);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }

  if (best < 0) {
    if (!(n >= SPLIT.forceWords || spanEnd - spanStart >= SPLIT.forceMs)) return [words];
    if (n < SPLIT.minSideWords * 2) return [words];
    const mid = spanStart + span / 2;
    let nearest = SPLIT.minSideWords - 1;
    let nearestD = Infinity;
    for (let i = 0; i < n - 1; i++) {
      const at = (words[i].endMs + words[i + 1].startMs) / 2;
      const d = Math.abs(at - mid);
      if (d < nearestD) {
        nearestD = d;
        nearest = i;
      }
    }
    best = Math.min(n - SPLIT.minSideWords - 1, Math.max(SPLIT.minSideWords - 1, nearest));
  }
  return [...splitWords(words.slice(0, best + 1)), ...splitWords(words.slice(best + 1))];
}

/** Cut sentences with more than 10 words or longer than 4.5 s into phrases at natural seams. */
export function splitLongSentences(timing: Timing): Timing {
  const out: Sentence[] = [];
  for (const s of timing.sentences) {
    if (!s.words.length) {
      out.push({ ...s, idx: out.length });
      continue;
    }
    for (const part of splitWords(s.words)) {
      const words = part.map((w, i) => ({ ...w, idx: i }));
      out.push({ idx: out.length, text: joinWords(words), startMs: words[0].startMs, endMs: words[words.length - 1].endMs, words });
    }
  }
  return { sentences: out, durationMs: out.length ? out[out.length - 1].endMs : timing.durationMs };
}

// ---------------------------------------------------------------- 8.5 subtitles

export const SRT_LINE = 42;
export const SRT_LINES = 2;

export function formatSrtTime(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const h = Math.floor(t / 3_600_000);
  const m = Math.floor((t % 3_600_000) / 60_000);
  const s = Math.floor((t % 60_000) / 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)},${p(t % 1000, 3)}`;
}

/** Greedy word wrap. A word longer than the line gets a line of its own. */
export function wrapLines(text: string, width = SRT_LINE): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const w of text.split(/\s+/).filter(Boolean)) {
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= width) cur += " " + w;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export interface Cue {
  startMs: number;
  endMs: number;
  lines: string[];
}

/** One cue per sentence, or several when the text does not fit two lines of 42 characters. */
export function buildCues(timing: Timing): Cue[] {
  const cues: Cue[] = [];
  for (const s of timing.sentences) {
    if (s.text.length <= SRT_LINE * SRT_LINES || !s.words.length) {
      const lines = wrapLines(s.text);
      if (lines.length) cues.push({ startMs: s.startMs, endMs: s.endMs, lines });
      continue;
    }
    let group: Word[] = [];
    const groups: Word[][] = [];
    for (const w of s.words) {
      const next = [...group, w];
      if (group.length && wrapLines(joinWords(next)).length > SRT_LINES) {
        groups.push(group);
        group = [w];
      } else group = next;
    }
    if (group.length) groups.push(group);
    for (const g of groups) cues.push({ startMs: g[0].startMs, endMs: g[g.length - 1].endMs, lines: wrapLines(joinWords(g)) });
  }
  return cues;
}

export function buildSrt(timing: Timing): string {
  return buildCues(timing)
    .map((c, i) => `${i + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(c.endMs)}\n${c.lines.join("\n")}\n`)
    .join("\n");
}

// ---------------------------------------------------------------- 7.6 calls to action

const rangeSchema = z.object({ fromIdx: z.number(), toIdx: z.number() });
const slotSchema = z.object({ present: z.boolean(), fromIdx: z.number(), toIdx: z.number() });
export const ctaSchema = z.object({
  products: z.array(rangeSchema),
  comment: slotSchema,
  tease: slotSchema,
  subscribe: slotSchema,
});
export type CtaResult = z.infer<typeof ctaSchema>;

const MAX_PLUG_LEN = 12;
const MAX_OTHER_LEN = 6;
const MAX_PLUGS = 3;

function clampRange(from: number, to: number, count: number, maxLen: number): [number, number] {
  const f = Math.min(count - 1, Math.max(0, Math.round(Number.isFinite(from) ? from : 0)));
  let t = Math.min(count - 1, Math.max(f, Math.round(Number.isFinite(to) ? to : f)));
  t = Math.min(t, f + maxLen - 1);
  return [f, t];
}

/** Turn the model's answer into stored rows: clamp indices, limit lengths, sort and de-overlap plugs. */
export function buildCtaSlots(result: CtaResult, sentences: Sentence[]): CtaSlot[] {
  const n = sentences.length;
  if (!n) return [];
  const textOf = (f: number, t: number) => sentences.slice(f, t + 1).map((s) => s.text).join(" ");
  const row = (slot: CtaSlot["slot"], f: number, t: number): CtaSlot => ({
    slot,
    afterSentenceIdx: Math.max(0, f - 1),
    fromSentenceIdx: f,
    toSentenceIdx: t,
    text: textOf(f, t),
    beatId: null,
  });

  const plugs = result.products
    .map((p) => clampRange(p.fromIdx, p.toIdx, n, MAX_PLUG_LEN))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const kept: [number, number][] = [];
  for (const r of plugs) {
    const last = kept[kept.length - 1];
    if (last && r[0] <= last[1]) continue;
    kept.push(r);
  }
  const out: CtaSlot[] = kept.slice(0, MAX_PLUGS).map(([f, t]) => row("product", f, t));
  for (const name of ["comment", "tease", "subscribe"] as const) {
    const s = result[name];
    if (!s?.present) continue;
    const [f, t] = clampRange(s.fromIdx, s.toIdx, n, MAX_OTHER_LEN);
    out.push(row(name, f, t));
  }
  return out;
}

export async function findSpokenCtas(
  llm: Llm,
  sentences: Sentence[],
  opts: { productTitle?: string | null; signal?: AbortSignal } = {},
): Promise<CtaSlot[]> {
  if (sentences.length < 3) return [];
  const numbered = sentences.map((s) => `${s.idx}: ${s.text}`).join("\n");
  const product = opts.productTitle?.trim();
  const system = [
    "You read a numbered voice-over transcript and mark the passages where the speaker asks the audience to do something.",
    "Report ranges of phrase numbers (fromIdx to toIdx, inclusive). Use only numbers that appear in the transcript.",
    "Kinds of passage:",
    "- products: every place the speaker recommends a product, guide, course or link. That includes telling people to scan a QR code or open a link, and what they get when they do. The same plug can come back later in the video, so list each occurrence separately. One range covers 1 to 12 phrases.",
    "- comment: the speaker asks viewers to leave a comment.",
    "- tease: the speaker points to another video to watch next.",
    "- subscribe: the speaker asks for a subscribe, a like or the notification bell. Never report a subscribe ask as a comment ask.",
    "Each of comment, tease and subscribe covers 1 to 6 phrases. If a kind does not occur, set present to false and both numbers to 0.",
  ].join("\n");
  const prompt = `${product ? `The video promotes this product: ${product}\n\n` : ""}Transcript, one phrase per line:\n${numbered}`;
  const { object } = await llm.object({ role: "textPlanner", schema: ctaSchema, system, prompt, temperature: 0, name: "cta_slots", signal: opts.signal });
  return buildCtaSlots(object, sentences);
}

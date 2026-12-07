// Caption cue algorithm (spec 4, B3). Pure: no node or browser APIs, so the Remotion bundle can import it too.

export interface TimedWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface CaptionCue {
  /** Display text including leading/trailing ellipses. */
  text: string;
  startMs: number;
  endMs: number;
  /** Words with their own timings, used for the highlight. The ellipses are not words. */
  words: TimedWord[];
  /** The cue continues a sentence that began in the previous cue. */
  ellipsisStart: boolean;
  /** The sentence goes on in the next cue. */
  ellipsisEnd: boolean;
}

export type CaptionAspect = "16:9" | "9:16";

export const CAPTION_LIMITS: Record<CaptionAspect, { chars: number; words: number }> = {
  "16:9": { chars: 56, words: 10 },
  "9:16": { chars: 30, words: 6 },
};

/** A lone trailing word may push a cue this many characters past the limit. */
export const LONE_WORD_SLACK = 6;

const SENTENCE_END = /[.!?…]["')\]”’]*$/;
const endsSentence = (w: TimedWord) => SENTENCE_END.test(w.text);
const joined = (ws: TimedWord[]) => ws.map((w) => w.text).join(" ");

/** Spread the words of a text over [startMs, endMs] in proportion to their character counts. */
export function spreadWords(text: string, startMs: number, endMs: number): TimedWord[] {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const weights = tokens.map((t) => t.length + 1);
  const total = weights.reduce((a, b) => a + b, 0);
  const span = Math.max(0, endMs - startMs);
  let acc = 0;
  return tokens.map((t, i) => {
    const s = startMs + Math.round((acc / total) * span);
    acc += weights[i];
    const e = startMs + Math.round((acc / total) * span);
    return { text: t, startMs: s, endMs: e };
  });
}

/** Flatten sentence timings to words. A sentence without word timings gets its text spread over its span. */
export function timingToWords(sentences: { text: string; startMs: number; endMs: number; words?: { text: string; startMs: number; endMs: number }[] }[]): TimedWord[] {
  const out: TimedWord[] = [];
  for (const s of sentences) {
    const ws = (s.words ?? []).filter((w) => w.text.trim());
    if (ws.length) for (const w of ws) out.push({ text: w.text.trim(), startMs: w.startMs, endMs: w.endMs });
    else out.push(...spreadWords(s.text, s.startMs, s.endMs));
  }
  return out;
}

/** Cues for a bare text with no word timings: the duration is split by character counts. */
export function cuesFromText(text: string, durationMs: number, aspect: CaptionAspect): CaptionCue[] {
  return buildCaptionCues(spreadWords(text, 0, durationMs), aspect);
}

export function buildCaptionCues(input: TimedWord[], aspect: CaptionAspect): CaptionCue[] {
  const lim = CAPTION_LIMITS[aspect];
  const words = input.map((w) => ({ ...w, text: w.text.trim() })).filter((w) => w.text);
  if (!words.length) return [];

  // 1. Group words: limits, then a break after sentence-ending punctuation once a cue has 2+ words.
  const groups: TimedWord[][] = [];
  let cur: TimedWord[] = [];
  for (const w of words) {
    if (cur.length && (cur.length >= lim.words || joined(cur).length + 1 + w.text.length > lim.chars)) {
      groups.push(cur);
      cur = [];
    }
    cur.push(w);
    if (endsSentence(w) && cur.length >= 2) {
      groups.push(cur);
      cur = [];
    }
  }
  if (cur.length) groups.push(cur);

  // 2. A lone word that continues a sentence joins the cue before it, if it still fits within limit + slack.
  const merged: TimedWord[][] = [];
  for (const g of groups) {
    const prev = merged[merged.length - 1];
    if (g.length === 1 && prev && !endsSentence(prev[prev.length - 1]) && joined([...prev, ...g]).length <= lim.chars + LONE_WORD_SLACK) {
      prev.push(g[0]);
    } else merged.push(g);
  }

  // 3. Ellipses and timing.
  const n = merged.length;
  const midSentence = merged.map((g, i) => i < n - 1 && !endsSentence(g[g.length - 1]));
  const cues: CaptionCue[] = [];
  let cursor = 0;
  merged.forEach((g, i) => {
    const ellipsisEnd = midSentence[i];
    const ellipsisStart = i > 0 && midSentence[i - 1];
    let core = joined(g);
    if (ellipsisEnd) core = core.replace(/[,;:\s]+$/, "");
    const startMs = Math.max(cursor, g[0].startMs);
    const endMs = Math.max(startMs, i < n - 1 ? merged[i + 1][0].startMs : g[g.length - 1].endMs);
    cursor = endMs;
    cues.push({
      text: `${ellipsisStart ? "…" : ""}${core}${ellipsisEnd ? "…" : ""}`,
      startMs,
      endMs,
      words: g,
      ellipsisStart,
      ellipsisEnd,
    });
  });
  return cues;
}

/** Index of the word being spoken: the last word that started by (time + lookahead). -1 before the first word. */
export function activeWordIndex(cue: CaptionCue, tMs: number, lookaheadMs = 60): number {
  let idx = -1;
  for (let i = 0; i < cue.words.length; i++) if (cue.words[i].startMs <= tMs + lookaheadMs) idx = i;
  return idx;
}

export function activeCue(cues: CaptionCue[], tMs: number): CaptionCue | null {
  for (const c of cues) if (tMs >= c.startMs && tMs < c.endMs) return c;
  return null;
}

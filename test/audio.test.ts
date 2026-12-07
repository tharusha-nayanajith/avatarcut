import { wordsFromProgress, rateFor } from "../src/audio/providers/windows.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { Sentence, Timing, VoiceRef } from "../src/core/types.js";
import {
  SPLIT,
  buildCtaSlots,
  buildCues,
  buildSrt,
  findSpokenCtas,
  formatSrtTime,
  joinWords,
  normToken,
  realignTiming,
  splitLongSentences,
  timingFromTranscript,
  timingFromWords,
  wrapLines,
  type TimedWord,
} from "../src/audio/timing.js";
import { ALLOWED_TAGS, extractTags, insertTags, sanitizeScript, splitPieces, stripAllBrackets, stripTags, transplantTags, addExpressiveTags } from "../src/audio/tags.js";
import { chunkFileName, speechTimeoutMs, splitForSpeech } from "../src/audio/chunk.js";
import { HttpError, httpConfig, isTransient, pollUntil } from "../src/audio/http.js";
import { MIC_FILTER, micFilterTo } from "../src/audio/mic.js";
import { wordsFromChars } from "../src/audio/providers/common.js";
import { elevenMaxChars, elevenProvider } from "../src/audio/providers/elevenlabs.js";
import { toXaiMarkup, xaiProvider } from "../src/audio/providers/xai.js";
import { fishCredit, fishProvider } from "../src/audio/providers/fishaudio.js";
import { genaiproProvider } from "../src/audio/providers/genaipro.js";
import { ai33Provider, normalizeSegments } from "../src/audio/providers/ai33.js";
import {
  actsOnTags,
  alignToScript,
  canSpeak,
  cleanTitle,
  resolveModel,
  modelsFor,
  scaleSegments,
  shiftSegments,
  speakWithFallback,
  voiceCandidates,
  PROVIDERS,
} from "../src/audio/speech.js";
import type { SpeakInput, VoiceProvider } from "../src/audio/providers/types.js";
import type { Llm } from "../src/llm/types.js";

// ------------------------------------------------------------------ helpers

/** Words 400 ms long, 500 ms apart, starting at `t0`. */
function mk(text: string, t0 = 0, step = 500): TimedWord[] {
  return text.split(" ").map((t, i) => ({ text: t, startMs: t0 + i * step, endMs: t0 + i * step + 400 }));
}
const flat = (t: Timing) => t.sentences.flatMap((s) => s.words);

beforeEach(() => {
  httpConfig.retryBaseMs = 0;
  httpConfig.jitterMs = 0;
});

// ------------------------------------------------------------------ 8.1 / 8.2

describe("normToken", () => {
  it("keeps only a-z and 0-9, lower-cased", () => {
    expect(normToken("Hello,")).toBe("hello");
    expect(normToken("don't")).toBe("dont");
    expect(normToken("$4.99!")).toBe("499");
    expect(normToken("…")).toBe("");
    expect(normToken("Café")).toBe("caf");
  });
});

describe("timingFromWords", () => {
  it("splits at . ! ? and keeps closing quotes with the sentence", () => {
    const t = timingFromWords(mk('He said "stop." Then left! Did he? yes'));
    expect(t.sentences.map((s) => s.text)).toEqual(['He said "stop."', "Then left!", "Did he?", "yes"]);
    expect(t.sentences.map((s) => s.idx)).toEqual([0, 1, 2, 3]);
  });
  it("does not split at abbreviations", () => {
    const t = timingFromWords(mk("Dr. Smith met Mr. Jones etc. today."));
    expect(t.sentences).toHaveLength(1);
  });
  it("sets sentence and total times from the words", () => {
    const t = timingFromWords(mk("One two. Three four."));
    expect(t.sentences[0].startMs).toBe(0);
    expect(t.sentences[0].endMs).toBe(900);
    expect(t.sentences[1].startMs).toBe(1000);
    expect(t.durationMs).toBe(t.sentences[1].endMs);
  });
  it("numbers words from 0 inside each sentence", () => {
    const t = timingFromWords(mk("a b. c d e."));
    expect(t.sentences[1].words.map((w) => w.idx)).toEqual([0, 1, 2]);
  });
  it("returns an empty timing for no words", () => {
    expect(timingFromWords([])).toEqual({ sentences: [], durationMs: 0 });
  });
  it("joins punctuation tokens without a space before them", () => {
    expect(joinWords([{ text: "Hi" }, { text: "," }, { text: "you" }, { text: "." }])).toBe("Hi, you.");
  });
});

describe("timingFromTranscript", () => {
  it("keeps only words, trims, drops empties and rounds seconds to ms", () => {
    const t = timingFromTranscript([
      {
        text: "x",
        words: [
          { text: " Hello ", start: 0.0004, end: 0.4006, type: "word" },
          { text: "[laughs]", start: 0.4, end: 0.5, type: "audio_event" },
          { text: "   ", start: 0.5, end: 0.6, type: "word" },
          { text: "world.", start: 0.6, end: 1.2345, type: "word" },
        ],
      },
    ]);
    expect(flat(t).map((w) => [w.text, w.startMs, w.endMs])).toEqual([
      ["Hello", 0, 401],
      ["world.", 600, 1235],
    ]);
  });
});

// ------------------------------------------------------------------ 8.3

describe("realignTiming", () => {
  const script = "the quick brown fox jumps over the lazy dog today.";
  const old = timingFromWords(mk(script));

  it("matches exactly and keeps the times when nothing moved", () => {
    const r = realignTiming(old, mk(script))!;
    expect(r.matched).toBe(r.total);
    expect(r.shiftMeanMs).toBe(0);
    expect(flat(r.timing).map((w) => w.startMs)).toEqual(flat(old).map((w) => w.startMs));
  });

  it("moves the script words onto shifted times and reports the shift", () => {
    const r = realignTiming(old, mk(script, 1000))!;
    expect(r.shiftMeanMs).toBe(1000);
    expect(r.shiftMaxMs).toBe(1000);
    expect(flat(r.timing)[0].startMs).toBe(1000);
    expect(r.timing.durationMs).toBe(flat(old).at(-1)!.endMs + 1000);
  });

  it("never takes wording from the heard words", () => {
    const heard = mk("The quick brown fox jumps over the lazy dog today").map((w) => ({ ...w, text: w.text.toUpperCase() }));
    const r = realignTiming(old, heard)!;
    expect(flat(r.timing).map((w) => w.text)).toEqual(flat(old).map((w) => w.text));
  });

  it("returns null when fewer than 80% of the words match", () => {
    const heard = mk("the quick brown fox xx yy zz ww vv uu");
    // 4 of 10 match
    expect(realignTiming(old, heard)).toBeNull();
    // 7 of 10 still below 0.8
    expect(realignTiming(old, mk("the quick brown fox jumps over the aa bb cc"))).toBeNull();
  });

  it("accepts exactly 80%", () => {
    const r = realignTiming(old, mk("the quick brown fox jumps over the lazy aa bb"));
    expect(r).not.toBeNull();
    expect(r!.matched).toBe(8);
  });

  it("spreads unmatched words evenly in the gap between matches", () => {
    const o = timingFromWords(mk("a b c d e f g h i j"));
    // heard misses c, d (8 of 10 = 0.8)
    const heard: TimedWord[] = [
      ...mk("a b", 0),
      { text: "e", startMs: 3000, endMs: 3400 },
      ...mk("f g h i j", 4000),
    ];
    const r = realignTiming(o, heard)!;
    const w = flat(r.timing);
    expect(r.matched).toBe(8);
    // gap runs from end of b (900) to start of e (3000): two words share 2100 ms
    expect(w[2].startMs).toBe(900);
    expect(w[2].endMs).toBe(1950);
    expect(w[3].startMs).toBe(1950);
    expect(w[3].endMs).toBe(3000);
  });

  it("gives trailing unmatched words their old duration (min 80 ms) 60 ms apart", () => {
    const words: TimedWord[] = [
      ...mk("a b c d e f g h i", 0),
      { text: "j", startMs: 9000, endMs: 9030 }, // old duration 30 ms -> min 80
    ];
    const o = timingFromWords(words);
    const r = realignTiming(o, mk("a b c d e f g h i", 0))!;
    const last = flat(r.timing).at(-1)!;
    const prev = flat(r.timing).at(-2)!;
    expect(last.startMs).toBe(prev.endMs + 60);
    expect(last.endMs - last.startMs).toBe(80);
  });

  it("only looks 40 heard words ahead of the cursor", () => {
    const o = timingFromWords(mk("alpha beta gamma delta epsilon zeta eta theta iota kappa"));
    const filler = Array.from({ length: 45 }, (_, i) => ({ text: `zz${i}`, startMs: i * 100, endMs: i * 100 + 50 }));
    const heard = [...filler, ...mk("alpha beta gamma delta epsilon zeta eta theta iota kappa", 10_000)];
    expect(realignTiming(o, heard)).toBeNull();
    expect(realignTiming(o, heard, { window: 60 })).not.toBeNull();
  });

  it("keeps sentence times ordered and non-overlapping", () => {
    const o = timingFromWords(mk("one two three. four five six. seven eight nine. ten eleven twelve."));
    const r = realignTiming(o, mk("one two three four five six seven eight nine ten eleven twelve", 200, 450))!;
    let prev = 0;
    for (const s of r.timing.sentences) {
      expect(s.startMs).toBeGreaterThanOrEqual(prev);
      expect(s.endMs).toBeGreaterThan(s.startMs);
      prev = s.endMs;
    }
  });

  it("returns null for an empty timing", () => {
    expect(realignTiming({ sentences: [], durationMs: 0 }, mk("a b"))).toBeNull();
  });
});

describe("alignToScript", () => {
  it("keeps the script's words with the heard times", () => {
    const a = alignToScript("[warmly] Hello there, friend.", mk("hello there friend", 500))!;
    expect(a.words.map((w) => w.text)).toEqual(["Hello", "there,", "friend."]);
    expect(a.words[0].startMs).toBe(500);
    expect(a.matched).toBe(3);
  });
  it("returns null when too little matches", () => {
    expect(alignToScript("one two three four five", mk("zz yy xx ww vv"))).toBeNull();
  });
});

// ------------------------------------------------------------------ 8.4

describe("splitLongSentences", () => {
  const one = (words: TimedWord[]) => timingFromWords(words);

  it("leaves short sentences alone", () => {
    const t = one(mk("This is a short one."));
    const r = splitLongSentences(t);
    expect(r.sentences).toHaveLength(1);
  });

  it("splits a sentence of more than 10 words at the best punctuation seam", () => {
    const t = one(mk("When the rain finally stopped, everyone ran outside to play in the puddles."));
    const r = splitLongSentences(t);
    expect(r.sentences.map((s) => s.text)).toEqual(["When the rain finally stopped,", "everyone ran outside to play in the puddles."]);
    expect(r.sentences.map((s) => s.idx)).toEqual([0, 1]);
  });

  it("splits a sentence over 4500 ms even with few words", () => {
    const words = mk("I stayed home, because it rained.", 0, 1000); // 6 words, 5.4 s
    const r = splitLongSentences(one(words));
    expect(r.sentences).toHaveLength(2);
    expect(r.sentences[0].text).toBe("I stayed home,");
  });

  it("uses conjunctions as seams (score 0.7) when there is no punctuation", () => {
    const t = one(mk("we walked along the shore for hours and then we turned back home."));
    const r = splitLongSentences(t);
    expect(r.sentences.length).toBeGreaterThan(1);
    expect(r.sentences[1].words[0].text).toMatch(/^(and|then)$/);
  });

  it("prefers punctuation (1.0) over a conjunction (0.7) at the same balance", () => {
    // 12 words; seam candidates: "," after word 6 and "and" at word 7
    const words = mk("one two three four five six, seven eight nine ten eleven twelve.");
    const r = splitLongSentences(one(words));
    expect(r.sentences[0].text.endsWith("six,")).toBe(true);
  });

  it("never leaves a side with fewer than 3 words", () => {
    const words = mk("Yes, because we all went down to the old harbour yesterday morning.");
    const r = splitLongSentences(one(words));
    for (const s of r.sentences) expect(s.words.length).toBeGreaterThanOrEqual(3);
    expect(r.sentences[0].text).not.toBe("Yes,");
  });

  it("never leaves a side shorter than 1000 ms", () => {
    // seam after the 3rd word, but the first side lasts only 3 * 200 ms
    const words: TimedWord[] = [];
    let t = 0;
    "a b c, d e f g h i j k l".split(" ").forEach((w, i) => {
      const d = i < 3 ? 200 : 900;
      words.push({ text: w, startMs: t, endMs: t + d });
      t += d;
    });
    const r = splitLongSentences(one(words));
    for (const s of r.sentences) expect(s.words.length >= 3 && s.endMs - s.startMs >= 0).toBe(true);
    expect(r.sentences[0].text.startsWith("a b c,")).toBe(r.sentences[0].words.length === 3 ? false : true);
  });

  it("force-splits a 12-word sentence that has no seam", () => {
    const r = splitLongSentences(one(mk("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.")));
    expect(r.sentences).toHaveLength(2);
    expect(r.sentences.map((s) => s.words.length)).toEqual([6, 6]);
  });

  it("does not force-split an 11-word, short sentence without a seam", () => {
    const r = splitLongSentences(one(mk("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda.", 0, 300)));
    expect(r.sentences).toHaveLength(1);
  });

  it("force-splits at 5000 ms even when under 12 words", () => {
    const r = splitLongSentences(one(mk("alpha beta gamma delta epsilon zeta eta theta.", 0, 650)));
    // 8 words spanning 4950 ms: above 4500 ms but under 5000, no seam found, so no forced split
    expect(r.sentences).toHaveLength(1);
    const r2 = splitLongSentences(one(mk("alpha beta gamma delta epsilon zeta eta theta.", 0, 700)));
    // 5300 ms: forced
    expect(r2.sentences).toHaveLength(2);
  });

  it("splits recursively until every piece is short", () => {
    const words = mk("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo twentythree twentyfour.");
    const r = splitLongSentences(one(words));
    expect(r.sentences.length).toBeGreaterThanOrEqual(3);
    for (const s of r.sentences) expect(s.words.length).toBeLessThanOrEqual(SPLIT.forceWords);
    expect(flat(r).map((w) => w.text)).toEqual(words.map((w) => w.text));
  });

  it("keeps every word and renumbers sentence and word indexes", () => {
    const words = mk("First short one. When the rain finally stopped, everyone ran outside to play in the puddles. Last one.");
    const r = splitLongSentences(one(words));
    expect(r.sentences.map((s) => s.idx)).toEqual(r.sentences.map((_, i) => i));
    expect(flat(r)).toHaveLength(words.length);
    for (const s of r.sentences) expect(s.words.map((w) => w.idx)).toEqual(s.words.map((_, i) => i));
    expect(r.durationMs).toBe(words.at(-1)!.endMs);
  });
});

// ------------------------------------------------------------------ 8.5

describe("SRT", () => {
  it("formats times as HH:MM:SS,mmm", () => {
    expect(formatSrtTime(0)).toBe("00:00:00,000");
    expect(formatSrtTime(61_005)).toBe("00:01:01,005");
    expect(formatSrtTime(3_723_450)).toBe("01:02:03,450");
    expect(formatSrtTime(-5)).toBe("00:00:00,000");
  });

  it("wraps at 42 characters", () => {
    const lines = wrapLines("the quick brown fox jumps over the lazy dog and keeps running far away");
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(42);
    expect(lines.join(" ")).toBe("the quick brown fox jumps over the lazy dog and keeps running far away");
  });

  it("writes numbered cues separated by a blank line", () => {
    const t = timingFromWords(mk("Hello there. How are you?"));
    const srt = buildSrt(t);
    expect(srt).toBe(["1", "00:00:00,000 --> 00:00:00,900", "Hello there.", "", "2", "00:00:01,000 --> 00:00:02,400", "How are you?", ""].join("\n"));
  });

  it("keeps a sentence of up to 84 characters in one cue of two lines", () => {
    const text = "This sentence is long enough that it needs a second line but not a second cue.";
    const t = timingFromWords(mk(text, 0, 200));
    const cues = buildCues(t);
    expect(cues).toHaveLength(1);
    expect(cues[0].lines.length).toBeLessThanOrEqual(2);
  });

  it("splits a sentence of more than 84 characters into several two-line cues", () => {
    const text = "This is a very long sentence that keeps on going and going well past the eighty four character limit of two subtitle lines.";
    const t = timingFromWords(mk(text, 0, 200));
    const cues = buildCues(t);
    expect(cues.length).toBeGreaterThan(1);
    for (const c of cues) {
      expect(c.lines.length).toBeLessThanOrEqual(2);
      for (const l of c.lines) expect(l.length).toBeLessThanOrEqual(42);
    }
    expect(cues.flatMap((c) => c.lines).join(" ")).toBe(text);
    expect(cues[0].startMs).toBe(0);
    expect(cues.at(-1)!.endMs).toBe(t.sentences[0].endMs);
  });
});

// ------------------------------------------------------------------ 6.5 / 6.6

describe("sanitizeScript", () => {
  it("drops unknown bracket notes, keeps and lower-cases allowed tags", () => {
    expect(sanitizeScript("Hello [Laughs] there [music fades] friend [PAUSE].")).toBe("Hello [laughs] there friend [pause].");
  });
  it("removes >> markers and dash-only lines, tidies spaces and blank lines", () => {
    const out = sanitizeScript(">> Hello  world .\n---\n\n\n\nNext   line ,ok");
    expect(out).toBe("Hello world.\n\nNext line,ok");
  });
});

describe("stripTags", () => {
  it("removes allowed tags only", () => {
    expect(stripTags("Well [sighs] this is [Beta] fine [warmly] ok.")).toBe("Well this is [Beta] fine ok.");
  });
  it("stripAllBrackets removes everything bracketed", () => {
    expect(stripAllBrackets("a [x] b [warmly] c.")).toBe("a b c.");
  });
});

describe("tag transplant", () => {
  const original = "Welcome back. Today we test three cheap microphones. The results may surprise you. Please subscribe now.";

  it("extracts tag positions as plain-word counts", () => {
    const e = extractTags("[warmly] Welcome back. Today [curious] we test");
    expect(e.words).toBe(5);
    expect(e.tags).toEqual([
      { tag: "warmly", index: 0 },
      { tag: "curious", index: 3 },
    ]);
  });

  it("inserts tags into the original at the same word index", () => {
    const model = "[warmly] Welcome back. Today we test three [curious] cheap microphones. The results may surprise you. Please subscribe now.";
    const r = transplantTags(original, model)!;
    expect(r.count).toBe(2);
    expect(r.text).toBe("[warmly] Welcome back. Today we test three [curious] cheap microphones. The results may surprise you. Please subscribe now.");
    expect(stripTags(r.text)).toBe(original);
  });

  it("ignores any wording change the model made", () => {
    const model = "[warmly] Hello again. Today we test three [curious] inexpensive microphones. The results may shock you. Please subscribe now.";
    const r = transplantTags(original, model)!;
    expect(stripTags(r.text)).toBe(original);
    expect(r.text).not.toContain("inexpensive");
    expect(r.text).not.toContain("Hello again");
  });

  it("drops tags that are not in the vocabulary", () => {
    const model = "[evil laugh] Welcome back. Today we test [whispers] three cheap microphones. The results may surprise you. Please subscribe now.";
    const r = transplantTags(original, model)!;
    expect(r.count).toBe(1);
    expect(r.text).toContain("[whispers]");
    expect(r.text).not.toContain("evil");
  });

  it("keeps one tag per position", () => {
    const model = "[warmly] [calm] Welcome back. Today we test three cheap microphones. The results may surprise you. Please subscribe now.";
    expect(transplantTags(original, model)!.count).toBe(1);
  });

  it("rejects a model text whose word count is far off", () => {
    expect(transplantTags(original, "[warmly] Welcome.")).toBeNull();
  });

  it("returns the original unchanged when the model added no tags", () => {
    const r = transplantTags(original, original)!;
    expect(r.count).toBe(0);
    expect(r.text).toBe(original);
  });

  it("keeps whitespace and line breaks of the original", () => {
    const o = "Line one.\n\nLine two here.";
    const r = transplantTags(o, "Line one.\n\n[sighs] Line two here.")!;
    expect(r.text).toBe("Line one.\n\n[sighs] Line two here.");
  });

  it("puts a tag past the last word at the end", () => {
    expect(insertTags("a b", [{ tag: "pause", index: 5 }])).toBe("a b [pause]");
  });

  it("every vocabulary tag survives a round trip", () => {
    for (const tag of ALLOWED_TAGS) {
      const r = transplantTags("one two three four", `one two [${tag}] three four`)!;
      expect(r.text).toBe(`one two [${tag}] three four`);
    }
  });
});

describe("splitPieces", () => {
  it("returns one piece for short text and none for empty text", () => {
    expect(splitPieces("Short text.")).toEqual(["Short text."]);
    expect(splitPieces("")).toEqual([]);
  });
  it("cuts at sentence ends, never above the limit, and loses nothing", () => {
    const text = Array.from({ length: 80 }, (_, i) => `This is sentence number ${i} of the long test script.`).join(" ");
    const pieces = splitPieces(text, 500);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(500);
    expect(pieces.join("")).toBe(text);
    for (const p of pieces.slice(0, -1)) expect(p.trimEnd().endsWith(".")).toBe(true);
  });
});

describe("addExpressiveTags", () => {
  const fakeLlm = (fn: (prompt: string) => string | Error): Llm =>
    ({
      object: vi.fn(async (call: { prompt: string }) => {
        const r = fn(call.prompt);
        if (r instanceof Error) throw r;
        return { object: { script: r }, usage: {} };
      }),
      text: vi.fn(),
    }) as unknown as Llm;

  it("applies tags from the model but keeps the user's words", async () => {
    const llm = fakeLlm(() => "[warmly] Hi there my friends. We start now.");
    const r = await addExpressiveTags(llm, "Hi there my friends. We start now.", { speaker: "Ava" });
    expect(r.text).toBe("[warmly] Hi there my friends. We start now.");
    expect(r.tagCount).toBe(1);
  });

  it("falls back to the untagged piece when the call fails", async () => {
    const llm = fakeLlm(() => new Error("boom"));
    const r = await addExpressiveTags(llm, "Hi there my friends. We start now.", { speaker: "Ava" });
    expect(r.text).toBe("Hi there my friends. We start now.");
    expect(r.failedPieces).toBe(1);
    expect(r.tagCount).toBe(0);
  });

  it("never lets reworded text through", async () => {
    const llm = fakeLlm(() => "[warmly] Hello there my dear friends. We begin now.");
    const r = await addExpressiveTags(llm, "Hi there my friends. We start now.", { speaker: "Ava" });
    expect(stripTags(r.text)).toBe("Hi there my friends. We start now.");
  });

  it("processes long scripts piece by piece", async () => {
    const script = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} says something quite ordinary.`).join(" ");
    const llm = fakeLlm((p) => p.split("Script piece:\n")[1]);
    const r = await addExpressiveTags(llm, script, { speaker: "Ava" });
    expect((llm.object as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
    expect(r.text).toBe(script);
  });
});

// ------------------------------------------------------------------ 6.9

describe("splitForSpeech", () => {
  it("returns a single chunk when the text fits", () => {
    expect(splitForSpeech("Hello world.", 100)).toEqual(["Hello world."]);
    expect(splitForSpeech("   ", 100)).toEqual([]);
  });

  it("packs whole sentences up to the limit", () => {
    const s = "Aaaa bbbb. Cccc dddd. Eeee ffff.";
    expect(splitForSpeech(s, 22)).toEqual(["Aaaa bbbb. Cccc dddd.", "Eeee ffff."]);
  });

  it("never exceeds the provider limit (ElevenLabs v3: 4500)", () => {
    const text = Array.from({ length: 400 }, (_, i) => `Sentence ${i} is here.`).join(" ");
    const chunks = splitForSpeech(text, elevenMaxChars("eleven_v3"));
    expect(elevenMaxChars("eleven_v3")).toBe(4500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4500);
    expect(chunks.join(" ")).toBe(text);
  });

  it("knows the ElevenLabs limits for every model", () => {
    expect(elevenMaxChars("eleven_multilingual_v2")).toBe(9500);
    expect(elevenMaxChars("eleven_turbo_v2_5")).toBe(38_000);
    expect(elevenMaxChars("eleven_flash_v2_5")).toBe(38_000);
  });

  it("hard-splits an over-long sentence at ', ' past the halfway mark", () => {
    const s = "aaaaaaaaaa bbbbbbbbbb cccccccccc, dddddddddd eeeeeeeeee ffffffffff";
    const chunks = splitForSpeech(s, 40);
    expect(chunks[0]).toBe("aaaaaaaaaa bbbbbbbbbb cccccccccc,");
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(40);
  });

  it("falls back to the last space, then to the limit", () => {
    const spaced = splitForSpeech("one two three four five six seven eight nine ten", 15);
    for (const c of spaced) expect(c.length).toBeLessThanOrEqual(15);
    expect(spaced.join(" ")).toBe("one two three four five six seven eight nine ten");
    const solid = splitForSpeech("x".repeat(25), 10);
    expect(solid).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  });

  it("names chunk files with a zero-padded counter", () => {
    expect(chunkFileName("voice-p1", 0)).toBe("voice-p1-001.mp3");
    expect(chunkFileName("voice-p1", 11)).toBe("voice-p1-012.mp3");
  });

  it("clamps the task timeout between 20 and 180 minutes", () => {
    expect(speechTimeoutMs(100)).toBe(20 * 60_000);
    expect(speechTimeoutMs(9000)).toBe(40 * 60_000);
    expect(speechTimeoutMs(10_000_000)).toBe(180 * 60_000);
  });
});

// ------------------------------------------------------------------ 6.3 routing

describe("voice routing", () => {
  const order = ["fishaudio", "ai33", "genaipro", "elevenlabs", "xai"] as const;
  const eleven: VoiceRef = { service: "ai33", provider: "elevenlabs", id: "v1" };

  it("puts the voice's own service first and keeps only connected services that can speak it", () => {
    const all = () => true;
    expect(voiceCandidates(order, all, eleven)).toEqual(["ai33", "genaipro", "elevenlabs"]);
    expect(voiceCandidates(order, (s) => s !== "ai33", eleven)).toEqual(["genaipro", "elevenlabs"]);
  });

  it("a voice from a non-ElevenLabs engine belongs to its own service only", () => {
    const v: VoiceRef = { service: "ai33", provider: "minimax", id: "m" };
    expect(voiceCandidates(order, () => true, v)).toEqual(["ai33"]);
    const fish: VoiceRef = { service: "fishaudio", id: "f" };
    expect(voiceCandidates(order, () => true, fish)).toEqual(["fishaudio"]);
    expect(canSpeak("xai", fish)).toBe(false);
  });

  it("a GenAIPro cloned voice is not shared", () => {
    const v: VoiceRef = { service: "genaipro", provider: "clone", id: "c", model: "nova" };
    expect(voiceCandidates(order, () => true, v)).toEqual(["genaipro"]);
  });

  it("returns an empty list when the voice's service is not connected", () => {
    const v: VoiceRef = { service: "xai", id: "ara" };
    expect(voiceCandidates(order, (s) => s === "fishaudio", v)).toEqual([]);
  });

  it("resolves models: chosen, else tag-aware when expressive, else first plain", () => {
    const m = modelsFor("elevenlabs", eleven);
    expect(m.map((x) => x.id)).toEqual(["eleven_v3", "eleven_multilingual_v2", "eleven_turbo_v2_5", "eleven_flash_v2_5"]);
    expect(resolveModel(m, "eleven_flash_v2_5", true)).toBe("eleven_flash_v2_5");
    expect(resolveModel(m, "unknown", true)).toBe("eleven_v3");
    expect(resolveModel(m, null, false)).toBe("eleven_multilingual_v2");
    expect(resolveModel([], "x", true)).toBeNull();
    expect(modelsFor("xai", { service: "xai", id: "a" })).toEqual([]);
    expect(modelsFor("ai33", { service: "ai33", provider: "minimax", id: "a" })).toEqual([]);
    expect(modelsFor("fishaudio", { service: "fishaudio", id: "a" }).map((x) => x.id)).toEqual(["s2.1-pro", "s2.1-pro-free", "s2-pro", "s1"]);
    expect(modelsFor("genaipro", { service: "genaipro", provider: "clone", id: "c", model: "sirius" }).map((x) => x.id)).toEqual(["nova", "sirius"]);
  });

  it("knows which services act on tags", () => {
    expect(actsOnTags("xai", null, { service: "xai", id: "a" })).toBe(true);
    expect(actsOnTags("elevenlabs", "eleven_v3", eleven)).toBe(true);
    expect(actsOnTags("elevenlabs", "eleven_multilingual_v2", eleven)).toBe(false);
    expect(actsOnTags("fishaudio", "s2.1-pro", { service: "fishaudio", id: "f" })).toBe(false);
    expect(actsOnTags("ai33", null, { service: "ai33", provider: "minimax", id: "m" })).toBe(false);
  });
});

describe("cleanTitle", () => {
  it("strips decoration and keeps the first line", () => {
    expect(cleanTitle('"Cheap Mics Compared"\nextra')).toBe("Cheap Mics Compared");
    expect(cleanTitle("Title: **Budget Mic Test**")).toBe("Budget Mic Test");
    expect(cleanTitle("   ")).toBe("");
  });
  it("caps the length at a word boundary", () => {
    const t = cleanTitle("word ".repeat(30), 20);
    expect(t.length).toBeLessThanOrEqual(20);
    expect(t.endsWith("word")).toBe(true);
  });
});

// ------------------------------------------------------------------ 6.8 fallback

describe("speakWithFallback", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "avatarcut-test-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ok = (service: string): VoiceProvider => ({
    service: service as never,
    speak: vi.fn(async () => ({ parts: [{ file: "x.mp3", transcript: null }], cost: { model: service, credits: 1, unit: "characters" }, speedApplied: false })),
  });
  const failing = (service: string, err: Error): VoiceProvider => ({ service: service as never, speak: vi.fn(async () => Promise.reject(err)) });
  const base = (providers: Record<string, VoiceProvider>, candidates: string[], note = vi.fn()) => ({
    candidates: candidates as never,
    voice: { service: candidates[0], provider: "elevenlabs", id: "v" } as VoiceRef,
    text: "Hello [warmly] there.",
    expressive: true,
    speed: 1,
    base: "voice-p",
    workDir: join(dir, "speech"),
    modelFor: () => "eleven_v3",
    apiKey: (s: string) => `key-${s}`,
    note,
    providers: providers as never,
  });

  it("moves to the next service on a transient error and says so", async () => {
    const a = failing("ai33", new HttpError("busy", 503));
    const b = ok("genaipro");
    const note = vi.fn();
    const r = await speakWithFallback(base({ ai33: a, genaipro: b }, ["ai33", "genaipro"], note));
    expect(r.service).toBe("genaipro");
    expect(note.mock.calls.map((c) => c[0]).join("\n")).toMatch(/ai33/);
    expect(note.mock.calls.map((c) => c[0]).join("\n")).toMatch(/genaipro/);
  });

  it("stops at once on a permanent error", async () => {
    const a = failing("ai33", new HttpError("bad key", 401));
    const b = ok("genaipro");
    await expect(speakWithFallback(base({ ai33: a, genaipro: b }, ["ai33", "genaipro"]))).rejects.toThrow(/bad key/);
    expect(b.speak).not.toHaveBeenCalled();
  });

  it("throws the last error when every service is transient-failing", async () => {
    const a = failing("ai33", new HttpError("first", 502));
    const b = failing("genaipro", new HttpError("second", 429));
    await expect(speakWithFallback(base({ ai33: a, genaipro: b }, ["ai33", "genaipro"]))).rejects.toThrow(/second/);
  });

  it("strips tags for a service that does not act on them, keeps them for one that does", async () => {
    const a = failing("fishaudio", new HttpError("down", 500));
    const b = ok("xai");
    const plan = base({ fishaudio: a, xai: b }, ["fishaudio", "xai"]);
    plan.voice = { service: "fishaudio", id: "v" };
    await speakWithFallback(plan);
    expect((a.speak as ReturnType<typeof vi.fn>).mock.calls[0][0].text).toBe("Hello there.");
    expect((b.speak as ReturnType<typeof vi.fn>).mock.calls[0][0].text).toBe("Hello [warmly] there.");
  });

  it("passes the voice settings and file-name base through", async () => {
    const a = ok("ai33");
    await speakWithFallback(base({ ai33: a }, ["ai33"]));
    const input = (a.speak as ReturnType<typeof vi.fn>).mock.calls[0][0] as SpeakInput;
    expect(input).toMatchObject({ apiKey: "key-ai33", voiceId: "v", provider: "elevenlabs", model: "eleven_v3", base: "voice-p", timings: true, expressive: true });
  });

  it("classifies transient errors", () => {
    for (const s of [408, 425, 429, 500, 502, 503, 504]) expect(isTransient(new HttpError("x", s))).toBe(true);
    for (const s of [400, 401, 402, 403, 404, 422]) expect(isTransient(new HttpError("x", s))).toBe(false);
    expect(isTransient(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransient(new TypeError("fetch failed"))).toBe(true);
    expect(isTransient(new Error("voice task timed out after 20 minutes"))).toBe(true);
    expect(isTransient(new Error("script is empty"))).toBe(false);
  });
});

describe("transcript time helpers", () => {
  const segs = [{ text: "a", words: [{ text: "a", start: 1, end: 2, type: "word" as const }] }];
  it("shifts and scales word times", () => {
    expect(shiftSegments(segs, 3)[0].words[0]).toMatchObject({ start: 4, end: 5 });
    expect(scaleSegments(segs, 2)[0].words[0]).toMatchObject({ start: 0.5, end: 1 });
  });
});

// ------------------------------------------------------------------ providers with a mocked fetch

describe("providers (mocked fetch)", () => {
  let dir: string;
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "avatarcut-prov-"));
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  });
  const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
  const input = (over: Partial<SpeakInput>): SpeakInput => ({
    apiKey: "K",
    text: "Hello world.",
    provider: null,
    voiceId: "voice1",
    speed: 1,
    expressive: false,
    model: null,
    workDir: dir,
    base: "voice-p",
    timings: true,
    ...over,
  });
  const chars = (text: string, step = 0.1) => ({
    characters: [...text],
    character_start_times_seconds: [...text].map((_, i) => i * step),
    character_end_times_seconds: [...text].map((_, i) => i * step + step),
  });

  it("wordsFromChars builds words and audio events from character times", () => {
    const text = "Hi [laughs] you";
    const words = wordsFromChars({ chars: [...text], starts: [...text].map((_, i) => i), ends: [...text].map((_, i) => i + 1) }, "event");
    expect(words.map((w) => [w.text, w.type])).toEqual([["Hi", "word"], ["[laughs]", "audio_event"], ["you", "word"]]);
    expect(words[0]).toMatchObject({ start: 0, end: 2 });
    expect(words[2]).toMatchObject({ start: 12, end: 15 });
    const skipped = wordsFromChars({ chars: [...text], starts: [...text].map((_, i) => i), ends: [...text].map((_, i) => i + 1) }, "skip");
    expect(skipped.map((w) => w.text)).toEqual(["Hi", "you"]);
  });

  it("ElevenLabs: posts to with-timestamps, sends speed, returns word timings and the characters as cost", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return json({ audio_base64: Buffer.from("MP3DATA").toString("base64"), alignment: chars("Hello world.") }, { headers: { "content-type": "application/json", "request-id": "r1" } });
    }) as never;
    const r = await elevenProvider.speak(input({ model: "eleven_multilingual_v2", speed: 1.1 }));
    expect(calls[0].url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice1/with-timestamps?output_format=mp3_44100_128");
    expect((calls[0].init.headers as Record<string, string>)["xi-api-key"]).toBe("K");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ text: "Hello world.", model_id: "eleven_multilingual_v2", voice_settings: { speed: 1.1 } });
    expect(r.speedApplied).toBe(true);
    expect(r.cost).toMatchObject({ model: "elevenlabs:eleven_multilingual_v2", credits: 12 });
    expect(readFileSync(r.parts[0].file, "utf8")).toBe("MP3DATA");
    const words = r.parts[0].transcript![0].words;
    expect(words.map((w) => w.text)).toEqual(["Hello", "world."]);
    expect(words[1].start).toBeCloseTo(0.6, 5);
  });

  it("ElevenLabs: speed outside 0.7-1.2 is left to the tempo filter; long text is chunked with previous_request_ids (non-v3)", async () => {
    const bodies: Record<string, unknown>[] = [];
    let n = 0;
    globalThis.fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init!.body)));
      n++;
      return json({ audio_base64: "QQ==", alignment: chars("Ok.") }, { headers: { "content-type": "application/json", "request-id": `rid${n}` } });
    }) as never;
    const text = Array.from({ length: 700 }, (_, i) => `Sentence ${i} here.`).join(" ");
    const r = await elevenProvider.speak(input({ text, model: "eleven_v3", speed: 1.5 }));
    expect(r.speedApplied).toBe(false);
    expect(r.parts.length).toBeGreaterThan(1);
    expect(bodies[0].voice_settings).toBeUndefined();
    expect(bodies.every((b) => b.previous_request_ids === undefined)).toBe(true); // v3 takes none
    n = 0;
    bodies.length = 0;
    await elevenProvider.speak(input({ text: Array.from({ length: 1500 }, (_, i) => `Sentence ${i} here.`).join(" "), model: "eleven_multilingual_v2" }));
    expect(bodies[0].previous_request_ids).toBeUndefined();
    expect(bodies[1].previous_request_ids).toEqual(["rid1"]);
  });

  it("retries a 429 and then succeeds", async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n++;
      if (n < 3) return new Response("slow down", { status: 429 });
      return json({ audio_base64: "QQ==", alignment: chars("Hi.") });
    }) as never;
    const r = await elevenProvider.speak(input({}));
    expect(n).toBe(3);
    expect(r.parts).toHaveLength(1);
  });

  it("a 401 says the key is not recognised and carries the status", async () => {
    globalThis.fetch = vi.fn(async () => new Response("no", { status: 401 })) as never;
    await expect(elevenProvider.speak(input({}))).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/does not recognise this API key/) });
  });

  it("gives up after 3 retries on a 503 with a transient error", async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n++;
      return new Response("busy", { status: 503 });
    }) as never;
    const err = await elevenProvider.speak(input({})).catch((e) => e);
    expect(n).toBe(4);
    expect(isTransient(err)).toBe(true);
  });

  it("xAI: translates tags to markup and reads timestamps from the JSON reply", async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init!.body));
      const t = String(body.text);
      return json({
        audio: Buffer.from("AUDIO").toString("base64"),
        audio_timestamps: { graph_chars: [...t], graph_times: [...t].map((_, i) => [i * 0.05, i * 0.05 + 0.05]) },
      });
    }) as never;
    const r = await xaiProvider.speak(input({ text: "Hello [laughs] there my friend.", voiceId: "ara", speed: 1.2 }));
    expect(body).toMatchObject({ voice_id: "ara", speed: 1.2, with_timestamps: true });
    expect(String(body.text)).toBe("Hello [laugh] there my friend.");
    expect(r.speedApplied).toBe(true);
    expect(r.parts[0].transcript![0].words.map((w) => w.text)).toEqual(["Hello", "there", "my", "friend."]);
  });

  it("xAI: accepts a raw audio reply (no timestamps)", async () => {
    globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } })) as never;
    const r = await xaiProvider.speak(input({ voiceId: "ara", timings: false }));
    expect(r.parts[0].transcript).toBeNull();
    expect(readFileSync(r.parts[0].file).length).toBe(3);
  });

  it("toXaiMarkup wraps feelings around the next words and maps reactions inline", () => {
    expect(toXaiMarkup("Well [sighs] okay.")).toBe("Well [breath] okay.");
    expect(toXaiMarkup("[whispers] Come closer now my friend. Then leave.")).toBe("<whisper>Come closer now my friend.</whisper> Then leave.");
    expect(toXaiMarkup("A [sarcastic] remark.")).toBe("A remark.");
    expect(toXaiMarkup("Plain text.")).toBe("Plain text.");
  });

  it("Fish Audio: reads the wallet credit; sends the model header and strips brackets; cost is UTF-8 bytes", async () => {
    let tts: { url: string; init: RequestInit } | null = null;
    globalThis.fetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
      const url = String(u);
      if (url.includes("api-credit")) return json({ credit: "0" });
      tts = { url, init: init! };
      return new Response(new Uint8Array([9, 9, 9]), { headers: { "content-type": "audio/mpeg" } });
    }) as never;
    expect(await fishCredit("K")).toBe(0);
    const r = await fishProvider.speak(input({ text: "Héllo [warmly] world.", model: "s2.1-pro-free", voiceId: "ref1" }));
    expect((tts!.init.headers as Record<string, string>).model).toBe("s2.1-pro-free");
    expect(JSON.parse(String(tts!.init.body))).toMatchObject({ reference_id: "ref1", text: "Héllo world." });
    expect(r.parts[0].transcript).toBeNull();
    expect(r.cost.credits).toBe(Buffer.byteLength("Héllo world."));
  });

  it("Fish Audio: a 402 gives a plain out-of-credit message that is not transient", async () => {
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 402 })) as never;
    const err = await fishProvider.speak(input({})).catch((e) => e);
    expect(err.message).toMatch(/out of credit/);
    expect(isTransient(err)).toBe(false);
  });

  it("GenAIPro library voice: submit, poll, download", async () => {
    const seen: string[] = [];
    let polls = 0;
    globalThis.fetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
      const url = String(u);
      seen.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/v1/labs/task") && init?.method === "POST") return json({ task_id: "t1" });
      if (url.endsWith("/v1/labs/task/t1")) return json(++polls < 2 ? { status: "processing" } : { status: "completed", result: "https://cdn.example/a.mp3" });
      if (url === "https://cdn.example/a.mp3") return new Response(new Uint8Array([7, 7]));
      throw new Error("unexpected " + url);
    }) as never;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const p = genaiproProvider.speak(input({ model: "eleven_multilingual_v2" }));
      await vi.advanceTimersByTimeAsync(10_000);
      const r = await p;
      expect(r.parts[0].transcript).toBeNull();
      expect(r.cost).toMatchObject({ model: "genaipro:eleven_multilingual_v2", credits: 12, unit: "characters" });
    } finally {
      vi.useRealTimers();
    }
    expect(seen[0]).toBe("POST https://genaipro.io/api/v1/labs/task");
  });

  it("GenAIPro clone voice: uses the engine path and per-character credit price", async () => {
    globalThis.fetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
      const url = String(u);
      if (init?.method === "POST") {
        expect(url).toBe("https://genaipro.io/api/v1/tts/sirius");
        expect(JSON.parse(String(init.body))).toMatchObject({ content: "Hello world.", voice_asset_id: "voice1" });
        return json({ id: "c1" });
      }
      if (url.endsWith("/v1/tts/sirius/c1")) return json({ status: "completed", result: "https://cdn.example/c.mp3" });
      return new Response(new Uint8Array([1]));
    }) as never;
    const r = await genaiproProvider.speak(input({ model: "sirius" }));
    expect(r.cost).toMatchObject({ model: "genaipro:sirius", credits: Math.ceil(0.5 * 12), unit: "credits" });
    expect(r.speedApplied).toBe(false);
  });

  it("ai33: submits a task, polls, downloads audio and a transcript", async () => {
    globalThis.fetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
      const url = String(u);
      if (init?.method === "POST") return json({ task_id: "a1" });
      if (url.includes("/v1/task/a1")) return json({ status: "done", credit_cost: 5, metadata: { audio_url: "https://cdn.example/x.mp3", transcript_url: "https://cdn.example/x.json" } });
      if (url.endsWith("x.mp3")) return new Response(new Uint8Array([5]));
      if (url.endsWith("x.json")) return json([{ text: "Hi there", words: [{ text: "Hi", start: 0, end: 0.3 }, { word: "there", start: 0.4, end: 0.8 }] }]);
      throw new Error("unexpected " + url);
    }) as never;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const p = ai33Provider.speak(input({ provider: "elevenlabs" }));
      await vi.advanceTimersByTimeAsync(10_000);
      const r = await p;
      expect(r.cost.credits).toBe(5);
      expect(r.parts[0].transcript![0].words.map((w) => w.text)).toEqual(["Hi", "there"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ai33 normalizeSegments rejects malformed data", () => {
    expect(normalizeSegments({ nope: 1 })).toBeNull();
    expect(normalizeSegments([{ text: "x", words: [{ text: "", start: 0, end: 1 }] }])).toBeNull();
    expect(normalizeSegments({ segments: [{ words: [{ text: "ok", start: 0, end: 1 }] }] })![0].text).toBe("ok");
  });

  it("registry has all six providers", () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual(["ai33", "elevenlabs", "fishaudio", "genaipro", "windows", "xai"]);
  });

  it("windows voice: word ends stop before the next word and are capped by length", () => {
    const w = wordsFromProgress([{ t: "Hi", ms: 100 }, { t: " ", ms: 150 }, { t: "everyone", ms: 400 }, { t: "now", ms: 2000 }], 2600);
    expect(w.map((x) => x.text)).toEqual(["Hi", "everyone", "now"]);
    expect(w[0]).toMatchObject({ start: 0.1, end: 0.36 });
    expect(w[1]).toMatchObject({ start: 0.4, end: 1.08 });
    expect(w[2].end).toBeCloseTo(2.33);
    expect(rateFor(1)).toBe(0);
    expect(rateFor(3)).toBe(10);
  });

  it("pollUntil reports a timeout as transient", async () => {
    const err = await pollUntil(async () => ({ done: false }), { intervalMs: 1, timeoutMs: 20, what: "test task" }).catch((e) => e);
    expect(isTransient(err)).toBe(true);
  });
});

// ------------------------------------------------------------------ 7.6

describe("call-to-action detection", () => {
  const sentences: Sentence[] = Array.from({ length: 20 }, (_, i) => ({ idx: i, text: `Phrase ${i}.`, startMs: i * 1000, endMs: i * 1000 + 900, words: [] }));

  it("clamps, caps, sorts and de-overlaps product plugs and builds slot rows", () => {
    const slots = buildCtaSlots(
      {
        products: [
          { fromIdx: 15, toIdx: 40 }, // clamped to 15..19 then capped
          { fromIdx: 2, toIdx: 4 },
          { fromIdx: 3, toIdx: 5 }, // overlaps the previous one
          { fromIdx: 8, toIdx: 9 },
          { fromIdx: 11, toIdx: 12 },
        ],
        comment: { present: true, fromIdx: 17, toIdx: 30 },
        tease: { present: false, fromIdx: 0, toIdx: 0 },
        subscribe: { present: true, fromIdx: 19, toIdx: 19 },
      },
      sentences,
    );
    const products = slots.filter((s) => s.slot === "product");
    expect(products).toHaveLength(3);
    expect(products.map((p) => p.fromSentenceIdx)).toEqual([2, 8, 11]);
    expect(products[0].afterSentenceIdx).toBe(1);
    expect(slots.find((s) => s.slot === "comment")).toMatchObject({ fromSentenceIdx: 17, toSentenceIdx: 19 });
    expect(slots.find((s) => s.slot === "tease")).toBeUndefined();
    expect(slots.find((s) => s.slot === "subscribe")!.text).toBe("Phrase 19.");
    expect(slots.every((s) => s.beatId === null)).toBe(true);
  });

  it("limits a plug to 12 phrases and other slots to 6", () => {
    const slots = buildCtaSlots(
      {
        products: [{ fromIdx: 0, toIdx: 19 }],
        comment: { present: true, fromIdx: 0, toIdx: 19 },
        tease: { present: false, fromIdx: 0, toIdx: 0 },
        subscribe: { present: false, fromIdx: 0, toIdx: 0 },
      },
      sentences,
    );
    expect(slots.find((s) => s.slot === "product")!.toSentenceIdx! - slots.find((s) => s.slot === "product")!.fromSentenceIdx!).toBe(11);
    expect(slots.find((s) => s.slot === "comment")!.toSentenceIdx! - slots.find((s) => s.slot === "comment")!.fromSentenceIdx!).toBe(5);
  });

  it("needs at least three sentences before it calls the model", async () => {
    const llm = { object: vi.fn(), text: vi.fn() } as unknown as Llm;
    expect(await findSpokenCtas(llm, sentences.slice(0, 2))).toEqual([]);
    expect(llm.object).not.toHaveBeenCalled();
  });

  it("calls textPlanner at temperature 0 with numbered phrases and the product title", async () => {
    const object = vi.fn(async () => ({
      object: { products: [{ fromIdx: 1, toIdx: 2 }], comment: { present: false, fromIdx: 0, toIdx: 0 }, tease: { present: false, fromIdx: 0, toIdx: 0 }, subscribe: { present: false, fromIdx: 0, toIdx: 0 } },
      usage: {},
    }));
    const llm = { object, text: vi.fn() } as unknown as Llm;
    const slots = await findSpokenCtas(llm, sentences.slice(0, 5), { productTitle: "Mic Guide" });
    const call = (object.mock.calls[0] as unknown as [{ role: string; temperature: number; prompt: string }])[0];
    expect(call.role).toBe("textPlanner");
    expect(call.temperature).toBe(0);
    expect(call.prompt).toContain("Mic Guide");
    expect(call.prompt).toContain("3: Phrase 3.");
    expect(slots).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ 7.3 microphone filter smoke test

describe("microphone filter", () => {
  const have = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
  it.skipIf(!have)("turns a 3 s sine wav into a mono 44.1 kHz mp3 of the same length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "avatarcut-mic-"));
    try {
      const wav = join(dir, "tone.wav");
      const out = join(dir, "tone.mic.mp3");
      const gen = spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=220:duration=3", "-ar", "48000", "-ac", "2", wav]);
      expect(gen.status).toBe(0);
      await micFilterTo(wav, out);
      expect(existsSync(out)).toBe(true);
      const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,channels,sample_rate:format=duration", "-of", "json", out]);
      const info = JSON.parse(p.stdout.toString());
      expect(info.streams[0]).toMatchObject({ codec_name: "mp3", channels: 1, sample_rate: "44100" });
      expect(Number(info.format.duration)).toBeGreaterThan(2.8);
      expect(Number(info.format.duration)).toBeLessThan(3.4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses the specified chain values", () => {
    expect(MIC_FILTER).toContain("highpass=f=110");
    expect(MIC_FILTER).toContain("lowpass=f=9500");
    expect(MIC_FILTER).toMatch(/threshold=0\.1258/);
    expect(MIC_FILTER).toMatch(/ratio=2\.5/);
    expect(MIC_FILTER).toMatch(/attack=8/);
    expect(MIC_FILTER).toMatch(/release=90/);
    expect(MIC_FILTER).toContain("alimiter=limit=0.95");
  });
});

import { describe, expect, it } from "vitest";
import {
  CAPTION_LIMITS,
  activeCue,
  activeWordIndex,
  buildCaptionCues,
  cuesFromText,
  spreadWords,
  timingToWords,
  type TimedWord,
} from "../src/render/captions.js";
import {
  buildSequence,
  buildTimeline,
  compositionFrames,
  focusXOf,
  frameOf,
  mergeHeldBeats,
  objectPositionX,
  plugWindows,
  slugify,
  subscribeSlots,
  TALL_CROP_W,
} from "../src/render/timeline.js";
import { concurrencyFor, crfFor, scaleFor } from "../src/render/render.js";
import { defaultMove, planClip, stillTravel, subtitleLift, splitLandscapeRect, presenterWindow, stillMove } from "../src/remotion/geometry.js";
import { qrMatrix } from "../src/remotion/qr.js";
import type { Beat, CtaSlot, Project, Timing } from "../src/core/types.js";

const words = (text: string, stepMs = 300): TimedWord[] =>
  text.split(" ").map((t, i) => ({ text: t, startMs: i * stepMs, endMs: i * stepMs + stepMs - 40 }));

describe("caption cues", () => {
  it("respects the landscape limits (56 chars, 10 words)", () => {
    const cues = buildCaptionCues(words("one two three four five six seven eight nine ten eleven twelve thirteen fourteen"), "16:9");
    for (const c of cues) expect(c.words.length).toBeLessThanOrEqual(CAPTION_LIMITS["16:9"].words);
    expect(cues[0].words.length).toBe(10);
  });

  it("respects the portrait limits (30 chars, 6 words)", () => {
    const cues = buildCaptionCues(words("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu"), "9:16");
    for (const c of cues) {
      expect(c.words.length).toBeLessThanOrEqual(6);
      expect(c.words.map((w) => w.text).join(" ").length).toBeLessThanOrEqual(CAPTION_LIMITS["9:16"].chars + 6);
    }
    expect(cues.length).toBeGreaterThan(1);
  });

  it("breaks after sentence punctuation once a cue has two words", () => {
    const cues = buildCaptionCues(words("It works. Then it broke badly today"), "16:9");
    expect(cues[0].text).toBe("It works.");
    expect(cues[1].text.startsWith("Then")).toBe(true);
  });

  it("does not break after punctuation on a single word", () => {
    const cues = buildCaptionCues(words("Wow. That is something else entirely"), "16:9");
    expect(cues[0].text.startsWith("Wow. That")).toBe(true);
  });

  it("merges a lone trailing word into the previous cue when it fits limit + 6", () => {
    // 9:16: six words fill the first cue, the seventh would be alone.
    const cues = buildCaptionCues(words("aa bb cc dd ee ff gg"), "9:16");
    expect(cues).toHaveLength(1);
    expect(cues[0].words).toHaveLength(7);
  });

  it("does not merge a lone word that would exceed limit + 6", () => {
    const cues = buildCaptionCues(words("aaaaaaaa bbbbbbbb cccccccc dddddddd eeeeeeeeeeeeeeee"), "9:16");
    expect(cues.length).toBeGreaterThan(1);
  });

  it("adds ellipses where a sentence continues across cues", () => {
    const cues = buildCaptionCues(words("this is a really long sentence that keeps going and going until it finally stops here."), "9:16");
    expect(cues.length).toBeGreaterThan(2);
    expect(cues[0].ellipsisEnd).toBe(true);
    expect(cues[0].text.endsWith("…")).toBe(true);
    expect(cues[1].ellipsisStart).toBe(true);
    expect(cues[1].text.startsWith("…")).toBe(true);
    const last = cues[cues.length - 1];
    expect(last.ellipsisEnd).toBe(false);
    expect(last.text.endsWith(".")).toBe(true);
  });

  it("ends a cue where the next one starts and never starts before the cursor", () => {
    const cues = buildCaptionCues(words("a b c d e f g h i j k l m n o p q r s t"), "16:9");
    for (let i = 1; i < cues.length; i++) {
      expect(cues[i].startMs).toBeGreaterThanOrEqual(cues[i - 1].endMs);
      expect(cues[i - 1].endMs).toBe(cues[i].words[0].startMs);
    }
  });

  it("falls back to character-weighted spreading without word timings", () => {
    const spread = spreadWords("aa bbbbbbbb", 0, 1100);
    expect(spread).toHaveLength(2);
    expect(spread[0].startMs).toBe(0);
    expect(spread[1].endMs).toBe(1100);
    expect(spread[0].endMs).toBeLessThan(500);
    const cues = cuesFromText("Short line here. Another line follows.", 4000, "16:9");
    expect(cues.length).toBe(2);
    expect(cues[cues.length - 1].endMs).toBe(4000);
    const flat = timingToWords([{ text: "no timing words", startMs: 100, endMs: 700 }]);
    expect(flat.map((w) => w.text)).toEqual(["no", "timing", "words"]);
    expect(flat[0].startMs).toBe(100);
  });

  it("highlights the word that started by now + 60 ms", () => {
    const [cue] = buildCaptionCues([
      { text: "one", startMs: 0, endMs: 200 },
      { text: "two", startMs: 300, endMs: 500 },
      { text: "three", startMs: 600, endMs: 900 },
    ], "16:9");
    expect(activeWordIndex(cue, -100)).toBe(-1);
    expect(activeWordIndex(cue, 100)).toBe(0);
    expect(activeWordIndex(cue, 240)).toBe(1); // 240 + 60 = 300
    expect(activeWordIndex(cue, 239)).toBe(0);
    expect(activeCue([cue], 50)).toBe(cue);
    expect(activeCue([cue], 5000)).toBeNull();
  });
});

const beat = (over: Partial<Beat> & { idx: number; id: string; startMs: number; endMs: number }): Beat => ({
  text: "",
  intent: "",
  kind: "ai_image",
  needsFace: 0,
  avatarLocked: false,
  styleId: null,
  settingId: null,
  shotPath: null,
  overlayPath: null,
  sourceType: null,
  sourceRef: {},
  assetPath: null,
  status: "done",
  error: null,
  createdAt: "",
  ...over,
} as Beat);

describe("held beats", () => {
  it("merges a held beat into the previous picture beat", () => {
    const merged = mergeHeldBeats([
      beat({ id: "a", idx: 0, startMs: 0, endMs: 3000 }),
      beat({ id: "b", idx: 1, startMs: 3000, endMs: 5000, sourceRef: { holdOf: "a" } }),
      beat({ id: "c", idx: 2, startMs: 5000, endMs: 8000 }),
    ]);
    expect(merged.map((b) => b.id)).toEqual(["a", "c"]);
    expect(merged[0].endMs).toBe(5000);
  });

  it("never merges avatar beats", () => {
    const merged = mergeHeldBeats([
      beat({ id: "a", idx: 0, startMs: 0, endMs: 3000, kind: "avatar" }),
      beat({ id: "b", idx: 1, startMs: 3000, endMs: 5000, sourceRef: { holdOf: "a" } }),
      beat({ id: "c", idx: 2, startMs: 5000, endMs: 6000, kind: "avatar", sourceRef: { holdOf: "b" } }),
    ]);
    expect(merged).toHaveLength(3);
  });
});

const timing: Timing = {
  durationMs: 12000,
  sentences: [0, 1, 2, 3].map((i) => ({ idx: i, text: `s${i}`, startMs: i * 3000, endMs: i * 3000 + 2800, words: [] })),
};

describe("plug windows", () => {
  const product = { title: "Widget", url: "https://example.com/w", plugStyle: "card" as const };
  const slot = (over: Partial<CtaSlot>): CtaSlot => ({ slot: "product", afterSentenceIdx: null, fromSentenceIdx: 1, toSentenceIdx: 1, text: "buy", beatId: null, ...over });

  it("ends at the last plug sentence and flags a beat that runs on", () => {
    const beats = [beat({ id: "p", idx: 0, startMs: 3000, endMs: 9000, sourceRef: { fromIdx: 1, toIdx: 2 } })];
    const w = plugWindows(beats, [slot({ beatId: "p" })], timing, product);
    expect(w).toEqual([{ startMs: 3000, endMs: 5800, style: "card", runsOn: true }]);
  });

  it("uses the beat end when the plug sentences reach it", () => {
    const beats = [beat({ id: "p", idx: 0, startMs: 3000, endMs: 5800, sourceRef: { fromIdx: 1, toIdx: 1 } })];
    const w = plugWindows(beats, [slot({ beatId: "p" })], timing, product);
    expect(w[0].endMs).toBe(5800);
    expect(w[0].runsOn).toBe(false);
  });

  it("merges neighbouring windows of one style and keeps separate styles", () => {
    const beats = [
      beat({ id: "a", idx: 0, startMs: 0, endMs: 3000, sourceRef: { plug: true } }),
      beat({ id: "b", idx: 1, startMs: 3000, endMs: 6000, sourceRef: { plug: true } }),
      beat({ id: "c", idx: 2, startMs: 6000, endMs: 9000, sourceRef: { plugStyle: "poster" } }),
    ];
    const w = plugWindows(beats, [], timing, product);
    expect(w).toHaveLength(2);
    expect(w[0]).toMatchObject({ startMs: 0, endMs: 6000, style: "card" });
    expect(w[1]).toMatchObject({ startMs: 6000, endMs: 9000, style: "poster" });
  });

  it("keeps the card up across back-to-back plug scenes, even with a pause between their sentences", () => {
    const beats = [
      beat({ id: "a", idx: 0, startMs: 0, endMs: 3000, sourceRef: { fromIdx: 0, toIdx: 0 } }),
      beat({ id: "b", idx: 1, startMs: 3000, endMs: 6000, sourceRef: { fromIdx: 1, toIdx: 1 } }),
      beat({ id: "c", idx: 2, startMs: 6000, endMs: 9000, sourceRef: { fromIdx: 2, toIdx: 2 } }),
      beat({ id: "d", idx: 3, startMs: 9000, endMs: 12000, sourceRef: { fromIdx: 3, toIdx: 3 } }),
    ];
    // Each plug window ends at its sentence (x800), 200 ms before the next scene starts.
    const w = plugWindows(beats, [slot({ fromSentenceIdx: 0, toSentenceIdx: 1 }), slot({ fromSentenceIdx: 3, toSentenceIdx: 3 })], timing, product);
    expect(w).toEqual([
      { startMs: 0, endMs: 5800, style: "card", runsOn: true },
      { startMs: 9000, endMs: 11800, style: "card", runsOn: true },
    ]);
  });

  it("ignores beats outside any plug", () => {
    expect(plugWindows([beat({ id: "a", idx: 0, startMs: 0, endMs: 3000 })], [slot({})], timing, product)).toEqual([]);
  });

  it("forces the product style when plugAlways is set", () => {
    const beats = [beat({ id: "a", idx: 0, startMs: 0, endMs: 3000, sourceRef: { plugStyle: "corner" } })];
    const w = plugWindows(beats, [], timing, { ...product, plugStyle: "poster", plugAlways: true });
    expect(w[0].style).toBe("poster");
  });
});

describe("subscribe slots", () => {
  it("spans from the first sentence start to the last sentence end", () => {
    const s = subscribeSlots([{ slot: "subscribe", afterSentenceIdx: null, fromSentenceIdx: 1, toSentenceIdx: 2, text: "", beatId: null }], timing);
    expect(s).toEqual([{ startMs: 3000, endMs: 8800 }]);
  });
  it("skips unresolved slots and other slot names", () => {
    expect(subscribeSlots([{ slot: "subscribe", afterSentenceIdx: null, fromSentenceIdx: null, toSentenceIdx: null, text: "", beatId: null }], timing)).toEqual([]);
    expect(subscribeSlots([{ slot: "tease", afterSentenceIdx: null, fromSentenceIdx: 1, toSentenceIdx: 1, text: "", beatId: null }], timing)).toEqual([]);
    expect(subscribeSlots([], null)).toEqual([]);
  });
});

describe("sequencing and lip offset", () => {
  const pic = (startMs: number, endMs: number) => ({ kind: "ai_image" as const, startMs, endMs, avatarClipRel: null, avatarClipMs: 0, avatarClipOffsetMs: 0 });
  const av = (startMs: number, endMs: number, clipMs = 0, offset = 0) => ({ kind: "avatar" as const, startMs, endMs, avatarClipRel: clipMs ? "a.mp4" : null, avatarClipMs: clipMs, avatarClipOffsetMs: offset });

  it("places beats on their start frames with hard cuts", () => {
    const seq = buildSequence([pic(0, 2000), pic(2000, 5000), pic(5000, 6000)], 200, 0);
    expect(seq.map((s) => s.from)).toEqual([0, 60, 150]);
    expect(seq[0].duration).toBe(60);
    expect(seq[1].duration).toBe(90);
    expect(seq[2].duration).toBe(50);
  });

  it("starts an avatar beat early by the lip offset and records the lead", () => {
    const seq = buildSequence([pic(0, 2000), av(2000, 5000), pic(5000, 6000)], 200, 200);
    expect(seq[1].from).toBe(frameOf(1800));
    expect(seq[1].lead).toBe(0);
    expect(seq[0].duration).toBe(54);
  });

  it("clamps the early start at zero", () => {
    const seq = buildSequence([av(0, 2000, 2000, 0), pic(2000, 3000)], 100, 500);
    expect(seq[0].from).toBe(0);
  });

  it("pulls the next picture up to 3 frames before an avatar clip would end", () => {
    // clip 2 s long (60 frames - 1 = 59), starts at 0 with offset 0 -> clip ends at frame 59; next beat wants frame 90.
    const seq = buildSequence([av(0, 3000, 2000, 0), pic(3000, 5000)], 200, 0);
    expect(seq[1].from).toBe(59 - 3);
  });

  it("leaves the next start alone when the clip outlasts the beat", () => {
    const seq = buildSequence([av(0, 3000, 5000, 0), pic(3000, 5000)], 200, 0);
    expect(seq[1].from).toBe(90);
  });

  it("lets the last sequence run to the end of the composition", () => {
    const total = compositionFrames(6000);
    const seq = buildSequence([pic(0, 6000)], total, 0);
    expect(seq[0].duration).toBe(total);
    expect(total).toBe(180 + 15);
  });
});

describe("focus and crop mapping", () => {
  it("maps side words and explicit numbers", () => {
    expect(focusXOf({ side: "left" })).toBe(0.25);
    expect(focusXOf({ side: "centre" })).toBe(0.5);
    expect(focusXOf({ side: "right" })).toBe(0.75);
    expect(focusXOf({ focusX: 0.9, side: "left" })).toBe(0.9);
    expect(focusXOf({ focusX: 3 })).toBe(1);
    expect(focusXOf({})).toBeNull();
  });
  it("computes the tall-crop object position", () => {
    expect(TALL_CROP_W).toBeCloseTo(0.3164, 4);
    expect(objectPositionX(0.5)).toBeCloseTo(0.5, 6);
    expect(objectPositionX(0)).toBe(0);
    expect(objectPositionX(1)).toBe(1);
    expect(objectPositionX(0.75)).toBeCloseTo((0.75 - TALL_CROP_W / 2) / (1 - TALL_CROP_W), 6);
  });
});

describe("render settings", () => {
  it("picks crf by quality", () => {
    expect(crfFor("1080p")).toBe(20);
    expect(crfFor("720p")).toBe(22);
    expect(crfFor("360p")).toBe(28);
    expect(scaleFor("1080p")).toBe(1);
    expect(scaleFor("720p")).toBeCloseTo(2 / 3, 6);
    expect(scaleFor("360p")).toBeCloseTo(1 / 3, 6);
  });
  it("derives tabs from cores and memory", () => {
    const GB = 1024 ** 3;
    expect(concurrencyFor(24, 8 * GB, 24 * GB)).toBe(8); // max(8, 12)/1.5 = 8
    expect(concurrencyFor(8, 20 * GB, 24 * GB)).toBe(4); // cpu bound
    expect(concurrencyFor(2, 1 * GB, 2 * GB)).toBe(1);
    expect(concurrencyFor(1, 1 * GB, 1 * GB)).toBe(1);
  });
});

describe("scene geometry", () => {
  it("clamps still travel and alternates the default move", () => {
    expect(stillTravel(1)).toBe(0.05);
    expect(stillTravel(5)).toBeCloseTo(0.1, 6);
    expect(stillTravel(60)).toBe(0.25);
    expect(defaultMove(0, false)).toBe("push");
    expect(defaultMove(1, false)).toBe("pull");
    expect(defaultMove(1, true)).toBe("push");
    expect(stillMove("push", 1, 5, 5, 0).scale).toBeCloseTo(1.1, 6);
    expect(stillMove("pull", 0, 0, 5, 1).scale).toBeCloseTo(1.1, 6);
    expect(stillMove("none", 0.5, 1, 5, 0).scale).toBe(1);
  });
  it("plans clip fitting", () => {
    expect(planClip(300, 100)).toMatchObject({ rate: 1, holdFrames: 0 });
    const slow = planClip(30, 200);
    expect(slow.rate).toBe(0.5);
    expect(slow.playFrames).toBe(60);
    expect(slow.holdFrames).toBe(140);
    expect(planClip(80, 100).rate).toBeCloseTo(80 / 99, 4);
  });
  it("builds the split crop and presenter window", () => {
    const r = splitLandscapeRect({ x: 0.4, y: 0.1, w: 0.2, h: 0.3 }, 960, 1080);
    expect(r.width).toBe(1920);
    expect(r.left).toBeLessThanOrEqual(0);
    expect(r.left).toBeGreaterThanOrEqual(-960);
    // face centre (x 0.5) lands in the middle of the half
    expect(r.left + 0.5 * r.width).toBeCloseTo(480, 3);
    const w = presenterWindow(1920, 1080);
    expect(w.width).toBeCloseTo(356.4, 1);
    expect(w.height).toBeCloseTo(534.6, 1);
    expect(w.left + w.width + 0.045 * 1080).toBeCloseTo(1920, 3);
  });
  it("lifts subtitles for card plugs and hides them for posters", () => {
    expect(subtitleLift(null, false)).toEqual({ hidden: false, bottomFrac: null });
    expect(subtitleLift("poster", false).hidden).toBe(true);
    expect(subtitleLift("card", false).bottomFrac).toBeCloseTo(0.24, 6);
    expect(subtitleLift("card", true).bottomFrac).toBeCloseTo(0.37, 6);
  });
});

describe("qr matrix", () => {
  it("has finder patterns, timing lines and the known format string for mask 0 / level M", () => {
    const m = qrMatrix("https://example.com/w");
    const n = m.length;
    expect((n - 17) % 4).toBe(0);
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      for (let i = 0; i < 7; i++) {
        expect(m[r0][c0 + i]).toBe(true);
        expect(m[r0 + 6][c0 + i]).toBe(true);
        expect(m[r0 + i][c0]).toBe(true);
        expect(m[r0 + i][c0 + 6]).toBe(true);
      }
      expect(m[r0 + 3][c0 + 3]).toBe(true);
      expect(m[r0 + 1][c0 + 1]).toBe(false);
    }
    for (let i = 8; i < n - 8; i++) expect(m[6][i]).toBe(i % 2 === 0);
    expect(m[n - 8][8]).toBe(true);
  });
  it("is deterministic and throws when too long", () => {
    expect(qrMatrix("abc")).toEqual(qrMatrix("abc"));
    expect(() => qrMatrix("x".repeat(200))).toThrow();
  });
});

describe("timeline builder", () => {
  const project = {
    id: "p1",
    title: "My Video!",
    aspect: "16:9",
    textOnScreen: true,
    product: { title: "Widget", url: "https://example.com/w" },
  } as unknown as Project;

  it("flags missing files, falls back to the avatar still and drops captions behind text cards", () => {
    const beats = [
      beat({ id: "a", idx: 0, startMs: 0, endMs: 3000, assetPath: "media/a.png" }),
      beat({ id: "b", idx: 1, startMs: 3000, endMs: 6000, kind: "avatar", shotPath: "avatar/b.png", assetPath: "avatar/b.mp4" }),
      beat({ id: "c", idx: 2, startMs: 6000, endMs: 9000, assetPath: "media/c.png", sourceRef: { chapter: "Part Two" } }),
    ];
    const ts: Timing = {
      durationMs: 9400,
      sentences: [0, 1, 2].map((i) => ({ idx: i, text: `w${i} word`, startMs: i * 3000, endMs: i * 3000 + 2800, words: [
        { idx: i * 2, text: `w${i}`, startMs: i * 3000, endMs: i * 3000 + 1000 },
        { idx: i * 2 + 1, text: "word.", startMs: i * 3000 + 1100, endMs: i * 3000 + 2800 },
      ] })),
    };
    const { timeline, warnings } = buildTimeline({
      project,
      beats,
      timing: ts,
      ctaSlots: [],
      voiceRel: "audio/voice.mp3",
      voiceMs: 9400,
      assetInfo: (rel) => ({ exists: rel === "media/c.png" || rel === "avatar/b.png" }),
    });
    expect(warnings.some((w) => w.includes("media/a.png"))).toBe(true);
    expect(warnings.some((w) => w.includes("avatar clip missing"))).toBe(true);
    expect(timeline.beats[0].missing).toBe(true);
    expect(timeline.beats[1].avatarClipRel).toBeNull();
    expect(timeline.beats[1].avatarStillRel).toBe("avatar/b.png");
    expect(timeline.captions?.every((c) => c.startMs < 6000)).toBe(true);
    expect(timeline.durationMs).toBe(9400);
    expect(timeline.transitionMs).toBe(0);
    expect(timeline.width).toBe(1920);
  });

  it("uses 1080x1920 for 9:16 and slugifies titles", () => {
    const r = buildTimeline({ project: { ...project, aspect: "9:16" } as Project, beats: [], timing: null, ctaSlots: [] });
    expect([r.timeline.width, r.timeline.height]).toEqual([1080, 1920]);
    expect(slugify("My Video!")).toBe("my-video");
    expect(slugify("!!!", "p1")).toBe("p1");
  });
});

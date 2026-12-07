import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsSchema } from "../src/core/settings.js";
import { motionClipSeconds } from "../src/core/openrouter.js";
import { ProjectStore, saveCharacter } from "../src/core/store.js";
import type { StepContext } from "../src/core/context.js";
import type { Beat, CtaSlot, FootageMoment, Sentence } from "../src/core/types.js";
import type { Llm } from "../src/llm/types.js";
import { UserAbortError } from "../src/llm/types.js";
import { allocateAvatar, headOf, pickMoving, retentionGapFor } from "../src/plan/allocate.js";
import { maxBeats, naturalBeats, paceHints, planPace, typicalSceneSeconds, type PacePrices } from "../src/plan/pace.js";
import {
  CHUNK_SIZE,
  dedupeIntents,
  fallbackScenes,
  flagIntents,
  NEUTRAL_KNOBS,
  normalize,
  ownEyes,
  planBeats,
  stagesSpeaker,
  type PlanContext,
} from "../src/plan/planner.js";
import {
  applySearchOff,
  assignRooms,
  ctaRangesFor,
  enforceBeatCount,
  fastHook,
  fragmentPhrase,
  isLocked,
  lockedRangesFor,
  mergeAdjacentAvatar,
  onlyFirstGesture,
  openingRange,
  plugRangesFor,
  productGuard,
  splitAtRanges,
  uniqueFootageKeys,
} from "../src/plan/post.js";
import { onLlmPlan, prices } from "../src/plan/prices.js";
import { applyReview, describeScenes, MAX_CHANGES, seam, type ReviewChange } from "../src/plan/review.js";
import { phraseMap, withRange, type PhraseLite, type Scene } from "../src/plan/scene.js";
import { storyboardText } from "../src/plan/storyboard.js";
import { linkSlots, readOwnMedia, runBeats, toBeats } from "../src/steps/beats.js";
import { runReview } from "../src/steps/review.js";

/* ---------- shared helpers ---------- */

let home: string;
const oldHome = process.env.AVATARCUT_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "avatarcut-plan-test-"));
  process.env.AVATARCUT_HOME = home;
});
afterAll(() => {
  if (oldHome === undefined) delete process.env.AVATARCUT_HOME;
  else process.env.AVATARCUT_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

// SettingsSchema fills nested sections only one level down, so parse twice to get the inner defaults.
const defaults = () => SettingsSchema.parse(SettingsSchema.parse({}));

function phrasesOf(n: number, ms = 4000): PhraseLite[] {
  return Array.from({ length: n }, (_, i) => {
    const words = ["alpha", "beta", "gamma", "delta", "omega"].map((w, k) => ({
      text: `${w}${i}`,
      startMs: i * ms + Math.round((k * ms) / 5),
      endMs: i * ms + Math.round(((k + 1) * ms) / 5),
    }));
    return { idx: i, text: words.map((w) => w.text).join(" "), startMs: i * ms, endMs: (i + 1) * ms, words };
  });
}

/** `per` phrases to a scene; `patch` can alter scene k. */
function scenesOf(phrases: PhraseLite[], per: number, patch: (k: number) => Partial<Scene> = () => ({})): Scene[] {
  const pm = phraseMap(phrases);
  const out: Scene[] = [];
  for (let k = 0; k * per < phrases.length; k++) {
    const base: Scene = { fromIdx: 0, toIdx: 0, startMs: 0, endMs: 0, text: "", intent: `picture ${k}`, pictureKind: "ai_image", kind: "ai_image", needsFace: 0, avatarLocked: false };
    out.push({ ...withRange(base, k * per, Math.min(phrases.length, (k + 1) * per) - 1, pm), ...patch(k) });
  }
  return out;
}

function fakeLlm(handler: (call: any) => unknown): Llm & { calls: any[] } {
  const calls: any[] = [];
  const usage = { model: "m", tokensIn: 10, tokensOut: 10, usd: 0, estimated: false };
  return {
    calls,
    async object(call: any) {
      calls.push(call);
      const out = await handler(call);
      return { object: call.schema.parse(out), usage };
    },
    async text(call: any) {
      calls.push(call);
      return { text: String(await handler(call)), usage };
    },
  } as any;
}

/* ---------- planPace ---------- */

describe("planPace", () => {
  // Prices off an LLM plan: picture 0.011 (image 0.01 + 0.001 for the planning call), fixed costs 0.1 + footage search 0.27.
  // Motion clip for a typical 8.57 s scene is 9 s of the default model: 9 x 0.05 = 0.45. The hook clip is 4 s: 0.20.
  const P: PacePrices = { pictureUsd: 0.011, avatarSecUsd: 0.05, overheadUsd: 0.1 + 0.27, motionClipUsd: 0.45, hookClipUsd: 0.2 };
  const TEN_MIN = 600_000;

  it("derives the pace inputs from the default prices", () => {
    const s = defaults();
    expect(onLlmPlan(s)).toBe(true);
    const p = prices(s, { llmPlan: false, heygen: null });
    expect(p.pictureUsd).toBeCloseTo(0.011, 6);
    expect(p.overheadUsd).toBeCloseTo(0.1, 6);
    expect(p.footageUsd).toBeCloseTo(0.27, 6);
    expect(p.avatarPayUsdPerSec).toBeCloseTo(0.05, 6);
    expect(p.motionUsdPerSec).toBeCloseTo(0.05, 6);
    expect(typicalSceneSeconds(TEN_MIN)).toBeCloseTo(600 / 70, 6);
    expect(motionClipSeconds(s.models.motion, typicalSceneSeconds(TEN_MIN)) * p.motionUsdPerSec).toBeCloseTo(0.45, 6);
    expect(motionClipSeconds(s.models.motion, 4) * p.motionUsdPerSec).toBeCloseTo(0.2, 6);
    const llm = prices(s, { llmPlan: true, heygen: null });
    expect(llm.pictureUsd).toBeCloseTo(0.01, 6);
    expect(llm.overheadUsd).toBeCloseTo(0.05, 6);
  });

  it("natural and maximum scene counts (4.1)", () => {
    // one scene per 4 s for the first 2 minutes (30), one per 12 s after (480 / 12 = 40)
    expect(naturalBeats(TEN_MIN)).toBe(70);
    expect(naturalBeats(10_000)).toBe(6); // MIN_BEATS floor
    expect(maxBeats(TEN_MIN, 110)).toBe(110);
    expect(maxBeats(TEN_MIN, 30)).toBe(70); // never below the natural count
  });

  it("10 minutes at $1/min ($10), 110 phrases, 3 s locked: 110 scenes, 6 moving, about 112 s of face", () => {
    // room = 10 - 0.37 fixed - 0.15 locked face - 0.20 hook clip = 9.28; the face takes 60% of it, pictures and clips the rest.
    // visuals = 9.28 - 0.6 x 9.28 = 3.712; affordable = floor(3.712 / 0.011) = 337, base = min(337, 70) = 70.
    // spare = 3.712 - 70 x 0.011 = 2.942; extra pictures = floor(0.3 x 2.942 / 0.011) = 80, capped at 110 - 70 = 40, so 110 scenes.
    // clips: floor((2.942 - 40 x 0.011) / 0.45) = 5 spread, plus the hook clip = 6.
    const p = planPace(TEN_MIN, 10, 3, 110, null, P);
    expect(p.naturalBeats).toBe(70);
    expect(p.maxBeats).toBe(110);
    expect(p.affordableBeats).toBe(337);
    expect(p.targetBeats).toBe(110);
    expect(p.spreadTarget).toBe(5);
    expect(p.animatedTarget).toBe(6);
    expect(p.hookMotion).toBe(true);
    expect(p.faceSeconds).toBeCloseTo(112.4, 1);
    expect(p.projected.totalUsd).toBeCloseTo(9.8, 1);
    expect(p.projected.totalUsd).toBeLessThanOrEqual(10);
    expect(p.budgetLimited).toBe(false);
    expect(p.notes.join(" ")).toContain("the hook gets a moving picture");
  });

  it("a smaller budget ($6) buys fewer pictures, clips and face time", () => {
    const p = planPace(TEN_MIN, 6, 3, 110, null, P);
    expect(p.affordableBeats).toBe(191);
    expect(p.targetBeats).toBe(106);
    expect(p.spreadTarget).toBe(2);
    expect(p.animatedTarget).toBe(3);
    expect(p.faceSeconds).toBeCloseTo(63.4, 1);
    expect(p.projected.totalUsd).toBeLessThanOrEqual(6);
  });

  it("tiny budget: MIN_BEATS floor, no hook clip, budget-limited, slowest-pace warning", () => {
    const p = planPace(TEN_MIN, 0.5, 3, 110, null, P);
    expect(p.affordableBeats).toBe(6);
    expect(p.targetBeats).toBe(6);
    expect(p.hookMotion).toBe(false);
    expect(p.animatedTarget).toBe(0);
    expect(p.faceSeconds).toBe(0);
    expect(p.budgetLimited).toBe(true);
    expect(p.notes.join(" ")).toContain("exceed the budget");
  });

  it("budget just above the floor ($1.20) is limited to 17 scenes with a hook clip only", () => {
    const p = planPace(TEN_MIN, 1.2, 3, 110, null, P);
    expect(p.targetBeats).toBe(17);
    expect(p.hookMotion).toBe(true);
    expect(p.spreadTarget).toBe(0);
    expect(p.animatedTarget).toBe(1);
    expect(p.budgetLimited).toBe(true);
  });

  it("a maxAvatarSeconds cap limits face time (30 s cap, 3 s locked: 27 s) and frees money for clips", () => {
    const free = planPace(TEN_MIN, 10, 3, 110, null, P);
    const capped = planPace(TEN_MIN, 10, 3, 110, 30, P);
    expect(capped.maxAvatarSeconds).toBe(30);
    expect(capped.faceSeconds).toBeCloseTo(27, 3);
    expect(capped.lockedAvatarSeconds + capped.faceSeconds).toBeLessThanOrEqual(30 + 1e-9);
    // the budget carries 15 clips, but only the ~11 pictures in the first 45 s may move
    expect(capped.animatedTarget).toBe(11);
    expect(capped.animatedTarget).toBeGreaterThan(free.animatedTarget);
    expect(capped.motionFreedUsd).toBeGreaterThan(0);
    expect(capped.notes.join(" ")).toContain("left unspent");
  });

  it("clip money past the 45 s motion window is left unspent, not turned into speaker time", () => {
    const big = planPace(TEN_MIN, 50, 3, 110, null, P);
    expect(big.animatedTarget).toBeLessThanOrEqual(11);
    expect(big.motionFreedUsd).toBeGreaterThan(0);
    const noMotion = planPace(TEN_MIN, 50, 3, 110, null, { ...P, motionClipUsd: 0, hookClipUsd: 0 });
    expect(big.faceSeconds).toBeLessThan(noMotion.faceSeconds);
    expect(big.projected.totalUsd + big.motionFreedUsd).toBeLessThanOrEqual(50 + 1e-6);
  });

  it("pace hints ask for moving pictures only in the first stretch", () => {
    const p = planPace(TEN_MIN, 10, 3, 110, null, P);
    const all = Array.from({ length: 120 }, (_, i) => ({ startMs: i * 5000 }));
    const first = paceHints(p, all, all.slice(0, 30), { motionMaxSeconds: 12, isFirstChunk: true });
    const later = paceHints(p, all, all.slice(30, 60), { motionMaxSeconds: 12, isFirstChunk: false });
    expect(first).toContain("all in the first 45 s");
    expect(later).toContain("Moving pictures: none in this stretch");
  });

  it("with no motion price nothing moves and the face takes the money", () => {
    const p = planPace(TEN_MIN, 10, 3, 110, null, { ...P, motionClipUsd: 0, hookClipUsd: 0 });
    expect(p.hookMotion).toBe(false);
    expect(p.animatedTarget).toBe(0);
    expect(p.faceSeconds).toBeCloseTo(165.4, 1);
  });

  it("a 20 s script has the 6-scene floor for natural and maximum counts", () => {
    const p = planPace(20_000, 1, 3, 6, null, P);
    expect(p.naturalBeats).toBe(6);
    expect(p.maxBeats).toBe(6);
    expect(p.targetBeats).toBe(6);
  });

  it("subscription seconds make face time cheaper, so more of it fits", () => {
    const pay = planPace(TEN_MIN, 6, 3, 110, null, P);
    const sub = planPace(TEN_MIN, 6, 3, 110, null, { ...P, avatarPlan: { usdPerSec: 0.01, secondsLeft: 100 } });
    expect(sub.faceSeconds).toBeGreaterThan(pay.faceSeconds);
  });
});

/* ---------- allocateAvatar ---------- */

describe("allocateAvatar", () => {
  const ph = phrasesOf(120, 5000); // 10 minutes
  const base = (patch?: (k: number) => Partial<Scene>) => scenesOf(ph, 2, patch); // 60 scenes of 10 s
  const input = (beats: Scene[], extra: Record<string, unknown> = {}) => ({
    beats,
    lockedRanges: [],
    phrases: ph,
    pricePerSecUsd: 0.05,
    budgetUsd: 5,
    share: 0.04,
    motionReserveUsd: 0,
    hookMotion: false,
    motionUsdPerSec: 0.05,
    ...extra,
  });

  it("locks the opening scene on camera, even with no money", () => {
    const r = allocateAvatar(input(base(), { budgetUsd: 0 }));
    expect(r.beats[0].kind).toBe("avatar");
    expect(r.beats[0].avatarLocked).toBe(true);
    expect(r.lockedSeconds).toBeCloseTo(10, 6);
    expect(r.avatarSeconds).toBeCloseTo(10, 6);
    expect(r.beats.filter((b) => b.kind === "avatar")).toHaveLength(1);
    expect(r.highlightCount).toBe(0);
  });

  it("gives priority scenes (locked ranges) the face when they want it", () => {
    const beats = base((k) => ({ needsFace: k === 30 ? 0.9 : 0.1 }));
    const r = allocateAvatar(input(beats, { lockedRanges: [{ fromIdx: 60, toIdx: 61 }] }));
    expect(r.beats[30].kind).toBe("avatar");
  });

  it("puts one hook clip on a movable picture that starts in the first 20 s", () => {
    // 5 s scenes: scene index 0 is the locked opening, 1 to 3 start inside the 20 s window; index 1 wants the face
    const beats = scenesOf(ph, 1, (k) => ({ motion: true, needsFace: k === 1 ? 0.95 : 0 }));
    const r = allocateAvatar(input(beats, { hookMotion: true, motionReserveUsd: 0, budgetUsd: 2 }));
    expect(r.hookAnimated).toBe(true);
    const moving = r.beats.filter((b) => b.animate);
    expect(moving.length).toBeGreaterThanOrEqual(1);
    const hook = moving.find((b) => b.startMs < 20_000)!;
    expect(hook).toBeDefined();
    expect(hook.kind).toBe("ai_image");
    // the picture that wants the face is passed over while another one is free
    expect(hook.fromIdx).not.toBe(1);
  });

  it("reports no hook motion when nothing in the first 20 s can move", () => {
    const beats = base((k) => ({ motion: k > 5 }));
    const r = allocateAvatar(input(beats, { hookMotion: true }));
    expect(r.hookAnimated).toBe(false);
    expect(r.notes.join(" ")).toContain("no picture moves in the first 20 s");
  });

  it("only animates pictures that start in the first 45 s", () => {
    // 10 s scenes: index 0 is the locked opening, 1 to 4 start before 45 s. A clip is 10 s x 0.05 = 0.50.
    const beats = base(() => ({ motion: true }));
    const r = allocateAvatar(input(beats, { budgetUsd: 5, motionReserveUsd: 4 }));
    const moving = r.beats.filter((b) => b.animate);
    expect(moving).toHaveLength(4);
    expect(r.animatedCount).toBe(4);
    for (const b of moving) expect(b.startMs).toBeLessThan(45_000);
    expect(r.projectedMotionUsd).toBeCloseTo(2, 6);
  });

  it("the budget still limits clips inside the 45 s window", () => {
    const beats = base(() => ({ motion: true }));
    const r = allocateAvatar(input(beats, { budgetUsd: 1.5, motionReserveUsd: 1 }));
    expect(r.animatedCount).toBe(2);
    for (const b of r.beats.filter((x) => x.animate)) expect(b.startMs).toBeLessThan(45_000);
  });

  it("pickMoving counts the opening triple", () => {
    const beats = base();
    const picks = pickMoving(beats, 6);
    expect(picks).toHaveLength(6);
    const open = picks.filter((b) => b.startMs < 120_000).length;
    expect(open).toBeGreaterThanOrEqual(3); // 12 of 60 scenes but triple weight
    expect(pickMoving(beats, 0)).toEqual([]);
    expect(pickMoving(beats, 99)).toHaveLength(60);
  });

  it("respects the maxAvatarSeconds cap", () => {
    const beats = base((k) => ({ needsFace: k % 2 ? 0.9 : 0.2 }));
    const tight = allocateAvatar(input(beats, { maxAvatarSeconds: 30 }));
    expect(tight.avatarSeconds).toBeLessThanOrEqual(30 + 1e-9);
    expect(tight.capBound).toBe(true);
    // a cap equal to the opening leaves only the opening
    const only = allocateAvatar(input(beats, { maxAvatarSeconds: 10 }));
    expect(only.avatarSeconds).toBeCloseTo(10, 6);
    expect(only.beats.filter((b) => b.kind === "avatar")).toHaveLength(1);
    // uncapped takes more
    const free = allocateAvatar(input(beats));
    expect(free.avatarSeconds).toBeGreaterThan(30);
  });

  it("adds short retention returns when no scene asks for the face", () => {
    const beats = base(() => ({ needsFace: 0.5 }));
    const r = allocateAvatar(input(beats));
    expect(r.retentionCount).toBeGreaterThan(0);
    expect(r.highlightCount).toBe(0);
    const later = r.beats.filter((b, i) => i > 0 && b.kind === "avatar");
    expect(later.length).toBe(r.retentionCount);
    for (const b of later) expect((b.endMs - b.startMs) / 1000).toBeLessThanOrEqual(5 + 1e-9);
    // every window of the video is touched: no gap over the opening window length (45 s) without a speaker in the first 2 minutes
    const avatarStarts = r.beats.filter((b) => b.kind === "avatar").map((b) => b.startMs);
    for (let t = 0; t < 120_000; t += 45_000) expect(avatarStarts.some((s) => s >= t && s < t + 45_000)).toBe(true);
  });

  it("highlights are capped near the share of the runtime and stay within the budget", () => {
    const beats = base((k) => ({ needsFace: 0.95 }));
    const r = allocateAvatar(input(beats, { budgetUsd: 200 }));
    expect(r.highlightCapSeconds).toBeCloseTo(24, 6);
    // with money to spare, leftover face time (step 8) is only limited by budget and cap
    expect(r.projectedAvatarUsd).toBeLessThanOrEqual(200);
    const poor = allocateAvatar(input(beats, { budgetUsd: 1 }));
    expect(poor.projectedAvatarUsd).toBeLessThanOrEqual(0.5 + 1 + 1e-9); // opening is charged regardless
  });

  it("retention gap shrinks as the face share grows", () => {
    expect(retentionGapFor(0.04)).toBe(120);
    expect(retentionGapFor(0.06)).toBe(120);
    expect(retentionGapFor(0.12)).toBe(60);
    expect(retentionGapFor(0.9)).toBe(30);
  });

  it("headOf keeps whole phrases and leaves a tail", () => {
    const s = base()[3]; // phrases 6..7, 15-25 s... actually 30-40 s
    const pm = phraseMap(ph);
    const cut = headOf(s, pm, 5000)!;
    expect(cut.head.toIdx).toBe(s.fromIdx);
    expect(cut.tail.fromIdx).toBe(s.fromIdx + 1);
    expect(headOf(s, pm, 1000)).toBeNull();
    const single = scenesOf(ph, 1)[0];
    expect(headOf(single, pm, 9000)).toBeNull();
  });
});

/* ---------- applyReview ---------- */

describe("applyReview", () => {
  const ph = phrasesOf(24); // 4 s each
  // six scenes of 4 phrases (16 s each); scene 1 is the locked speaker
  const base = () => scenesOf(ph, 4, (k) => (k === 0 ? { kind: "avatar", avatarLocked: true, needsFace: 1 } : {}));
  type C = Pick<ReviewChange, "scene" | "do"> & Partial<ReviewChange>;
  const run = (changes: C[], opts: Partial<Parameters<typeof applyReview>[3]> = {}, scenes = base()) =>
    applyReview(scenes, { changes: changes.map((c) => ({ why: "because", ...c })) as ReviewChange[] }, ph, { footageSearch: true, textOnScreen: true, ...opts });

  it("split cuts at the phrase seam nearest the wanted second, not at the wanted second", () => {
    const r = run([{ scene: 2, do: "split", seconds: 7 }]);
    expect(r.results[0].applied).toBe(true);
    expect(r.scenes).toHaveLength(7);
    // scene 2 spans 16-32 s (phrases 4..7); 16 + 7 = 23 s -> nearest phrase end is 24 s (phrase 5)
    expect(r.scenes[1]).toMatchObject({ fromIdx: 4, toIdx: 5, startMs: 16_000, endMs: 24_000 });
    expect(r.scenes[2]).toMatchObject({ fromIdx: 6, toIdx: 7, startMs: 24_000, endMs: 32_000 });
    expect(r.scenes[1].review?.do).toBe("split");
    expect(r.scenes[2].review).toBeUndefined();
  });

  it("split without seconds cuts in the middle", () => {
    const r = run([{ scene: 3, do: "split" }]);
    expect(r.scenes[2].toIdx).toBe(9); // 32 s start, middle 40 s = end of phrase 9
    expect(r.scenes[3].fromIdx).toBe(10);
  });

  it("split refuses single-phrase scenes, made scenes, priority scenes and a full picture budget", () => {
    const single = scenesOf(ph, 1);
    expect(run([{ scene: 2, do: "split" }], {}, single).results[0].skipped).toMatch(/single phrase/);
    expect(run([{ scene: 2, do: "split" }], { made: (s) => s.fromIdx === 4 }).results[0].skipped).toMatch(/already made/);
    expect(run([{ scene: 2, do: "split" }], { priority: (s) => s.fromIdx === 4 }).results[0].skipped).toMatch(/locked/);
    expect(run([{ scene: 1, do: "split" }]).results[0].skipped).toMatch(/locked/);
    // 5 pictures in the cut: a split needs room for a sixth
    expect(run([{ scene: 2, do: "split" }], { maxPictures: 5 }).results[0].skipped).toMatch(/picture budget/);
    expect(run([{ scene: 2, do: "split" }], { maxPictures: 6 }).results[0].applied).toBe(true);
  });

  it("split of an on-camera scene does not need picture room", () => {
    const scenes = scenesOf(ph, 4, (k) => (k === 1 ? { kind: "avatar", needsFace: 1 } : {}));
    const r = run([{ scene: 2, do: "split" }], { maxPictures: 5 }, scenes);
    expect(r.results[0].applied).toBe(true);
  });

  it("later changes keep addressing scenes by their original numbers after a split", () => {
    const r = run([
      { scene: 2, do: "split" },
      { scene: 3, do: "reintent", intent: "a hand kneading dough on a wooden table" },
    ]);
    expect(r.results.map((x) => x.applied)).toEqual([true, true]);
    const hit = r.scenes.find((s) => s.intent === "a hand kneading dough on a wooden table")!;
    expect(hit.fromIdx).toBe(8); // original scene 3 (phrases 8..11)
  });

  it("merge-with-next joins two scenes, keeps the first one's picture and absorbs the words", () => {
    const r = run([{ scene: 2, do: "merge-with-next" }]);
    expect(r.scenes).toHaveLength(5);
    expect(r.scenes[1]).toMatchObject({ fromIdx: 4, toIdx: 11, startMs: 16_000, endMs: 48_000, intent: "picture 1" });
    expect(r.scenes[1].text).toContain("alpha4");
    expect(r.scenes[1].text).toContain("omega11");
  });

  it("merge refuses made, priority and on-camera-absorbing merges and has no next scene at the end", () => {
    expect(run([{ scene: 2, do: "merge-with-next" }], { made: (s) => s.fromIdx === 8 }).results[0].skipped).toMatch(/already made/);
    expect(run([{ scene: 2, do: "merge-with-next" }], { priority: (s) => s.fromIdx === 8 }).results[0].skipped).toMatch(/locked/);
    expect(run([{ scene: 1, do: "merge-with-next" }]).results[0].applied).toBe(false); // the opening is locked
    expect(run([{ scene: 6, do: "merge-with-next" }]).results[0].skipped).toMatch(/no neighbouring/);
    const scenes = scenesOf(ph, 4, (k) => (k === 0 ? { kind: "avatar", avatarLocked: true } : k === 3 ? { kind: "avatar" } : {}));
    expect(run([{ scene: 3, do: "merge-with-next" }], {}, scenes).results[0].skipped).toMatch(/picture cannot merge into an on-camera/);
  });

  it("merge respects the maxAvatarSeconds cap when it would add speaker time", () => {
    const scenes = scenesOf(ph, 4, (k) => (k === 0 || k === 2 ? { kind: "avatar", avatarLocked: k === 0 } : {}));
    // speaker time is 32 s (scenes 1 and 3); merging scene 3 with the picture after it makes 48 s
    expect(run([{ scene: 3, do: "merge-with-next" }], { maxAvatarSeconds: 40 }, scenes).results[0].skipped).toMatch(/cap/);
    expect(run([{ scene: 3, do: "merge-with-next" }], { maxAvatarSeconds: 100 }, scenes).results[0].applied).toBe(true);
    expect(run([{ scene: 3, do: "merge-with-next" }], {}, scenes).results[0].applied).toBe(true);
  });

  it("shorten moves the boundary back to a phrase seam and gives the time to the next scene", () => {
    const r = run([{ scene: 2, do: "shorten" }]);
    expect(r.results[0].applied).toBe(true);
    // default target is half of 16 s: 16 + 8 = 24 s = end of phrase 5
    expect(r.scenes[1]).toMatchObject({ fromIdx: 4, toIdx: 5, endMs: 24_000 });
    expect(r.scenes[2]).toMatchObject({ fromIdx: 6, toIdx: 11, startMs: 24_000, endMs: 48_000 });
    expect(r.scenes).toHaveLength(6);
  });

  it("extend moves the boundary forward and takes time from the next scene", () => {
    const r = run([{ scene: 2, do: "extend", seconds: 12 }]);
    expect(r.scenes[1]).toMatchObject({ fromIdx: 4, toIdx: 6, endMs: 28_000 });
    expect(r.scenes[2]).toMatchObject({ fromIdx: 7, toIdx: 11 });
  });

  it("shorten and extend refuse locked scenes, locked neighbours, the last scene and no-op boundaries", () => {
    expect(run([{ scene: 2, do: "shorten" }], { made: (s) => s.fromIdx === 4 }).results[0].skipped).toMatch(/already made/);
    expect(run([{ scene: 2, do: "shorten" }], { priority: (s) => s.fromIdx === 8 }).results[0].skipped).toMatch(/next scene is locked/);
    expect(run([{ scene: 2, do: "extend" }], { made: (s) => s.fromIdx === 8 }).results[0].skipped).toMatch(/next scene is locked/);
    expect(run([{ scene: 6, do: "extend" }]).results[0].skipped).toMatch(/no next scene/);
    expect(run([{ scene: 2, do: "shorten", seconds: 16 }]).results[0].skipped).toMatch(/would not move/);
  });

  it("hold sets the pace and gives a still a slow push; an on-camera scene gets no move", () => {
    const r = run([
      { scene: 2, do: "hold" },
      { scene: 3, do: "hold", move: "none" },
      { scene: 1, do: "hold" },
    ]);
    expect(r.scenes[1]).toMatchObject({ pace: "hold", move: "push" });
    expect(r.scenes[2]).toMatchObject({ pace: "hold", move: "none" });
    expect(r.scenes[0].pace).toBe("hold");
    expect(r.scenes[0].move).toBeUndefined();
  });

  it("fast, move and side change only their field", () => {
    const r = run([
      { scene: 2, do: "fast" },
      { scene: 3, do: "move", move: "float" },
      { scene: 4, do: "side", side: "left" },
      { scene: 5, do: "move" },
      { scene: 5, do: "side" },
    ]);
    expect(r.scenes[1].pace).toBe("fast");
    expect(r.scenes[2].move).toBe("float");
    expect(r.scenes[3].side).toBe("left");
    expect(r.results[3].skipped).toMatch(/no move/);
    expect(r.results[4].skipped).toMatch(/no side/);
    expect(r.scenes[1].intent).toBe("picture 1");
    expect(r.scenes).toHaveLength(6);
  });

  it("reintent rewrites the picture description unless the picture is made or the intent is empty", () => {
    const r = run([
      { scene: 2, do: "reintent", intent: "  a cracked sourdough crust, close  ", side: "right" },
      { scene: 3, do: "reintent", intent: "   " },
      { scene: 4, do: "reintent", intent: "a flour-dusted scale" },
    ], { made: (s) => s.fromIdx === 12 });
    expect(r.scenes[1]).toMatchObject({ intent: "a cracked sourdough crust, close", side: "right" });
    expect(r.results[1].skipped).toMatch(/no intent/);
    expect(r.results[2].skipped).toMatch(/already made/);
  });

  it("rekind changes the picture kind with the guards: no footage search, on-camera scenes, missing kind", () => {
    const scenes = base().map((s, i) => (i === 2 ? { ...s, searchQuery: "bread", footageKey: 4, pictureKind: "yt_clip" as const, kind: "yt_clip" as const } : s));
    const r = run([{ scene: 3, do: "rekind", kind: "ai_image", intent: "a loaf on a rack" }], {}, scenes);
    expect(r.scenes[2]).toMatchObject({ kind: "ai_image", pictureKind: "ai_image", searchQuery: null, footageKey: null, intent: "a loaf on a rack" });
    const toSearch = run([{ scene: 2, do: "rekind", kind: "image_search" }]);
    expect(toSearch.scenes[1].kind).toBe("image_search");
    expect(run([{ scene: 2, do: "rekind", kind: "image_search" }], { footageSearch: false }).results[0].skipped).toMatch(/footage search is off/);
    expect(run([{ scene: 2, do: "rekind", kind: "ai_image" }], { footageSearch: false }).results[0].applied).toBe(true);
    expect(run([{ scene: 1, do: "rekind", kind: "ai_image" }]).results[0].skipped).toMatch(/on-camera/);
    expect(run([{ scene: 2, do: "rekind" }]).results[0].skipped).toMatch(/no kind/);
  });

  it("caption and chapter exclude each other, trim, clear on empty text and respect text-on-screen", () => {
    const r = run([
      { scene: 2, do: "caption", text: "  Flour first  " },
      { scene: 2, do: "chapter", text: "Step one" },
      { scene: 3, do: "chapter", text: "Step two" },
      { scene: 3, do: "chapter", text: "" },
    ]);
    expect(r.scenes[1]).toMatchObject({ chapter: "Step one", caption: null });
    expect(r.scenes[2].chapter).toBeNull();
    const off = run([{ scene: 2, do: "caption", text: "x" }], { textOnScreen: false });
    expect(off.results[0].skipped).toMatch(/text on screen is off/);
    const long = run([{ scene: 2, do: "caption", text: "z".repeat(100) }]);
    expect(long.scenes[1].caption).toHaveLength(60);
  });

  it("emphasis is for on-camera scenes only", () => {
    const r = run([
      { scene: 1, do: "emphasis" },
      { scene: 2, do: "emphasis" },
    ]);
    expect(r.scenes[0].emphasis).toBe(true);
    expect(r.results[1].skipped).toMatch(/punch-in/);
  });

  it("drop folds a scene into the previous one (the next for the first) and keeps the survivor's picture", () => {
    const r = run([{ scene: 4, do: "drop" }]);
    expect(r.scenes).toHaveLength(5);
    expect(r.scenes[2]).toMatchObject({ fromIdx: 8, toIdx: 15, startMs: 32_000, endMs: 64_000, intent: "picture 2" });
    // dropping scene 2 would fold into the locked opening
    expect(run([{ scene: 2, do: "drop" }]).results[0].skipped).toMatch(/locked/);
    expect(run([{ scene: 4, do: "drop" }], { made: (s) => s.fromIdx === 8 }).results[0].skipped).toMatch(/already made/);
  });

  it("drop of the first scene folds it into the second", () => {
    const scenes = scenesOf(ph, 4);
    const r = run([{ scene: 1, do: "drop" }], {}, scenes);
    expect(r.scenes).toHaveLength(5);
    expect(r.scenes[0]).toMatchObject({ fromIdx: 0, toIdx: 7, intent: "picture 1" });
  });

  it("refuses scenes that no longer exist and honours the change limit", () => {
    expect(run([{ scene: 99, do: "fast" }]).results[0].skipped).toMatch(/no such scene/);
    const many = Array.from({ length: MAX_CHANGES + 10 }, () => ({ scene: 2, do: "fast" as const }));
    expect(run(many).results).toHaveLength(MAX_CHANGES);
  });

  it("tags changed scenes with the review reason and leaves the input untouched", () => {
    const scenes = base();
    const snapshot = JSON.stringify(scenes);
    const r = run([{ scene: 2, do: "fast", why: "the list wants speed" }], {}, scenes);
    expect(r.scenes[1].review).toEqual({ do: "fast", why: "the list wants speed" });
    expect(JSON.stringify(scenes)).toBe(snapshot);
  });

  it("describeScenes flags priority, made and problem scenes", () => {
    const text = describeScenes(base(), { made: (s) => s.fromIdx === 8, problem: (s) => (s.fromIdx === 12 ? "no footage chosen" : null), priority: (s) => s.fromIdx === 4 });
    const lines = text.split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain("priority");
    expect(lines[1]).toContain("priority");
    expect(lines[2]).toContain("made");
    expect(lines[3]).toContain("problem: no footage chosen");
  });

  it("seam picks the nearest phrase end, first on ties", () => {
    const pm = phraseMap(ph);
    expect(seam(0, 5, 9000, pm)).toBe(1); // ends 8000 vs 12000: 1000 vs 3000
    expect(seam(0, 5, 10_000, pm)).toBe(1); // tie between 8000 and 12000: first
    expect(seam(3, 3, 5000, pm)).toBeNull();
  });
});

/* ---------- planner ---------- */

describe("normalize (messy planner output)", () => {
  const chunk = phrasesOf(10, 4000).map((p) => ({ ...p, idx: p.idx + 10 })); // idx 10..19

  it("always covers the chunk with contiguous, gap-free scenes", () => {
    const raw = [
      { from: "14", to: "16", intent: "a rack of loaves" },
      { from: 10, to: 12, visual: "image_search", searchQuery: "bread", webGround: "white" },
      { from: 12, to: 13 }, // overlaps the previous scene; starts at 13
      "junk",
      null,
      { from: 99, to: 120 }, // out of range, clamped to the last phrase
      { from: 3, to: 2 }, // before the chunk, reversed; clamped and sorted first, then swallowed
    ];
    const out = normalize(raw, chunk);
    expect(out[0].fromIdx).toBe(10);
    for (let i = 1; i < out.length; i++) expect(out[i].fromIdx).toBe(out[i - 1].toIdx + 1);
    expect(out[out.length - 1].toIdx).toBe(19);
    // times and text come from the phrases
    for (const s of out) {
      expect(s.startMs).toBe(chunk[s.fromIdx - 10].startMs);
      expect(s.endMs).toBe(chunk[s.toIdx - 10].endMs);
    }
    const covered = out.flatMap((s) => Array.from({ length: s.toIdx - s.fromIdx + 1 }, (_, k) => s.fromIdx + k));
    expect(covered).toEqual(Array.from({ length: 10 }, (_, k) => 10 + k));
  });

  it("fills gaps and the tail with plain filler scenes", () => {
    const out = normalize([{ from: 10, to: 11 }, { from: 15, to: 16 }], chunk);
    expect(out.map((s) => [s.fromIdx, s.toIdx])).toEqual([
      [10, 11],
      [12, 14],
      [15, 16],
      [17, 19],
    ]);
    expect(out[1].intent.length).toBeGreaterThan(0);
    expect(out[1].kind).toBe("ai_image");
  });

  it("an empty or non-array answer becomes one filler scene for the whole chunk", () => {
    expect(normalize([], chunk)).toHaveLength(1);
    expect(normalize({ beats: [] }, chunk)).toHaveLength(1);
    expect(normalize(undefined, chunk)[0]).toMatchObject({ fromIdx: 10, toIdx: 19 });
    expect(normalize([], [])).toEqual([]);
  });

  it("clamps needsFace, drops unknown kinds, and routes a footage key to a clip", () => {
    const out = normalize(
      [
        { from: 10, to: 11, needsFace: 7, visual: "hologram" },
        { from: 12, to: 13, needsFace: "0.5", footageKey: 3, visual: "ai_image" },
        { from: 14, to: 15, visual: "image_search", searchQuery: "  sourdough starter  ", webMove: "in" },
      ],
      chunk,
    );
    expect(out[0]).toMatchObject({ needsFace: 1, pictureKind: "ai_image", kind: "ai_image" });
    expect(out[1]).toMatchObject({ pictureKind: "yt_clip", footageKey: 3, needsFace: 0.5 });
    expect(out[2]).toMatchObject({ pictureKind: "image_search", searchQuery: "sourdough starter", webLook: { ground: "dark", move: "in" } });
  });

  it("keeps only valid, de-duplicated people keys (one when the speaker is shown) and only on ai images", () => {
    const out = normalize(
      [
        { from: 10, to: 11, people: [1, 2, 1, 9, "x"] },
        { from: 12, to: 13, people: [2, 1], showsSpeaker: true },
        { from: 14, to: 15, visual: "image_search", people: [1] },
      ],
      chunk,
      [1, 2],
    );
    expect(out[0].people).toEqual([1, 2]);
    expect(out[1].people).toEqual([2]);
    expect(out[1].showsSpeaker).toBe(true);
    expect(out[2].people).toBeUndefined();
  });

  it("a chapter wins over a caption, both are cut to 60 characters, bad enums are ignored", () => {
    const out = normalize(
      [
        { from: 10, to: 11, chapter: "Part one", caption: "ignored", pace: "warp", move: "spin", side: "up" },
        { from: 12, to: 19, caption: "c".repeat(90), pace: "calm", move: "push", side: "centre" },
      ],
      chunk,
    );
    expect(out[0]).toMatchObject({ chapter: "Part one" });
    expect(out[0].caption).toBeUndefined();
    expect(out[0].pace).toBeUndefined();
    expect(out[0].move).toBeUndefined();
    expect(out[0].side).toBeUndefined();
    expect(out[1].caption).toHaveLength(60);
    expect(out[1]).toMatchObject({ pace: "calm", move: "push", side: "centre" });
  });

  it("rewrites intents that stage the speaker into the speaker's own point of view", () => {
    const raw = "the speaker sitting at a desk looking at the camera";
    expect(stagesSpeaker(raw)).toBe(true);
    const fixed = ownEyes(raw);
    expect(fixed.startsWith("from the speaker's own eyes")).toBe(true);
    expect(fixed).not.toMatch(/camera/);
    expect(ownEyes("a loaf cooling on a rack")).toBe("a loaf cooling on a rack");
    expect(ownEyes(fixed)).toBe(fixed);
    const out = normalize([{ from: 10, to: 19, intent: raw }], chunk);
    expect(out[0].intent.startsWith("from the speaker's own eyes")).toBe(true);
    // a scene that really shows the speaker keeps its intent
    const shown = normalize([{ from: 10, to: 19, intent: raw, showsSpeaker: true }], chunk);
    expect(shown[0].intent).toBe(raw);
  });

  it("keeps a valid shot on ai_image scenes only", () => {
    const out = normalize(
      [
        { from: 10, to: 12, intent: "a beach at dawn", shot: "WIDE" },
        { from: 13, to: 15, intent: "a map", visual: "image_search", searchQuery: "thailand map", shot: "object" },
        { from: 16, to: 19, intent: "a fish stall", shot: "zoomed" },
      ],
      chunk,
    );
    expect(out.map((s) => s.shot)).toEqual(["wide", undefined, undefined]);
  });

  it("fallbackScenes makes one scene per phrase", () => {
    const out = fallbackScenes(chunk);
    expect(out).toHaveLength(10);
    expect(out[3]).toMatchObject({ fromIdx: 13, toIdx: 13 });
  });
});

describe("dedupe and flags", () => {
  it("flags repeated intents and QR codes, and rewrites them through one cheap call", async () => {
    const ph = phrasesOf(6);
    const scenes = scenesOf(ph, 1, (k) => ({
      intent: k === 0 ? "a rack of fresh bread loaves" : k === 1 ? "a rack of fresh bread loaves" : k === 2 ? "a QR code on a poster" : `unique thing number${k}x`,
    }));
    const { flags } = flagIntents(scenes);
    expect(flags.map((f) => f.index)).toEqual([1, 2]);
    expect(flags[0].reasons.join(" ")).toMatch(/repeats scene 1/);
    const llm = fakeLlm((call) => {
      expect(call.name).toBe("dedupe_intents");
      return { rewrites: [{ scene: 2, intent: "a flour sack on a counter" }, { scene: 3, intent: "a stack of receipts" }, { scene: 6, intent: "should be ignored" }] };
    });
    const out = await dedupeIntents(scenes, llm);
    expect(out[1].intent).toBe("a flour sack on a counter");
    expect(out[2].intent).toBe("a stack of receipts");
    expect(out[5].intent).toBe("unique thing number5x"); // never flagged
    expect(out[2].pictureKind).toBe("ai_image");
    expect(llm.calls).toHaveLength(1);
  });

  it("flags a prop that comes back within a few pictures and a third close-up in a row, and takes the new shot", async () => {
    const ph = phrasesOf(7);
    const intents = [
      "a bank card going into a Thai ATM",
      "a busy night market street in Pattaya",
      "a foreign bank card on a café table",
      "a fee receipt in an open wallet",
      "a single cup of coffee on a counter",
      "a hotel key on a bedside table",
      "a ferry pier at dusk, people boarding",
    ];
    const scenes = scenesOf(ph, 1, (k) => ({ intent: intents[k], ...(k === 1 || k === 6 ? { shot: "wide" as const } : {}), ...(k >= 4 && k <= 5 ? { shot: "object" as const } : {}) }));
    const { flags } = flagIntents(scenes);
    expect(flags.map((f) => [f.index, f.reasons.join(" ")])).toEqual([
      [2, "repeats the card of a recent picture"],
      [5, "one close-up too many in a row; show the place or the people instead"],
    ]);
    // the same card in a wide street picture is only background
    const wide = scenesOf(phrasesOf(2), 1, (k) => ({ intent: k ? "a busy street of Thai ATMs at night" : "a card in a Thai ATM", ...(k ? { shot: "wide" as const } : {}) }));
    expect(flagIntents(wide).flags).toEqual([]);
    const llm = fakeLlm(() => ({ rewrites: [{ scene: 3, intent: "tourists queueing at a Bangkok exchange booth", shot: "people" }] }));
    const out = await dedupeIntents(scenes, llm);
    expect(out[2]).toMatchObject({ intent: "tourists queueing at a Bangkok exchange booth", shot: "people" });
  });

  it("makes no call when nothing is flagged and survives a failing call", async () => {
    const ph = phrasesOf(3);
    const clean = scenesOf(ph, 1, (k) => ({ intent: `distinct${k}a thing${k}b` }));
    const quiet = fakeLlm(() => ({ rewrites: [] }));
    await dedupeIntents(clean, quiet);
    expect(quiet.calls).toHaveLength(0);
    const dup = scenesOf(ph, 1, () => ({ intent: "same same picture here" }));
    const broken = fakeLlm(() => {
      throw new Error("boom");
    });
    const out = await dedupeIntents(dup, broken);
    expect(out[1].intent).toBe("same same picture here");
  });
});

describe("planBeats with a fake model", () => {
  const phrases = phrasesOf(10, 5000);
  const pace = planPace(50_000, 10, 3, 10, null, { pictureUsd: 0.011, avatarSecUsd: 0.05, overheadUsd: 0.37, motionClipUsd: 0.2, hookClipUsd: 0.2 });
  const ctx = (extra: Partial<PlanContext> = {}): PlanContext => ({
    niche: "home baking",
    story: null,
    script: phrases.map((p) => p.text).join(" "),
    audience: "",
    people: [],
    product: null,
    plug: null,
    footage: [],
    feedback: null,
    knobs: NEUTRAL_KNOBS,
    footageSearch: true,
    textOnScreen: true,
    portrait: false,
    pace,
    all: phrases,
    motionMaxSeconds: 12,
    chunkSize: 4,
    ...extra,
  });
  const range = (call: any): [number, number] => {
    const m = /Plan phrases (\d+) to (\d+)\./.exec(call.prompt)!;
    return [Number(m[1]), Number(m[2])];
  };

  it("plans in chunks, repairs sloppy coverage and keeps going when a chunk fails outright", async () => {
    const llm = fakeLlm((call) => {
      if (call.name === "dedupe_intents") return { rewrites: [{ scene: 2, intent: "a worn wooden rolling pin" }] };
      const [lo, hi] = range(call);
      if (lo === 4) return { beats: [] }; // second chunk: nothing usable
      if (lo === 0) {
        // first chunk: overlapping and gappy, plus a repeated intent and a caption (text on screen is off below)
        return {
          beats: [
            { from: 0, to: 1, intent: "a rack of fresh bread loaves", needsFace: 0.9, caption: "Fresh" },
            { from: 1, to: 2, intent: "a rack of fresh bread loaves" },
          ],
        };
      }
      return { beats: [{ from: lo, to: hi, intent: "oven door open, steam rising", visual: "ai_image", motion: true }] };
    });
    const out = await planBeats(llm, ctx({ textOnScreen: false }), phrases);
    expect(out.fallbackChunks).toBe(1);
    // chunk 1 (0..3): [0-1], [2-2 from the overlap], filler [3-3]; chunk 2 (4..7): four fillers; chunk 3 (8..9): one scene
    expect(out.scenes.map((s) => [s.fromIdx, s.toIdx])).toEqual([[0, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 7], [8, 9]]);
    for (let i = 1; i < out.scenes.length; i++) expect(out.scenes[i].fromIdx).toBe(out.scenes[i - 1].toIdx + 1);
    expect(out.scenes[0].caption).toBeFalsy(); // text on screen is off
    expect(out.scenes[0].needsFace).toBe(0.9);
    expect(out.scenes[7].motion).toBe(true);
    // scene 2 repeats scene 1 picture -> rewritten by the dedupe pass
    expect(out.scenes[1].intent).toBe("a worn wooden rolling pin");
    const names = llm.calls.map((c) => c.name);
    expect(names.filter((n) => n === "plan_beats")).toHaveLength(3);
    expect(names).toContain("dedupe_intents");
    expect(llm.calls.find((c) => c.name === "plan_beats").role).toBe("textCheap");
  });

  it("passes the earlier intents to later chunks and fills a whole failing run with per-phrase scenes", async () => {
    const llm = fakeLlm(() => {
      throw new Error("model down");
    });
    const out = await planBeats(llm, ctx(), phrases);
    expect(out.fallbackChunks).toBe(3);
    expect(out.scenes).toHaveLength(10);
  });

  it("rethrows a cancellation instead of falling back", async () => {
    const llm = fakeLlm(() => {
      throw new UserAbortError();
    });
    await expect(planBeats(llm, ctx(), phrases)).rejects.toThrow("cancelled");
    const ctl = new AbortController();
    ctl.abort();
    await expect(planBeats(fakeLlm(() => ({ beats: [] })), ctx(), phrases, { signal: ctl.signal })).rejects.toThrow("cancelled");
  });

  it("plans chunks side by side, keeps their order and reuses cached chunks on a rerun", async () => {
    let inFlight = 0;
    let peak = 0;
    const llm = fakeLlm(async (call) => {
      if (call.name === "dedupe_intents") return { rewrites: [] };
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      const [lo, hi] = range(call);
      if (lo === 8) throw new Error("model down");
      return { beats: [{ from: lo, to: hi, intent: `scene ${lo}` }] };
    });
    const store = new Map<string, any>();
    const cache = { get: (k: string) => store.get(k) ?? null, set: (k: string, v: any) => void store.set(k, v) };
    const out = await planBeats(llm, ctx(), phrases, { cache });
    expect(peak).toBe(3);
    expect(out.scenes.map((s) => s.fromIdx)).toEqual([0, 4, 8, 9]);
    expect(store.size).toBe(2); // the fallback chunk is not cached
    const again = fakeLlm((call) => (call.name === "dedupe_intents" ? { rewrites: [] } : { beats: [{ from: 8, to: 9, intent: "scene 8" }] }));
    const out2 = await planBeats(again, ctx(), phrases, { cache });
    expect(again.calls.filter((c) => c.name === "plan_beats")).toHaveLength(1);
    expect(out2.fallbackChunks).toBe(0);
    expect(out2.scenes.map((s) => s.intent)).toEqual(["scene 0", "scene 4", "scene 8"]);
  });

  it("uses the default chunk size of 70 phrases", () => {
    expect(CHUNK_SIZE).toBe(70);
  });
});

/* ---------- post-processing ---------- */

describe("post-processing", () => {
  const ph = phrasesOf(12, 4000);

  it("openingRange ends at the first phrase that ends 2 s after the start", () => {
    expect(openingRange(ph)).toEqual({ fromIdx: 0, toIdx: 0 });
    expect(openingRange(phrasesOf(6, 1000))).toEqual({ fromIdx: 0, toIdx: 1 });
    expect(openingRange([])).toBeNull();
  });

  it("locked and call-to-action ranges", () => {
    const slots: CtaSlot[] = [
      { slot: "subscribe", afterSentenceIdx: null, fromSentenceIdx: 8, toSentenceIdx: 10, text: "", beatId: null },
      { slot: "comment", afterSentenceIdx: 4, fromSentenceIdx: null, toSentenceIdx: null, text: "", beatId: null },
      { slot: "product", afterSentenceIdx: 99, fromSentenceIdx: null, toSentenceIdx: null, text: "", beatId: null },
    ];
    expect(lockedRangesFor(slots, ph)).toEqual([{ fromIdx: 8, toIdx: 8 }, { fromIdx: 5, toIdx: 5 }, { fromIdx: 11, toIdx: 11 }]);
    expect(ctaRangesFor(slots)).toEqual([{ fromIdx: 8, toIdx: 10 }]);
    expect(plugRangesFor(slots, ph)).toEqual([{ fromIdx: 11, toIdx: 11 }]);
  });

  it("splitAtRanges cuts straddling scenes and strips chapter, caption, gesture and footage from later pieces", () => {
    const scenes = scenesOf(ph, 6, (k) => ({ chapter: "Ch", caption: null, gesture: "wave", footageKey: 4, animate: true, intent: `p${k}` }));
    const out = splitAtRanges(scenes, [{ fromIdx: 2, toIdx: 3 }], ph);
    expect(out.map((s) => [s.fromIdx, s.toIdx])).toEqual([[0, 1], [2, 3], [4, 5], [6, 11]]);
    expect(out[0]).toMatchObject({ chapter: "Ch", gesture: "wave", footageKey: 4 });
    for (const s of out.slice(1, 3)) expect(s).toMatchObject({ chapter: null, gesture: null, footageKey: null, animate: false });
    expect(out[1].startMs).toBe(8000);
    expect(out[3].startMs).toBe(24_000); // the second original scene is untouched
  });

  it("enforceBeatCount merges the cheapest legal pair down to the target and never touches locked scenes", () => {
    const scenes = scenesOf(ph, 1);
    const out = enforceBeatCount(scenes, 6, [{ fromIdx: 8, toIdx: 8 }]);
    expect(out.scenes).toHaveLength(6);
    expect(out.merged).toBe(6);
    expect(out.scenes[0]).toMatchObject({ fromIdx: 0, toIdx: 0 }); // the hook scene stays whole
    const locked = out.scenes.find((s) => s.fromIdx <= 8 && s.toIdx >= 8)!;
    expect(locked).toMatchObject({ fromIdx: 8, toIdx: 8 });
    for (let i = 1; i < out.scenes.length; i++) expect(out.scenes[i].fromIdx).toBe(out.scenes[i - 1].toIdx + 1);
    expect(out.scenes[out.scenes.length - 1].toIdx).toBe(11);
    // not enough legal pairs: stops instead of looping
    const stuck = enforceBeatCount(scenesOf(ph, 1), 1, [{ fromIdx: 0, toIdx: 11 }]);
    expect(stuck.merged).toBe(0);
    expect(isLocked(scenes[0], [])).toBe(true); // starts inside the first 3 s
    expect(isLocked(scenes[5], [])).toBe(false);
  });

  it("enforceBeatCount never builds a scene longer than 30 s", () => {
    const long = phrasesOf(30, 10_000);
    const out = enforceBeatCount(scenesOf(long, 1), 3, []);
    for (const s of out.scenes) expect(s.endMs - s.startMs).toBeLessThanOrEqual(30_000);
  });

  it("mergeAdjacentAvatar joins speaker scenes that look the same and keeps call-to-action scenes apart", () => {
    const sc = scenesOf(ph, 2, () => ({ kind: "avatar", needsFace: 1 }));
    const joined = mergeAdjacentAvatar(sc, []);
    expect(joined.scenes).toHaveLength(2); // 24 s then the rest: max take is 30 s
    expect(joined.scenes.every((s) => s.kind === "avatar")).toBe(true);
    const cta = mergeAdjacentAvatar(sc, [{ fromIdx: 2, toIdx: 3 }]);
    expect(cta.scenes.some((s) => s.fromIdx === 2 && s.toIdx === 3)).toBe(true);
    const overlay = scenesOf(ph, 2, (k) => ({ kind: "avatar", overlayIntents: k % 2 ? ["a chart"] : undefined }));
    expect(mergeAdjacentAvatar(overlay, []).scenes).toHaveLength(6);
  });

  it("onlyFirstGesture keeps the first scene's gesture only", () => {
    const out = onlyFirstGesture(scenesOf(ph, 4, () => ({ gesture: "wave" })));
    expect(out.map((s) => s.gesture)).toEqual(["wave", null, null]);
  });

  const moment = (key: number, videoId: string, title = "t"): FootageMoment => ({ key, videoId, title, channel: "c", startS: 0, endS: 5, onScreen: "x" });

  it("productGuard strips product footage from scenes that are not about the product", () => {
    const footage = [moment(1, "product:main"), moment(2, "abc")];
    const scenes = scenesOf(ph, 4, (k) => ({ footageKey: k === 2 ? 1 : k === 1 ? 1 : 2, overlayFootageKey: null, text: k === 0 ? "the Widget Pro is here" : "other words" }));
    const out = productGuard(scenes, footage, [{ fromIdx: 8, toIdx: 11 }], "widget pro");
    expect(out.stripped).toBe(1);
    expect(out.scenes[0].footageKey).toBe(2); // about the product: unchanged anyway
    expect(out.scenes[1].footageKey).toBeNull();
    expect(out.scenes[2].footageKey).toBe(1); // inside the plug range
  });

  it("uniqueFootageKeys lets a moment serve one scene and drops unknown keys", () => {
    const footage = [moment(1, "own:a", "your clip"), moment(2, "yt")];
    const scenes = scenesOf(ph, 3, (k) => ({ footageKey: [1, 1, 2, 77][k], overlayFootageKey: null }));
    const out = uniqueFootageKeys(scenes, footage);
    expect(out.scenes.map((s) => s.footageKey)).toEqual([1, null, 2, null]);
    expect(out.ownUsed).toBe(1);
  });

  it("applySearchOff turns searches into generated pictures but keeps assigned footage", () => {
    const scenes = scenesOf(ph, 3, (k) => ({
      pictureKind: (["image_search", "yt_clip", "yt_clip", "ai_image"] as const)[k],
      kind: (["image_search", "yt_clip", "yt_clip", "ai_image"] as const)[k],
      footageKey: k === 1 ? 5 : null,
      searchQuery: "q",
    }));
    const on = applySearchOff(scenes, true);
    expect(on).toBe(scenes);
    const out = applySearchOff(scenes, false);
    expect(out.map((s) => s.kind)).toEqual(["ai_image", "yt_clip", "ai_image", "ai_image"]);
    expect(out[0].searchQuery).toBeNull();
  });

  it("fragmentPhrase cuts long phrases into word groups of 3 s or less and merges a tiny tail", () => {
    const words = Array.from({ length: 10 }, (_, i) => ({ text: `w${i}`, startMs: i * 600, endMs: (i + 1) * 600 }));
    const p: PhraseLite = { idx: 0, text: words.map((w) => w.text).join(" "), startMs: 0, endMs: 6000, words };
    const frags = fragmentPhrase(p);
    expect(frags.length).toBeGreaterThan(1);
    expect(frags[0].startMs).toBe(0);
    expect(frags[frags.length - 1].endMs).toBe(6000);
    for (let i = 1; i < frags.length; i++) expect(frags[i].startMs).toBe(frags[i - 1].endMs);
    expect(fragmentPhrase({ idx: 1, text: "no words", startMs: 0, endMs: 2000 })).toEqual([{ startMs: 0, endMs: 2000, text: "no words" }]);
  });

  it("fastHook keeps the leading phrases on camera and turns the rest into quick moving cutaways", async () => {
    const hp = phrasesOf(6, 2000);
    const scenes = scenesOf(hp, 6, () => ({ kind: "avatar" as const, needsFace: 1 }));
    const llm = fakeLlm((call) => ({ intents: Array.from({ length: call.prompt.split("\n").length }, (_, i) => `snapshot ${i}`) }));
    const out = await fastHook(scenes, hp, llm);
    expect(out.cutaways).toBe(4);
    expect(out.scenes[0]).toMatchObject({ fromIdx: 0, toIdx: 1, endMs: 4000 });
    const cuts = out.scenes.slice(1);
    expect(cuts.every((s) => s.hookCutaway && s.motion && s.pace === "fast" && s.pictureKind === "ai_image")).toBe(true);
    expect(cuts[0].intent).toBe("snapshot 0");
    expect(cuts[0].startMs).toBe(4000);
    expect(cuts[cuts.length - 1].endMs).toBe(12_000);
    // a failing model still yields cutaways, described by the narration
    const bad = await fastHook(scenes, hp, fakeLlm(() => {
      throw new Error("x");
    }));
    expect(bad.cutaways).toBe(4);
    expect(bad.scenes[1].intent).toBe(bad.scenes[1].text);
    // short hook: nothing to do
    const quick = await fastHook(scenesOf(hp, 1), hp, llm);
    expect(quick.cutaways).toBe(0);
  });

  it("assignRooms handles zero, one and several rooms, and survives a failing call", async () => {
    const sc = scenesOf(ph, 3, (k) => (k % 2 === 0 ? { kind: "avatar" as const } : {}));
    const room = (id: string) => ({ id, name: id, imagePath: "/x" });
    expect((await assignRooms(sc, [], fakeLlm(() => ({})))).filter((s) => s.kind === "avatar").every((s) => s.settingId === null)).toBe(true);
    expect((await assignRooms(sc, [room("only")], fakeLlm(() => ({})))).filter((s) => s.kind === "avatar").every((s) => s.settingId === "only")).toBe(true);
    const chosen = await assignRooms(sc, [room("r1"), room("r2")], fakeLlm(() => ({ rooms: [{ scene: 3, room: "r2" }, { scene: 1, room: "nope" }] })));
    expect(chosen[0].settingId).toBe("r1"); // unknown room: first room
    expect(chosen[2].settingId).toBe("r2");
    expect(chosen[1].settingId).toBeUndefined(); // pictures have none
    const failed = await assignRooms(sc, [room("r1"), room("r2")], fakeLlm(() => {
      throw new Error("x");
    }));
    expect(failed[2].settingId).toBe("r1");
  });
});

/* ---------- persisting ---------- */

describe("toBeats, linkSlots, storyboard, own media", () => {
  const ph = phrasesOf(12, 4000);
  const footage: FootageMoment[] = [{ key: 7, videoId: "yt1", title: "Dough", channel: "Chef", startS: 1, endS: 9, onScreen: "hands on dough" }];

  it("converts scenes to pending beats with the right source references", () => {
    const scenes = scenesOf(ph, 2, (k) => {
      if (k === 0) return { kind: "avatar" as const, avatarLocked: true, gesture: "wave", emphasis: true, overlayIntents: ["a chart"], presenter: true, speakerSide: "left" as const, settingId: "r1" };
      if (k === 1) return { footageKey: 7, pictureKind: "yt_clip" as const, kind: "yt_clip" as const, chapter: "Dough" };
      if (k === 2) return { animate: true, people: [1, 5], move: "push" as const, side: "left" as const, caption: "hi", pace: "fast" as const, review: { do: "fast", why: "w" } };
      return {};
    });
    const beats = toBeats({ scenes, footage, peopleIds: ["p-anna"], plugRanges: [{ fromIdx: 6, toIdx: 7 }], hasProduct: true, at: "T" });
    expect(beats).toHaveLength(6);
    expect(beats.map((b) => b.idx)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(beats.every((b) => b.status === "pending" && b.createdAt === "T")).toBe(true);
    expect(beats[0]).toMatchObject({ kind: "avatar", avatarLocked: true, settingId: "r1" });
    expect(beats[0].sourceRef).toMatchObject({ emphasis: true, gesture: "wave", presenter: true, speakerSide: "left", fromIdx: 0, toIdx: 1 });
    expect(beats[0].sourceRef.overlay?.intents).toEqual(["a chart"]);
    expect(beats[1].sourceRef.assigned).toMatchObject({ videoId: "yt1", startS: 1, endS: 9 });
    expect(beats[1].sourceRef.chapter).toBe("Dough");
    expect(beats[1].settingId).toBeNull();
    expect(beats[2].sourceRef).toMatchObject({ animate: true, people: ["p-anna"], move: "push", side: "left", caption: "hi", pace: "fast", review: { do: "fast", why: "w" } });
    expect(beats[3].sourceRef.plug).toBe(true);
    expect(beats[3].sourceRef.plugStyle).toBe("card");
    expect(beats[2].sourceRef.plug).toBeUndefined();
    expect(new Set(beats.map((b) => b.id)).size).toBe(6);
  });

  it("linkSlots clears old links and points each resolved slot at the beat holding its first phrase", () => {
    const scenes = scenesOf(ph, 3);
    const beats = toBeats({ scenes, footage: [], peopleIds: [], plugRanges: [], hasProduct: false });
    const slots: CtaSlot[] = [
      { slot: "subscribe", afterSentenceIdx: null, fromSentenceIdx: 7, toSentenceIdx: 8, text: "", beatId: "stale" },
      { slot: "comment", afterSentenceIdx: 2, fromSentenceIdx: null, toSentenceIdx: null, text: "", beatId: "stale" },
    ];
    const out = linkSlots(slots, beats);
    expect(out[0].beatId).toBe(beats[2].id);
    expect(out[1].beatId).toBeNull();
  });

  it("storyboardText lists scenes with kind, timing, tags and the call-to-action label", () => {
    const scenes = scenesOf(ph, 4, (k) => (k === 0 ? { kind: "avatar" as const, avatarLocked: true } : k === 1 ? { animate: true, review: { do: "fast", why: "speed" } } : {}));
    const beats = toBeats({ scenes, footage: [], peopleIds: [], plugRanges: [], hasProduct: false });
    const slots = linkSlots([{ slot: "subscribe", afterSentenceIdx: null, fromSentenceIdx: 8, toSentenceIdx: 9, text: "", beatId: null }], beats);
    const text = storyboardText({ title: "Bread", beats, slots, story: "About: bread", budgetUsd: 10, projectedUsd: 7.5 });
    expect(text).toContain("Storyboard: Bread");
    expect(text).toContain("3 scenes, 0:48 long, speaker on camera 16 s");
    expect(text).toContain("Projected cost $7.50 of $10.00");
    expect(text).toContain("Story: About: bread");
    expect(text).toMatch(/1\. 0:00\s+16\.0s\s+speaker/);
    expect(text).toContain("(locked)");
    expect(text).toContain("moving");
    expect(text).toContain("editor: fast");
    expect(text).toContain("why:   speed");
    expect(text).toContain("[subscribe call to action]");
    expect(text).toContain('says:  "alpha0');
  });

  it("readOwnMedia turns the media index into 'your ...' moments and counts files still being read", () => {
    const dir = mkdtempSync(join(home, "media-"));
    mkdirSync(join(dir, "media"));
    const store = { path: (rel: string) => join(dir, rel) };
    expect(readOwnMedia(store)).toEqual({ moments: [], analysing: 0 });
    writeFileSync(
      join(dir, "media", "media.json"),
      JSON.stringify({
        items: [
          { id: "m1", name: "oven.mp4", path: "/m/oven.mp4", status: "ready", moments: [{ startS: 2, endS: 6, description: "oven door opens" }] },
          { id: "m2", name: "still.jpg", status: "ready", description: "a loaf" },
          { id: "m3", name: "new.mp4", status: "analysing", addedAt: new Date().toISOString() },
          { id: "m4", name: "stale.mp4", status: "analysing", addedAt: "2020-01-01T00:00:00Z" },
          "junk",
          { status: "ready" },
        ],
      }),
    );
    const r = readOwnMedia(store);
    expect(r.analysing).toBe(1); // the old one is given up on
    expect(r.moments).toHaveLength(2);
    expect(r.moments[0]).toMatchObject({ videoId: "own:m1", title: "your oven.mp4", channel: "your own footage", startS: 2, endS: 6, onScreen: "oven door opens", path: "/m/oven.mp4" });
    expect(r.moments[1]).toMatchObject({ videoId: "own:m2", startS: 0, endS: 6, onScreen: "a loaf" });
    writeFileSync(join(dir, "media", "media.json"), "{not json");
    expect(readOwnMedia(store)).toEqual({ moments: [], analysing: 0 });
  });
});

/* ---------- the steps ---------- */

describe("beats and review steps", () => {
  const SENTENCES = 120; // 120 x 5 s = 10 minutes
  const noun = (k: number) => `item${k}a and item${k}b`;

  function makeProject(opts: { slots?: CtaSlot[]; budgetUsd?: number; maxAvatarSeconds?: number } = {}) {
    saveCharacter({
      id: "chef",
      name: "Chef",
      description: "home baking",
      persona: {},
      voice: null,
      portraitPath: null,
      rooms: [
        { id: "kitchen", name: "kitchen", imagePath: "/rooms/kitchen.png" },
        { id: "porch", name: "porch", imagePath: "/rooms/porch.png" },
      ],
      people: [],
    });
    const store = ProjectStore.create({
      title: "Bread",
      titleImplicit: false,
      script: "bread",
      characterId: "chef",
      aspect: "16:9",
      footageSearch: true,
      textOnScreen: true,
      approved: false,
      ...(opts.budgetUsd != null ? { budgetUsd: opts.budgetUsd } : {}),
      ...(opts.maxAvatarSeconds != null ? { maxAvatarSeconds: opts.maxAvatarSeconds } : {}),
    });
    const sentences: Sentence[] = phrasesOf(SENTENCES, 5000).map((p) => ({
      idx: p.idx,
      text: p.text,
      startMs: p.startMs,
      endMs: p.endMs,
      words: p.words!.map((w, i) => ({ idx: i, text: w.text, startMs: w.startMs, endMs: w.endMs })),
    }));
    store.saveTiming({ sentences, durationMs: SENTENCES * 5000 });
    store.saveCtaSlots(opts.slots ?? [{ slot: "subscribe", afterSentenceIdx: null, fromSentenceIdx: 100, toSentenceIdx: 101, text: "subscribe", beatId: null }]);
    return store;
  }

  function planLlm() {
    return fakeLlm((call) => {
      switch (call.name) {
        case "story":
          return { about: "How to bake bread at home", parts: [{ fromIdx: 0, title: "Intro", what: "why bake" }], point: "anyone can", ending: "go bake" };
        case "plan_beats": {
          const m = /Plan phrases (\d+) to (\d+)\./.exec(call.prompt)!;
          const lo = Number(m[1]);
          const hi = Number(m[2]);
          const beats = [];
          for (let f = lo; f <= hi; f += 2)
            beats.push({ from: f, to: Math.min(hi, f + 1), intent: `photo of ${noun(f)}`, visual: "ai_image", needsFace: f % 10 === 0 ? 0.9 : 0.2, motion: true });
          return { beats };
        }
        case "hook_cutaways":
          return { intents: Array.from({ length: call.prompt.split("\n").length }, () => "a phone photo of a bread loaf") };
        case "cut_review":
          return {
            verdict: "Paced well; two small touches.",
            changes: [
              { scene: 5, do: "fast", why: "a list" },
              { scene: 8, do: "caption", text: "Step one", why: "marks the turn" },
            ],
          };
        case "rooms":
          return { rooms: [] };
        case "dedupe_intents":
          return { rewrites: [] };
        default:
          return {};
      }
    });
  }

  function makeCtx(store: ProjectStore, llm: Llm, patch: (s: ReturnType<typeof defaults>) => void = () => {}) {
    const settings = defaults();
    settings.heygen.enabled = false; // never touch the HeyGen account in a test
    patch(settings);
    const notes: string[] = [];
    const ctl = new AbortController();
    const ctx: StepContext = {
      step: "beats",
      store,
      settings,
      llm,
      signal: ctl.signal,
      note: (t) => notes.push(t),
      progress: () => {},
      cost: () => {},
      skip: () => {},
    };
    return { ctx, notes, ctl };
  }

  it("plans a 10-minute video: full coverage, locked opening and call to action, budget respected", async () => {
    const store = makeProject();
    const llm = planLlm();
    const { ctx, notes } = makeCtx(store, llm);
    await runBeats(ctx);
    const beats: Beat[] = store.beats();
    expect(beats.length).toBeGreaterThan(20);
    expect(beats[0].startMs).toBe(0);
    expect(beats[beats.length - 1].endMs).toBe(600_000);
    for (let i = 1; i < beats.length; i++) {
      expect(beats[i].idx).toBe(i);
      expect(beats[i].startMs).toBe(beats[i - 1].endMs);
    }
    // the opening is the speaker, locked
    expect(beats[0]).toMatchObject({ kind: "avatar", avatarLocked: true });
    // the subscribe call to action (phrases 100-101, 500-510 s) is on camera
    const cta = beats.filter((b) => b.startMs >= 500_000 && b.endMs <= 510_000);
    expect(cta.length).toBeGreaterThan(0);
    expect(cta.every((b) => b.kind === "avatar")).toBe(true);
    expect(store.ctaSlots()[0].beatId).toBe(cta[0].id);
    // every speaker scene has a room
    expect(beats.filter((b) => b.kind === "avatar").every((b) => b.settingId === "kitchen" || b.settingId === "porch")).toBe(true);
    // pictures keep their intent
    expect(beats.filter((b) => b.kind === "ai_image").every((b) => b.intent.length > 0)).toBe(true);

    // side files
    const story = JSON.parse(readFileSync(store.path("beats/story.json"), "utf8"));
    expect(story.story).toContain("How to bake bread");
    const before = JSON.parse(readFileSync(store.path("beats/before-review.json"), "utf8"));
    expect(Array.isArray(before.scenes)).toBe(true);
    expect(before.scenes.length).toBeGreaterThan(0);

    // the review ran: scene 5 sped up, scene 8 captioned
    expect(beats.some((b) => b.sourceRef.review?.do === "fast")).toBe(true);
    expect(beats.some((b) => b.sourceRef.caption === "Step one")).toBe(true);
    expect(llm.calls.find((c) => c.name === "cut_review").role).toBe("textPlanner");
    expect(llm.calls.find((c) => c.name === "plan_beats").role).toBe("textCheap");

    // estimates and summary
    const steps = store.steps();
    expect(steps.beats.estimatedCostUsd).toBeGreaterThan(0);
    expect(steps.avatar.estimatedCostUsd).toBeGreaterThan(0);
    expect(steps.sourcing.estimatedCostUsd).toBe(steps.beats.estimatedCostUsd);
    const face = beats.filter((b) => b.kind === "avatar").reduce((n, b) => n + (b.endMs - b.startMs) / 1000, 0);
    const summary = notes[notes.length - 1];
    expect(summary).toMatch(/^\d+ scenes, \d+ s of the speaker on camera, projected \$\d+\.\d\d of \$10\.00 budget\.$/);
    expect(summary).toContain(`${beats.length} scenes, ${Math.round(face)} s`);
    expect(steps.beats.message).toBe(summary);
    const projected = Number(/projected \$(\d+\.\d\d)/.exec(summary)![1]);
    expect(projected).toBeLessThanOrEqual(10 * 1.2 + 0.5);
    expect(notes.join("\n")).toContain("Story understood");

    if (process.env.AVATARCUT_SMOKE) console.log(`\n${summary}\n`);
  });

  it("runReview writes the storyboard and the approve note, and calls no model", async () => {
    const store = makeProject();
    const planning = planLlm();
    await runBeats(makeCtx(store, planning).ctx);
    const quiet = fakeLlm(() => {
      throw new Error("the review gate must not call a model");
    });
    const { ctx, notes } = makeCtx(store, quiet);
    await runReview(ctx);
    expect(quiet.calls).toHaveLength(0);
    expect(notes).toEqual([`storyboard ready; check it, then run \`avatarcut approve ${store.id}\``]);
    const file = store.path("beats/storyboard.txt");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("Storyboard: Bread");
    expect(text).toContain("[subscribe call to action]");
    expect(text).toContain("Story: About: How to bake bread at home");
    expect(text.split("\n").filter((l) => /^\s*\d+\. \d+:\d\d/.test(l))).toHaveLength(store.beats().length);
    if (process.env.AVATARCUT_SMOKE) console.log(text.split("\n").slice(0, 40).join("\n"));
  });

  it("a speaker-time cap bounds the planned on-camera seconds", async () => {
    const store = makeProject({ maxAvatarSeconds: 40 });
    await runBeats(makeCtx(store, planLlm()).ctx);
    const face = store.beats().filter((b) => b.kind === "avatar").reduce((n, b) => n + (b.endMs - b.startMs) / 1000, 0);
    // the hook and the call to action are always on camera; everything else respects the cap
    expect(face).toBeLessThanOrEqual(40 + 10 + 10);
    expect(face).toBeGreaterThan(0);
  });

  it("skips the review when the setting is off and keeps going when the review call fails", async () => {
    const off = makeProject();
    const llmOff = planLlm();
    await runBeats(makeCtx(off, llmOff, (s) => { s.defaults.reviewCut = false; }).ctx);
    expect(llmOff.calls.some((c) => c.name === "cut_review")).toBe(false);
    expect(off.beats().some((b) => b.sourceRef.review)).toBe(false);

    const failing = makeProject();
    const base = planLlm();
    const llm = fakeLlm((call) => {
      if (call.name === "cut_review") throw new Error("review model down");
      return base.object({ ...call, schema: { parse: (x: unknown) => x } } as any).then((r) => r.object);
    });
    const { ctx, notes } = makeCtx(failing, llm);
    await runBeats(ctx);
    expect(failing.beats().length).toBeGreaterThan(20);
    expect(notes.join("\n")).toContain("The editor review failed");
  });

  it("explains itself when there is no timing or no scenes", async () => {
    const store = ProjectStore.create({ title: "Empty", titleImplicit: false, script: "x", characterId: "chef", aspect: "16:9", footageSearch: true, textOnScreen: true, approved: false });
    const { ctx } = makeCtx(store, planLlm());
    await expect(runBeats(ctx)).rejects.toThrow("There is no timing yet. Run the timing step first.");
    await expect(runReview(ctx)).rejects.toThrow("There are no scenes yet. Run the beats step first.");
  });
});

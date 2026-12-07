// Avatar and motion allocation (spec 2, section 8): which scenes put the speaker on camera and which pictures move.
import { motionClipSeconds } from "../core/openrouter.js";
import { MOTION_WINDOW_MS, OPENING_MS } from "./pace.js";
import type { AvatarPlan } from "./prices.js";
import { durMs, durS, isHookCutaway, overlapsAny, phraseMap, withRange, type PhraseLite, type Range, type Scene } from "./scene.js";

export const HOOK_WINDOW_MS = 20_000;
export const PRIORITY_MS = 3000;
export const DEFAULT_SHARE = 0.04;
export const MAX_TAKE_MS = 30_000;

export interface AllocateInput {
  beats: Scene[];
  lockedRanges: Range[];
  phrases: PhraseLite[];
  maxAvatarSeconds?: number | null;
  avatarPlan?: Pick<AvatarPlan, "usdPerSec" | "gestureUsdPerSec" | "secondsLeft"> | null;
  /** Pay-per-use avatar price, USD per second. */
  pricePerSecUsd: number;
  /** Money left after pictures and fixed costs: avatar seconds and motion clips both draw on it. */
  budgetUsd: number;
  /** Highlight share of the runtime (default 0.04). */
  share?: number;
  /** Money set aside for spread-out moving pictures (hook clip excluded). */
  motionReserveUsd?: number;
  hookMotion?: boolean;
  retentionGapSeconds?: number;
  motionUsdPerSec: number;
  /** Clip length for a scene of this many seconds; default uses the model range 4..12. */
  motionSecondsFor?: (sceneSeconds: number) => number;
  hookSeconds?: number;
  minNeedsFace?: number;
  retentionMaxSeconds?: number;
  maxHighlightSeconds?: number;
}

export interface AllocateResult {
  beats: Scene[];
  avatarSeconds: number;
  planSeconds: number;
  lockedSeconds: number;
  highlightSeconds: number;
  highlightCount: number;
  retentionCount: number;
  retentionSeconds: number;
  highlightCapSeconds: number;
  projectedAvatarUsd: number;
  animatedCount: number;
  projectedMotionUsd: number;
  hookAnimated: boolean;
  /** Pictures that could move beyond what the money carries. */
  movableLeft: number;
  capBound: boolean;
  notes: string[];
}

/** Gap between speaker returns: more face share means shorter gaps (120 s at 6% or less, never under 30 s). */
export function retentionGapFor(share: number): number {
  return Math.max(30, Math.round(120 * Math.min(1, 0.06 / Math.max(0.06, share))));
}

/** Evenly spaced picks; the opening (before 2 min) counts triple. */
export function pickMoving(c: Scene[], n: number): Scene[] {
  if (n >= c.length) return [...c];
  if (n <= 0) return [];
  const sorted = [...c].sort((a, b) => a.startMs - b.startMs);
  const opening = sorted.filter((s) => s.startMs < OPENING_MS);
  const body = sorted.filter((s) => s.startMs >= OPENING_MS);
  const o = opening.length;
  const b = body.length;
  let nOpen = o + b === 0 ? 0 : Math.round((n * o * 3) / (o * 3 + b));
  nOpen = Math.max(0, Math.min(nOpen, o, n));
  let nBody = n - nOpen;
  if (nBody > b) {
    nBody = b;
    nOpen = Math.min(o, n - nBody);
  }
  const spaced = (list: Scene[], k: number): Scene[] => {
    const out: Scene[] = [];
    for (let i = 0; i < k; i++) out.push(list[Math.floor(((i + 0.5) * list.length) / k)]);
    return out;
  };
  return [...spaced(opening, nOpen), ...spaced(body, nBody)];
}

/** Largest prefix of whole phrases lasting at most maxMs, leaving at least one phrase for the tail. */
export function headOf(s: Scene, pm: Map<number, PhraseLite>, maxMs: number): { head: Scene; tail: Scene } | null {
  if (s.toIdx <= s.fromIdx) return null;
  let k = -1;
  for (let i = s.fromIdx; i < s.toIdx; i++) {
    const p = pm.get(i);
    if (!p || p.endMs - s.startMs > maxMs) break;
    k = i;
  }
  if (k < s.fromIdx) return null;
  const head: Scene = withRange(
    {
      ...s,
      overlayIntents: undefined,
      overlayFootageKey: null,
      presenter: false,
      motion: false,
      animate: false,
      emphasis: false,
      gesture: null,
      plugStyle: undefined,
      chapter: null,
      caption: null,
      hookCutaway: false,
    },
    s.fromIdx,
    k,
    pm,
  );
  const tail: Scene = withRange({ ...s, gesture: null, hookCutaway: false }, k + 1, s.toIdx, pm);
  return { head, tail };
}

export function allocateAvatar(input: AllocateInput): AllocateResult {
  const pm = phraseMap(input.phrases);
  const price = input.pricePerSecUsd;
  const plan = input.avatarPlan ?? null;
  const planRate = plan?.usdPerSec ?? 0;
  const gestureRate = plan?.gestureUsdPerSec ?? planRate;
  const cap = input.maxAvatarSeconds && input.maxAvatarSeconds > 0 ? input.maxAvatarSeconds : Infinity;
  const budget = Math.max(0, input.budgetUsd);
  const share = input.share ?? DEFAULT_SHARE;
  const minNeedsFace = input.minNeedsFace ?? 0.8;
  const retentionMax = (input.retentionMaxSeconds ?? 5) * 1000;
  const maxHighlight = (input.maxHighlightSeconds ?? 30) * 1000;
  const motionRate = input.motionUsdPerSec;
  const motionSecondsFor = input.motionSecondsFor ?? ((sec: number) => Math.min(12, Math.max(4, Math.ceil(sec))));
  const gapAfter = (input.retentionGapSeconds ?? retentionGapFor(share)) * 1000;
  const gapOpening = Math.min(gapAfter, 45_000);
  const notes: string[] = [];

  let beats: Scene[] = input.beats.map((b) => ({ ...b, kind: b.pictureKind, avatarLocked: false, animate: false }));
  const last = beats[beats.length - 1];
  const runtimeMs = Math.max(last ? last.endMs : 0, input.phrases.length ? input.phrases[input.phrases.length - 1].endMs : 0);
  const highlightCap = (runtimeMs / 1000) * share;

  let spent = 0;
  let onCamera = 0;
  let highlightSeconds = 0;
  let highlightCount = 0;
  let retentionSeconds = 0;
  let retentionCount = 0;
  let planLeft = plan ? Math.max(0, plan.secondsLeft) : 0;
  let planSeconds = 0;
  let planUsd = 0;
  let animatedCount = 0;
  let motionUsd = 0;
  let hookAnimated = false;
  let capBound = false;

  const clipUsd = (b: Scene) => motionSecondsFor(durS(b)) * motionRate;
  const faceCost = (b: Scene, secs = durS(b)) => {
    const ps = Math.min(secs, planLeft);
    return ps * (b.gesture ? gestureRate : planRate) + (secs - ps) * price;
  };
  const affordable = (b: Scene): boolean => {
    if (onCamera + durS(b) > cap + 1e-9) {
      capBound = true;
      return false;
    }
    return spent + faceCost(b) - (b.animate ? clipUsd(b) : 0) <= budget + 1e-9;
  };
  const takeFace = (b: Scene) => {
    const secs = durS(b);
    const ps = Math.min(secs, planLeft);
    spent += faceCost(b);
    planLeft -= ps;
    planSeconds += ps;
    planUsd += ps * (b.gesture ? gestureRate : planRate);
    onCamera += secs;
    if (b.animate) {
      const c = clipUsd(b);
      spent -= c;
      motionUsd -= c;
      animatedCount--;
    }
    b.kind = "avatar";
    b.animate = false;
  };
  const animateOne = (b: Scene) => {
    const c = clipUsd(b);
    b.animate = true;
    spent += c;
    motionUsd += c;
    animatedCount++;
  };
  const wantsFace = (b: Scene) => b.needsFace >= minNeedsFace && durMs(b) <= maxHighlight;
  const priority = (b: Scene) => (b.startMs < PRIORITY_MS && !isHookCutaway(b)) || overlapsAny(b, input.lockedRanges);
  // Only pictures that start inside the motion window may move; everything later stays still or goes to the speaker.
  const movable = (b: Scene) => b.kind === "ai_image" && !!b.motion && !b.animate && b.startMs < MOTION_WINDOW_MS;

  // 1. Opening scene: the speaker, locked, charged even when over budget.
  let lockedSeconds = 0;
  if (beats.length) {
    const first = beats[0];
    first.overlayIntents = undefined;
    first.overlayFootageKey = null;
    first.speakerSide = undefined;
    first.presenter = false;
    first.hookCutaway = false;
    takeFace(first);
    first.avatarLocked = true;
    lockedSeconds = durS(first);
  }

  // 2. Priority scenes (CTA lines and the like) that want the face.
  for (const b of beats) {
    if (b.kind === "avatar" || !priority(b) || b.needsFace < minNeedsFace) continue;
    if (affordable(b)) takeFace(b);
  }

  // 3. Hook motion.
  if (input.hookMotion && motionRate > 0) {
    const cands = beats.filter((b) => movable(b) && b.startMs < HOOK_WINDOW_MS);
    const pick = cands.find((b) => !wantsFace(b)) ?? cands[0];
    if (pick && spent + clipUsd(pick) <= budget + 1e-9) {
      animateOne(pick);
      hookAnimated = true;
    }
  }

  // 4 and 7. Spread motion: the largest n whose evenly spread set still fits the room.
  const spread = (moneyUsd: number, keep: (b: Scene) => boolean) => {
    if (!(motionRate > 0)) return;
    const cands = beats.filter((b) => movable(b) && !keep(b));
    const room = Math.min(moneyUsd, budget - spent);
    if (room <= 0 || !cands.length) return;
    let best: Scene[] = [];
    for (let n = 1; n <= cands.length; n++) {
      const set = pickMoving(cands, n);
      const cost = set.reduce((s, b) => s + clipUsd(b), 0);
      if (cost <= room + 1e-9) best = set;
    }
    for (const b of best) animateOne(b);
  };
  const reserve = input.motionReserveUsd ?? 0;
  spread(reserve, wantsFace);

  // Windows for retention and turns.
  const windowKey = (t: number) => (t < OPENING_MS ? Math.floor(t / gapOpening) : 1_000_000 + Math.floor((t - OPENING_MS) / gapAfter));
  const windows: { key: number; start: number; end: number }[] = [];
  for (let k = 0; k * gapOpening < Math.min(OPENING_MS, runtimeMs); k++)
    windows.push({ key: k, start: k * gapOpening, end: Math.min(OPENING_MS, (k + 1) * gapOpening) });
  for (let k = 0; OPENING_MS + k * gapAfter < runtimeMs; k++)
    windows.push({ key: 1_000_000 + k, start: OPENING_MS + k * gapAfter, end: OPENING_MS + (k + 1) * gapAfter });

  // 5. Retention returns: a short face return in every window that has no speaker at all.
  for (const w of windows) {
    if (beats.some((b) => b.kind === "avatar" && b.startMs < w.end && b.endMs > w.start)) continue;
    const cands = beats
      .filter((b) => b.kind !== "avatar" && !isHookCutaway(b) && b.needsFace >= 0.4 && b.startMs >= w.start && b.startMs < w.end)
      .sort((a, b) => b.needsFace - a.needsFace || durMs(a) - durMs(b));
    for (const c of cands) {
      let head: Scene;
      let tail: Scene | null = null;
      if (durMs(c) <= retentionMax) head = c;
      else {
        const cut = headOf(c, pm, retentionMax);
        if (!cut) continue;
        head = cut.head;
        tail = cut.tail;
      }
      const secs = durS(head);
      if (highlightSeconds + retentionSeconds + secs > highlightCap + 1e-9) continue;
      // Net money of the swap: the face, minus the old clip, plus a clip for the tail if it stays animated.
      if (onCamera + secs > cap + 1e-9) {
        capBound = true;
        continue;
      }
      const tailClip = c.animate && tail ? clipUsd(tail) : 0;
      if (spent + faceCost(head) - (c.animate ? clipUsd(c) : 0) + tailClip > budget + 1e-9) continue;
      if (tail) {
        // Refund the whole-scene clip, take the face on the head, then re-animate the tail.
        const i = beats.indexOf(c);
        const wasAnimated = c.animate;
        if (wasAnimated) {
          const cu = clipUsd(c);
          spent -= cu;
          motionUsd -= cu;
          animatedCount--;
        }
        head.animate = false;
        tail.animate = false;
        beats.splice(i, 1, head, tail);
        takeFace(head);
        if (wasAnimated) animateOne(tail);
      } else {
        takeFace(head);
      }
      retentionCount++;
      retentionSeconds += secs;
      break;
    }
  }

  // 6. Highlights in turns: every window gets its best line before any window gets a second one.
  const turns = (): Scene[] => {
    const byWindow = new Map<number, Scene[]>();
    for (const b of beats) {
      if (b.kind === "avatar" || !wantsFace(b)) continue;
      const k = windowKey((b.startMs + b.endMs) / 2);
      (byWindow.get(k) ?? byWindow.set(k, []).get(k)!).push(b);
    }
    const ranked: { round: number; key: number; b: Scene }[] = [];
    for (const [key, list] of byWindow) {
      list.sort((a, b) => b.needsFace - a.needsFace || a.startMs - b.startMs);
      list.forEach((b, round) => ranked.push({ round, key, b }));
    }
    ranked.sort((a, b) => a.round - b.round || a.key - b.key);
    return ranked.map((r) => r.b);
  };
  const order = turns();
  for (const b of order) {
    if (b.kind === "avatar") continue;
    const secs = durS(b);
    if (highlightSeconds + retentionSeconds + secs > highlightCap + 1e-9) continue;
    if (!affordable(b)) continue;
    takeFace(b);
    highlightSeconds += secs;
    highlightCount++;
  }

  // 7. Spend what is left on more moving pictures.
  spread(Infinity, () => false);

  // 8. Leftover face: only the budget and the user's cap limit it now.
  if (share > 0) {
    for (const b of order) {
      if (b.kind === "avatar" || b.animate) continue;
      if (affordable(b)) {
        takeFace(b);
        highlightSeconds += durS(b);
        highlightCount++;
      }
    }
  }

  const movableLeft = beats.filter((b) => movable(b)).length;
  if (input.hookMotion && !hookAnimated) notes.push("no picture moves in the first 20 s");
  if (movableLeft > 0) notes.push(`${movableLeft} more pictures could move, the budget carries ${animatedCount}`);
  if (capBound && Number.isFinite(cap)) notes.push(`your ${cap} s on-camera cap is limiting how much of the speaker is shown`);

  return {
    beats,
    avatarSeconds: onCamera,
    planSeconds,
    lockedSeconds,
    highlightSeconds,
    highlightCount,
    retentionCount,
    retentionSeconds,
    highlightCapSeconds: highlightCap,
    projectedAvatarUsd: planUsd + Math.max(0, onCamera - planSeconds) * price,
    animatedCount,
    projectedMotionUsd: motionUsd,
    hookAnimated,
    movableLeft,
    capBound,
    notes,
  };
}

/** Convenience used by the step: clip seconds for a model. */
export const motionSecondsForModel = (model: string) => (sceneSeconds: number) => motionClipSeconds(model, sceneSeconds);

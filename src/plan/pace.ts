// How many scenes the money buys (spec 2, section 4), plus the per-chunk pace hints sent to the planner.
import type { Sentence } from "../core/types.js";
import type { AvatarPlan } from "./prices.js";

export const OPENING_MS = 120_000;
export const OPENING_MS_PER_BEAT = 4000;
export const BODY_MS_PER_BEAT = 12_000;
export const PHRASE_MS = 3500;
export const MIN_BEATS = 6;
export const AVATAR_SHARE = 0.6;
export const EXTRA_PICTURE_SHARE = 0.3;
export const BASE_AVATAR_SHARE = 0.06;
/** AI-animated pictures only start inside this opening stretch; later pictures stay still. */
export const MOTION_WINDOW_MS = 45_000;

/** One scene per 4 s in the opening, one per 12 s afterwards, never fewer than MIN_BEATS. */
export function naturalBeats(runtimeMs: number): number {
  const opening = Math.min(runtimeMs, OPENING_MS) / OPENING_MS_PER_BEAT;
  const body = Math.max(0, runtimeMs - OPENING_MS) / BODY_MS_PER_BEAT;
  return Math.max(MIN_BEATS, Math.round(opening + body));
}

/** Pictures expected to start inside the motion window, at the opening's cutting pace. */
export function motionWindowBeats(runtimeMs: number): number {
  return Math.round(Math.min(runtimeMs, MOTION_WINDOW_MS) / OPENING_MS_PER_BEAT);
}

export function typicalSceneSeconds(runtimeMs: number): number {
  return runtimeMs / 1000 / naturalBeats(runtimeMs);
}

/** Never more scenes than phrases (and never fewer than the natural count). */
export function maxBeats(runtimeMs: number, phraseCount: number): number {
  return Math.max(naturalBeats(runtimeMs), phraseCount > 0 ? phraseCount : Math.round(runtimeMs / PHRASE_MS));
}

export interface PacePrices {
  pictureUsd: number;
  avatarSecUsd: number;
  /** Includes the footage-search fee when footage search is on. */
  overheadUsd: number;
  motionClipUsd?: number;
  hookClipUsd?: number;
  avatarPlan?: Pick<AvatarPlan, "usdPerSec" | "secondsLeft"> | null;
}

export interface PacePlan {
  runtimeMs: number;
  budgetUsd: number;
  lockedAvatarSeconds: number;
  affordableBeats: number;
  naturalBeats: number;
  maxBeats: number;
  targetBeats: number;
  /** Moving pictures overall, hook clip included. */
  animatedTarget: number;
  spreadTarget: number;
  hookMotion: boolean;
  /** Clip money the budget had room for but the motion window turned down; it is left unspent. */
  motionFreedUsd: number;
  animatedReserve: number;
  faceSeconds: number;
  maxAvatarSeconds: number | null;
  sentenceCount: number;
  clipUsd: number;
  hookClipUsd: number;
  projected: { avatarUsd: number; faceUsd: number; picturesUsd: number; motionUsd: number; overheadUsd: number; totalUsd: number };
  budgetLimited: boolean;
  notes: string[];
}

export function planPace(
  runtimeMs: number,
  budgetUsd: number,
  lockedAvatarSeconds: number,
  phraseCount: number,
  maxAvatarSeconds: number | null | undefined,
  prices: PacePrices,
): PacePlan {
  const runtimeS = runtimeMs / 1000;
  const natural = naturalBeats(runtimeMs);
  const maxB = maxBeats(runtimeMs, phraseCount);
  const plan = prices.avatarPlan ?? null;
  const planRate = plan ? plan.usdPerSec : 0;
  const planSecondsAll = plan ? Math.max(0, plan.secondsLeft) : 0;
  const locked = lockedAvatarSeconds;
  const planSeconds = Math.min(locked, planSecondsAll);
  const avatarUsd = planSeconds * planRate + (locked - planSeconds) * prices.avatarSecUsd;
  const pictureUsd = Math.max(0.001, prices.pictureUsd);
  const clipUsd = prices.motionClipUsd || 0;
  const hookClipUsd = prices.hookClipUsd || 0;
  const overhead = prices.overheadUsd;
  const notes: string[] = [];

  const hookMotion = hookClipUsd > 0 && budgetUsd - overhead - avatarUsd - hookClipUsd >= 6 * pictureUsd;
  const room = Math.max(0, budgetUsd - overhead - avatarUsd - (hookMotion ? hookClipUsd : 0));
  const planLeft = Math.max(0, planSecondsAll - planSeconds);
  const cap = maxAvatarSeconds && maxAvatarSeconds > 0 ? maxAvatarSeconds : Infinity;
  const faceCap = Math.max(0, Math.min(runtimeS, cap) - locked);

  // Seconds of extra face time `usd` buys: plan seconds first, then pay-per-use, clamped to the cap.
  const secondsFor = (usd: number): number => {
    if (usd <= 0) return 0;
    const planUsd = planLeft * planRate;
    let s: number;
    if (planLeft > 0 && usd <= planUsd) s = planRate > 0 ? usd / planRate : planLeft;
    else s = planLeft + (usd - planUsd) / prices.avatarSecUsd;
    return Math.min(faceCap, Math.max(0, s));
  };
  const costOf = (seconds: number): number => {
    const ps = Math.min(seconds, planLeft);
    return ps * planRate + Math.max(0, seconds - ps) * prices.avatarSecUsd;
  };

  const visuals = room - costOf(secondsFor(room * AVATAR_SHARE));
  const affordable = Math.max(MIN_BEATS, Math.floor(visuals / pictureUsd));
  const baseBeats = Math.min(affordable, natural);
  const spare = Math.max(0, visuals - baseBeats * pictureUsd);
  const extraBeats = Math.max(0, Math.min(maxB - baseBeats, Math.floor((spare * EXTRA_PICTURE_SHARE) / pictureUsd)));
  const targetBeats = baseBeats + extraBeats;
  const affordableClips = clipUsd > 0 ? Math.min(targetBeats, Math.max(0, Math.floor((spare - extraBeats * pictureUsd + 1e-9) / clipUsd))) : 0;
  const spreadTarget = Math.min(affordableClips, Math.max(0, motionWindowBeats(runtimeMs) - (hookMotion ? 1 : 0)));
  const animatedTarget = spreadTarget + (hookMotion ? 1 : 0);
  const motionUsd = spreadTarget * clipUsd + (hookMotion ? hookClipUsd : 0);
  const motionFreedUsd = (affordableClips - spreadTarget) * clipUsd;
  const picturesUsd = targetBeats * pictureUsd;
  // The freed clip money still counts as spent here, so it does not turn into extra speaker time.
  const faceSeconds = secondsFor(Math.max(0, room - Math.min(visuals, (baseBeats + extraBeats) * pictureUsd + motionUsd + motionFreedUsd)));
  const faceUsd = costOf(faceSeconds);

  notes.push(hookMotion ? "the hook gets a moving picture" : "no moving picture in the hook (not enough budget or no motion price)");
  notes.push(
    `budget $${budgetUsd.toFixed(2)}: pictures ${targetBeats} ($${picturesUsd.toFixed(2)}), moving ${animatedTarget} ($${motionUsd.toFixed(2)}), ` +
      `speaker ${Math.round(locked + faceSeconds)} s ($${(avatarUsd + faceUsd).toFixed(2)}), fixed costs $${overhead.toFixed(2)}`,
  );
  if (avatarUsd + overhead > budgetUsd) notes.push("hook and CTAs alone exceed the budget; slowest pace");
  if (motionFreedUsd > 0) notes.push(`moving pictures stop after the first ${MOTION_WINDOW_MS / 1000} s; $${motionFreedUsd.toFixed(2)} of clip money is left unspent`);

  return {
    runtimeMs,
    budgetUsd,
    lockedAvatarSeconds: locked,
    affordableBeats: affordable,
    naturalBeats: natural,
    maxBeats: maxB,
    targetBeats,
    animatedTarget,
    spreadTarget,
    hookMotion,
    motionFreedUsd,
    animatedReserve: animatedTarget,
    faceSeconds,
    maxAvatarSeconds: maxAvatarSeconds && maxAvatarSeconds > 0 ? maxAvatarSeconds : null,
    sentenceCount: phraseCount,
    clipUsd,
    hookClipUsd,
    projected: { avatarUsd, faceUsd, picturesUsd, motionUsd, overheadUsd: overhead, totalUsd: avatarUsd + faceUsd + picturesUsd + motionUsd + overhead },
    budgetLimited: affordable < natural,
    notes,
  };
}

/** A phrase starting inside the opening weighs 3, any other 1. */
export const phraseWeight = (p: Pick<Sentence, "startMs">): number => (p.startMs < OPENING_MS ? 3 : 1);

export interface HintOptions {
  /** Longest clip the motion model makes, seconds. */
  motionMaxSeconds: number;
  /** True for the chunk holding the opening phrase. */
  isFirstChunk: boolean;
}

/** Pace hints for one chunk, in plain prose for the planner prompt. */
export function paceHints(pace: PacePlan, all: Pick<Sentence, "startMs">[], chunk: Pick<Sentence, "startMs">[], opts: HintOptions): string {
  const totalW = all.reduce((s, p) => s + phraseWeight(p), 0) || 1;
  const chunkW = chunk.reduce((s, p) => s + phraseWeight(p), 0);
  const part = (n: number) => Math.round((n * chunkW) / totalW);
  const lines: string[] = [];

  const pics = Math.max(1, part(pace.targetBeats));
  let l = `Pictures: about ${pace.targetBeats} scenes for the whole video, so about ${pics} for this stretch.`;
  if (pace.budgetLimited) l += " The budget, not the content, is the limit here: merge neighbouring ideas into longer scenes.";
  else if (pace.targetBeats > pace.naturalBeats) l += " The budget invites a richer cut than the content strictly needs: use short scenes wherever the words allow.";
  if (opts.isFirstChunk) l += " The opening minutes get the densest cutting.";
  lines.push(l);

  const windowS = MOTION_WINDOW_MS / 1000;
  if (opts.isFirstChunk && pace.animatedTarget > 0) {
    lines.push(
      `Moving pictures: about ${pace.animatedTarget}, all in the first ${windowS} s (set motion true only on pictures that start before ${windowS} s, best candidates first). ` +
        `A moving picture runs its whole scene as one clip of up to ${opts.motionMaxSeconds} s, so give those scenes a length the clip can cover.`,
    );
  } else {
    lines.push(`Moving pictures: none ${opts.isFirstChunk ? "in this video" : "in this stretch"}; leave motion false.${opts.isFirstChunk ? "" : ` Only the first ${windowS} s of the video gets moving pictures.`}`);
  }
  if (pace.hookMotion && opts.isFirstChunk)
    lines.push("Hook: make the first picture after the opening phrase a 3-4 second moving ai_image (motion true, hookCutaway true); it is paid for separately.");

  if (pace.faceSeconds < 1) {
    lines.push("Speaker on camera: the opening phrase and the product plug only. Score needsFace low everywhere else.");
  } else {
    lines.push(
      `Speaker on camera: the budget carries about ${Math.round(pace.faceSeconds)} s of speaker overall, about ${Math.max(1, part(pace.faceSeconds))} s for this stretch. ` +
        "Give needsFace 0.8 or more only to the lines that really need the face, each take at most 30 s.",
    );
  }
  if (pace.maxAvatarSeconds) lines.push(`The creator capped speaker time at ${pace.maxAvatarSeconds} s in total, so score needsFace strictly.`);
  return lines.join("\n");
}

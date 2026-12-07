// Unit prices, the HeyGen plan table and cut cost estimates (spec 2, sections 3 and 7).
import type { Settings } from "../core/settings.js";

export const HEYGEN_PLANS: { name: string; usdPerMonth: number; credits: number }[] = [
  { name: "free", usdPerMonth: 0, credits: 0 },
  { name: "creator", usdPerMonth: 29, credits: 600 },
  { name: "pro", usdPerMonth: 49, credits: 1000 },
  { name: "business", usdPerMonth: 149, credits: 1500 },
];
export const HEYGEN_AVATAR_CREDITS_PER_MINUTE = 16;
export const HEYGEN_MOTION_PROMPT_CREDITS_PER_MINUTE = 40;
export const LLM_USD_PER_PICTURE = 0.001;
export const LLM_OVERHEAD_USD = 0.05;
export const FOOTAGE_SEARCH_USD = 0.27;

export interface AvatarPlan {
  name: string;
  usdPerSec: number;
  /** Plan-second price of a scene that carries a gesture brief. */
  gestureUsdPerSec: number;
  secondsLeft: number;
  secondsHeld: number;
}

export interface HeygenAccount {
  plan: string;
  creditsLeft: number;
}

export interface Prices {
  pictureUsd: number;
  overheadUsd: number;
  footageUsd: number;
  motionUsdPerSec: number;
  avatarPayUsdPerSec: number;
  avatarPlan: AvatarPlan | null;
}

/** "On an LLM plan" means a subscription link (Claude Code or Codex) is switched on. */
export function onLlmPlan(settings: Settings): boolean {
  return !!(settings.claude?.enabled || settings.codex?.enabled);
}

export function avatarPlan(heygen: Settings["heygen"], account: HeygenAccount | null): AvatarPlan | null {
  if (!heygen.enabled || !account) return null;
  const name = String(account.plan ?? "").toLowerCase();
  const plan = HEYGEN_PLANS.find((p) => name.includes(p.name));
  if (!plan || plan.usdPerMonth <= 0) return null;
  const motion = heygen.motionPrompt === "never" ? 0 : heygen.motionCreditsPerMinute;
  const perMinute = heygen.creditsPerMinute + (heygen.motionPrompt === "always" ? motion : 0);
  if (perMinute <= 0) return null;
  const secondsHeld = (plan.credits / perMinute) * 60;
  if (secondsHeld <= 0) return null;
  const usdPerSec = plan.usdPerMonth / secondsHeld;
  const gestureUsdPerSec = heygen.motionPrompt === "always" ? usdPerSec : (usdPerSec * (perMinute + motion)) / perMinute;
  return { name: plan.name, usdPerSec, gestureUsdPerSec, secondsLeft: (Math.max(0, account.creditsLeft) / perMinute) * 60, secondsHeld };
}

export function prices(settings: Settings, conn: { llmPlan?: boolean; heygen?: HeygenAccount | null } = {}): Prices {
  const llmPlan = conn.llmPlan ?? onLlmPlan(settings);
  return {
    pictureUsd: settings.prices.imageUsd + (llmPlan ? 0 : LLM_USD_PER_PICTURE),
    overheadUsd: settings.prices.voiceUsd + (llmPlan ? 0 : LLM_OVERHEAD_USD),
    footageUsd: FOOTAGE_SEARCH_USD,
    motionUsdPerSec: settings.prices.motionUsdPerSec,
    avatarPayUsdPerSec: settings.prices.avatarUsdPerSec,
    avatarPlan: avatarPlan(settings.heygen, conn.heygen ?? null),
  };
}

/** Ask the avatar module for the HeyGen account. It may not exist yet, so any failure means "no plan". */
export async function loadHeygenAccount(): Promise<HeygenAccount | null> {
  try {
    const spec = "../avatar/heygen.js";
    const mod = (await import(spec)) as Record<string, unknown>;
    const fn = mod.getHeygenAccount;
    if (typeof fn !== "function") return null;
    const acc = (await (fn as () => Promise<HeygenAccount | null>)()) ?? null;
    return acc && typeof acc.plan === "string" ? acc : null;
  } catch {
    return null;
  }
}

/** Plan seconds are used first (rate usdPerSec); the remainder is pay-per-use. */
export function avatarCost(p: Prices, seconds: number, alreadyUsed = 0): number {
  const planLeft = Math.max(0, (p.avatarPlan?.secondsLeft ?? 0) - alreadyUsed);
  const planSecs = p.avatarPlan ? Math.min(seconds, planLeft) : 0;
  return planSecs * (p.avatarPlan?.usdPerSec ?? 0) + (seconds - planSecs) * p.avatarPayUsdPerSec;
}

export interface CutShape {
  avatarSeconds: number;
  pictures: number;
  movingPictures: number;
}
export const TYPICAL_CUT: CutShape = { avatarSeconds: 90, pictures: 60, movingPictures: 8 };

export function costOfCut(p: Prices, cut: CutShape, clipSeconds = 5): number {
  return avatarCost(p, cut.avatarSeconds) + cut.pictures * p.pictureUsd + cut.movingPictures * clipSeconds * p.motionUsdPerSec + p.overheadUsd + p.footageUsd;
}

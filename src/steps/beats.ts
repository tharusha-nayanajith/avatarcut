// The beats step: the editor. Decides the cut list, who is on camera, which pictures move, and projects the cost.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { projectBudgetUsd } from "../core/budget.js";
import { loadFootageMoments } from "../core/catalog.js";
import { motionClipSeconds, motionRange } from "../core/openrouter.js";
import { MIN_BUDGET_PER_MINUTE, SettingsSchema } from "../core/settings.js";
import { LAYOUT } from "../core/paths.js";
import { newId, nowIso, writeJson } from "../core/store.js";
import type { Assigned, Beat, CtaSlot, FootageMoment, SourceRef } from "../core/types.js";
import { UserAbortError } from "../llm/types.js";
import { allocateAvatar, motionSecondsForModel } from "../plan/allocate.js";
import { planPace, typicalSceneSeconds } from "../plan/pace.js";
import { feedbackToKnobs, highlightShare, NEUTRAL_KNOBS, planBeats, storyPass, type ChunkCache } from "../plan/planner.js";
import {
  applySearchOff,
  assignRooms,
  ctaRangesFor,
  enforceBeatCount,
  fastHook,
  isLocked,
  lockedRangesFor,
  mergeAdjacentAvatar,
  onlyFirstGesture,
  openingRange,
  plugRangesFor,
  productGuard,
  splitAtRanges,
  uniqueFootageKeys,
} from "../plan/post.js";
import { loadHeygenAccount, onLlmPlan, prices } from "../plan/prices.js";
import { applyReview, MIN_SCENES_FOR_REVIEW, reviewCut, reviewLines } from "../plan/review.js";
import { overlapsAny, type PhraseLite, type Range, type Scene } from "../plan/scene.js";

const OWN_POLL_MS = 2000;
const OWN_WAIT_MS = 3 * 60_000;
const ANALYSING_FOR_MS = 10 * 60_000;

type OwnMoment = Omit<FootageMoment, "key">;

/** Finished planning work of a run that stopped part way. Removed once the step completes. */
export const PLAN_CACHE_DIR = `${LAYOUT.beatsDir}/plan-cache`;

/** Saves model answers of the beats step, so a rerun after a failure reuses what was already planned. */
export function planCache(store: StepContext["store"]): ChunkCache & { remember<T>(name: string, key: unknown, make: () => Promise<T>): Promise<T>; clear(): void } {
  const file = (name: string) => store.path(`${PLAN_CACHE_DIR}/${name}.json`);
  const read = <T>(name: string): T | null => {
    try {
      return existsSync(file(name)) ? (JSON.parse(readFileSync(file(name), "utf8")) as T) : null;
    } catch {
      return null;
    }
  };
  const write = (name: string, value: unknown) => {
    store.ensureDir(PLAN_CACHE_DIR);
    writeJson(file(name), value);
  };
  return {
    get: (key) => read<Scene[]>(`chunk-${key}`),
    set: (key, scenes) => write(`chunk-${key}`, scenes),
    async remember<T>(name: string, key: unknown, make: () => Promise<T>): Promise<T> {
      const hash = createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 24);
      const hit = read<{ hash: string; value: T }>(name);
      if (hit && hit.hash === hash) return hit.value;
      const value = await make();
      write(name, { hash, value });
      return value;
    },
    clear: () => rmSync(store.path(PLAN_CACHE_DIR), { recursive: true, force: true }),
  };
}

/** Read the creator's own-media index defensively; the format belongs to another module. */
export function readOwnMedia(store: { path(rel: string): string }): { moments: OwnMoment[]; analysing: number } {
  const file = store.path(`${LAYOUT.mediaDir}/media.json`);
  const moments: OwnMoment[] = [];
  let analysing = 0;
  if (!existsSync(file)) return { moments, analysing };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { moments, analysing };
  }
  const items: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { items?: unknown[] })?.items) ? (raw as { items: unknown[] }).items : [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const o = it as Record<string, unknown>;
    if (o.status === "analysing") {
      const stamp = typeof o.addedAt === "string" ? o.addedAt : typeof o.createdAt === "string" ? o.createdAt : "";
      const added = Date.parse(stamp);
      if (Number.isNaN(added) || Date.now() - added < ANALYSING_FOR_MS) analysing++;
      continue;
    }
    const id = String(o.id ?? o.name ?? "");
    if (!id) continue;
    const path = typeof o.path === "string" ? o.path : undefined;
    const name = String(o.name ?? o.title ?? id);
    const list = Array.isArray(o.moments) ? (o.moments as Record<string, unknown>[]) : [];
    const base = { videoId: `own:${id}`, title: `your ${name}`, channel: "your own footage", ...(path ? { path } : {}) };
    if (!list.length) {
      moments.push({ ...base, startS: 0, endS: 6, onScreen: String(o.description ?? name) });
      continue;
    }
    for (const m of list) {
      const startS = Number(m.startS ?? m.start ?? 0);
      const endS = Number(m.endS ?? m.end ?? startS + 6);
      moments.push({ ...base, startS, endS, onScreen: String(m.onScreen ?? m.description ?? name) });
    }
  }
  return { moments, analysing };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

const assignedOf = (m: FootageMoment | undefined): Assigned | undefined =>
  m ? { videoId: m.videoId, title: m.title, channel: m.channel, startS: m.startS, endS: m.endS, onScreen: m.onScreen, ...(m.path ? { path: m.path } : {}) } : undefined;

export interface ToBeatsInput {
  scenes: Scene[];
  footage: FootageMoment[];
  peopleIds: string[];
  plugRanges: Range[];
  hasProduct: boolean;
  productPlugStyle?: "card" | "corner" | "poster";
  at?: string;
}

/** Convert working scenes into persisted rows (status pending). */
export function toBeats(i: ToBeatsInput): Beat[] {
  const at = i.at ?? nowIso();
  const byKey = new Map(i.footage.map((m) => [m.key, m]));
  return i.scenes.map((s, idx) => {
    const ref: SourceRef = { fromIdx: s.fromIdx, toIdx: s.toIdx, pictureKind: s.pictureKind };
    const avatar = s.kind === "avatar";
    if (s.showsSpeaker) ref.showsSpeaker = true;
    if (s.searchQuery) ref.searchQuery = s.searchQuery;
    const people = (s.people ?? []).map((k) => i.peopleIds[k - 1]).filter((x): x is string => !!x);
    if (people.length && !avatar) ref.people = people;
    if (s.animate && !avatar) ref.animate = true;
    if (avatar) {
      const intents = s.overlayIntents ?? [];
      const footage = assignedOf(s.overlayFootageKey != null ? byKey.get(s.overlayFootageKey) : undefined);
      if (intents.length || footage) {
        ref.overlay = { intent: intents[0] ?? footage?.title ?? "", intents, kind: footage ? "image_search" : "ai_image", searchQuery: null, ...(footage ? { footage } : {}) };
        if (s.presenter) ref.presenter = true;
        if (s.speakerSide) ref.speakerSide = s.speakerSide;
      }
      if (s.emphasis) ref.emphasis = true;
      if (s.gesture) ref.gesture = s.gesture;
    } else {
      const a = assignedOf(s.footageKey != null ? byKey.get(s.footageKey) : undefined);
      if (a) ref.assigned = a;
      if (s.webLook && s.pictureKind === "image_search") ref.webLook = s.webLook;
      if (s.move) ref.move = s.move;
      if (s.side) ref.side = s.side;
      if (s.shot && s.pictureKind === "ai_image") ref.shot = s.shot;
    }
    if (i.hasProduct && overlapsAny(s, i.plugRanges)) {
      ref.plug = true;
      ref.plugStyle = s.plugStyle ?? i.productPlugStyle ?? "card";
    }
    if (s.chapter) ref.chapter = s.chapter;
    if (s.caption) ref.caption = s.caption;
    if (s.pace) ref.pace = s.pace;
    if (s.review) ref.review = s.review;
    if (s.hookCutaway && !avatar) ref.hookCutaway = true;
    return {
      id: newId("b"),
      idx,
      startMs: s.startMs,
      endMs: s.endMs,
      text: s.text,
      intent: s.intent,
      kind: s.kind,
      needsFace: s.needsFace,
      avatarLocked: s.avatarLocked,
      styleId: null,
      settingId: avatar ? (s.settingId ?? null) : null,
      shotPath: null,
      overlayPath: null,
      sourceType: null,
      sourceRef: ref,
      assetPath: null,
      status: "pending",
      error: null,
      createdAt: at,
      updatedAt: at,
    };
  });
}

/** Clear every slot's back-link, then link each resolved slot to the scene that holds its first phrase. */
export function linkSlots(slots: CtaSlot[], beats: Beat[]): CtaSlot[] {
  return slots.map((s) => {
    const out: CtaSlot = { ...s, beatId: null };
    if (s.fromSentenceIdx != null) {
      const idx = s.fromSentenceIdx;
      const b = beats.find((x) => (x.sourceRef.fromIdx ?? 0) <= idx && (x.sourceRef.toIdx ?? 0) >= idx);
      out.beatId = b?.id ?? null;
    }
    return out;
  });
}

const usd = (v: number) => `$${v.toFixed(2)}`;

export async function runBeats(ctx: StepContext): Promise<void> {
  const { store, llm, signal } = ctx;
  // Nested sections can arrive as bare {} (zod fills defaults only one level down); parsing again fills them.
  const settings = SettingsSchema.parse(ctx.settings);
  const project = store.project();
  const timing = store.timing();
  if (!timing || !timing.sentences.length) throw new StepError("There is no timing yet. Run the timing step first.");
  const character = store.character();
  const slots = store.ctaSlots();
  const phrases: PhraseLite[] = timing.sentences.map((s) => ({
    idx: s.idx,
    text: s.text,
    startMs: s.startMs,
    endMs: s.endMs,
    words: s.words?.map((w) => ({ text: w.text, startMs: w.startMs, endMs: w.endMs })),
  }));
  const runtimeMs = phrases[phrases.length - 1].endMs;
  const footageSearch = project.footageSearch !== false;
  const textOnScreen = project.textOnScreen !== false;
  const abortCheck = () => {
    if (signal.aborted) throw new UserAbortError();
  };

  // Reviewer feedback becomes planning knobs.
  const cache = planCache(store);
  const hasFeedback = !!project.reviewFeedback?.trim();
  const knobs = hasFeedback
    ? await cache.remember("knobs", { feedback: project.reviewFeedback, footageSearch }, () => feedbackToKnobs(llm, project.reviewFeedback, footageSearch, signal))
    : NEUTRAL_KNOBS;
  if (hasFeedback) ctx.note(`Reviewer note understood: ${knobs.summary || "no change to the plan"}.`);

  // Prices, locked time, budget and pace.
  const heygen = settings.heygen.enabled ? await loadHeygenAccount() : null;
  const p = prices(settings, { llmPlan: onLlmPlan(settings), heygen });
  const model = settings.motionProvider === "muse" ? "muse/video" : settings.models.motion;
  const motionRate = p.motionUsdPerSec || p.avatarPayUsdPerSec;
  const motionClipUsd = motionRate * motionClipSeconds(model, typicalSceneSeconds(runtimeMs));
  const hookClipUsd = motionRate * motionClipSeconds(model, 4);
  const overheadUsd = p.overheadUsd + (footageSearch ? p.footageUsd : 0);

  const opening = openingRange(phrases);
  const lockedRanges = lockedRangesFor(slots, phrases);
  const ctaRanges = ctaRangesFor(slots);
  const plugRanges = plugRangesFor(slots, phrases);
  const lockedIdx = new Set<number>();
  for (const r of [...(opening ? [opening] : []), ...lockedRanges]) for (let k = r.fromIdx; k <= r.toIdx; k++) lockedIdx.add(k);
  const lockedMs = phrases.filter((x) => lockedIdx.has(x.idx)).reduce((n, x) => n + (x.endMs - x.startMs), 0);

  let budgetUsd = projectBudgetUsd(project, timing, settings);
  if (budgetUsd == null) {
    budgetUsd = Math.max(MIN_BUDGET_PER_MINUTE, settings.defaults.budgetPerMinuteUsd) * (runtimeMs / 60000);
    ctx.note(`No budget set; planning for ${usd(budgetUsd)} (the default per-minute budget).`);
  }
  const maxAvatarSeconds = project.maxAvatarSeconds && project.maxAvatarSeconds > 0 ? project.maxAvatarSeconds : null;
  const pace = planPace(runtimeMs, budgetUsd, lockedMs / 1000, phrases.length, maxAvatarSeconds, {
    pictureUsd: p.pictureUsd,
    avatarSecUsd: p.avatarPayUsdPerSec,
    overheadUsd,
    motionClipUsd,
    hookClipUsd,
    avatarPlan: p.avatarPlan,
  });
  for (const n of pace.notes) ctx.note(n);
  abortCheck();

  // Wait for the creator's own media to be read.
  let own = readOwnMedia(store);
  if (own.analysing > 0) {
    ctx.note(`Waiting for ${own.analysing} of your media files to be read...`);
    const t0 = Date.now();
    while (own.analysing > 0 && Date.now() - t0 < OWN_WAIT_MS && !signal.aborted) {
      await sleep(OWN_POLL_MS, signal);
      own = readOwnMedia(store);
    }
    abortCheck();
    if (own.analysing > 0) ctx.note("Some of your media was still being read; planning without it.");
  }

  // Footage list and plug ranges.
  const product = project.product ?? null;
  const productMoments: OwnMoment[] = [];
  if (product?.imagePath)
    productMoments.push({
      videoId: "product:main",
      title: `${product.title} product picture`,
      channel: "the product's own footage",
      startS: 0,
      endS: 6,
      onScreen: `a real picture of ${product.title}`,
      path: store.path(product.imagePath),
    });
  const footage = loadFootageMoments(store, [...own.moments, ...productMoments]);
  ctx.note(`${footage.length} real footage moments to choose from${own.moments.length ? ` (${own.moments.length} from your own media)` : ""}.`);

  // Story pass.
  const { story } = await cache.remember("story", phrases, () => storyPass(llm, phrases, signal));
  store.ensureDir(LAYOUT.beatsDir);
  writeJson(store.path(`${LAYOUT.beatsDir}/story.json`), { story });
  ctx.note(story ? "Story understood." : "No story summary; planning without one.");
  abortCheck();

  // Planning.
  const people = character.people.filter((x) => x.picturePath && x.name);
  const range = motionRange(model);
  const aud = character.persona.audience;
  const planned = await planBeats(
    llm,
    {
      niche: character.description,
      story,
      script: project.scriptSpoken || project.script,
      audience: typeof aud === "string" ? aud : "",
      people: people.map((x, k) => ({ key: k + 1, name: x.name, relationship: x.relationship })),
      product: product ? { title: product.title, hasPicture: !!product.imagePath } : null,
      plug: plugRanges.length ? { range: plugRanges[0], style: product?.plugStyle } : null,
      footage,
      feedback: project.reviewFeedback ?? null,
      knobs,
      footageSearch,
      textOnScreen,
      portrait: project.aspect === "9:16",
      pace,
      all: phrases,
      motionMaxSeconds: range.max,
    },
    phrases,
    { signal, onChunk: (d, t) => ctx.progress(d, t), cache },
  );
  let scenes = planned.scenes;
  ctx.note(`Planned ${scenes.length} scenes${planned.fallbackChunks ? ` (${planned.fallbackChunks} stretch(es) fell back to one picture per phrase)` : ""}.`);

  // Post-processing, in the specified order.
  const guard = productGuard(scenes, footage, plugRanges, product?.title ?? null);
  scenes = guard.scenes;
  if (guard.stripped) ctx.note(`Removed product footage from ${guard.stripped} scene(s) that are not about the product.`);
  const uniq = uniqueFootageKeys(scenes, footage);
  scenes = uniq.scenes;
  if (uniq.ownUsed) ctx.note(`${uniq.ownUsed} of your own clips made it into the cut.`);
  scenes = applySearchOff(scenes, footageSearch);
  scenes = splitAtRanges(scenes, [...(opening ? [opening] : []), ...lockedRanges, ...ctaRanges], phrases);
  const hook = await fastHook(scenes, phrases, llm, signal);
  scenes = hook.scenes;
  if (hook.cutaways) ctx.note(`Sped up the hook: ${hook.cutaways} quick cutaways after the opening line.`);
  scenes = onlyFirstGesture(scenes);
  const lockedCount = scenes.filter((s) => isLocked(s, lockedRanges)).length;
  const pictureTarget = pace.targetBeats + lockedCount;
  const trimmed = enforceBeatCount(scenes, pictureTarget, lockedRanges);
  scenes = trimmed.scenes;
  if (trimmed.merged) ctx.note(`Merged ${trimmed.merged} scene pair(s) to fit ${pictureTarget} scenes.`);

  const nonLocked = scenes.filter((s) => !isLocked(s, lockedRanges)).length;
  const avatarRoom = Math.max(0, budgetUsd - overheadUsd - p.pictureUsd * nonLocked);
  const faceBase = Math.max(0.06, pace.faceSeconds / Math.max(1, runtimeMs / 1000));
  const share = highlightShare(knobs, faceBase);
  const alloc = allocateAvatar({
    beats: scenes,
    lockedRanges,
    phrases,
    maxAvatarSeconds,
    avatarPlan: p.avatarPlan,
    pricePerSecUsd: p.avatarPayUsdPerSec,
    // Clip money the motion window turned down stays unspent instead of buying more speaker time.
    budgetUsd: Math.max(0, avatarRoom - pace.motionFreedUsd),
    share,
    motionReserveUsd: Math.max(0, pace.projected.motionUsd - (pace.hookMotion ? hookClipUsd : 0)),
    hookMotion: pace.hookMotion,
    motionUsdPerSec: motionRate,
    motionSecondsFor: motionSecondsForModel(model),
  });
  scenes = alloc.beats;
  for (const n of alloc.notes) ctx.note(n);
  ctx.note(`Speaker on camera ${Math.round(alloc.avatarSeconds)} s (${alloc.highlightCount} highlights, ${alloc.retentionCount} quick returns); ${alloc.animatedCount} pictures will move.`);
  const joined = mergeAdjacentAvatar(scenes, ctaRanges);
  scenes = joined.scenes;
  if (joined.joined) ctx.note(`Joined ${joined.joined} neighbouring speaker scenes into longer takes.`);

  // Cut review.
  writeJson(store.path(`${LAYOUT.beatsDir}/before-review.json`), { scenes });
  if (settings.defaults.reviewCut !== false && scenes.length >= MIN_SCENES_FOR_REVIEW) {
    try {
      const maxPictures = Math.max(pictureTarget, Math.min(pace.affordableBeats, pace.maxBeats) + lockedCount);
      const hooks = {
        priority: (s: Scene) => isLocked(s, lockedRanges) || overlapsAny(s, ctaRanges),
        problem: (s: Scene) => (s.pictureKind === "yt_clip" && s.kind !== "avatar" && s.footageKey == null ? "no footage chosen" : null),
      };
      const pictures = scenes.filter((s) => s.kind !== "avatar").length;
      const result = await reviewCut({
        llm,
        scenes,
        niche: character.description,
        story,
        feedback: project.reviewFeedback,
        room: Math.max(0, maxPictures - pictures),
        footageSearch,
        hooks,
        signal,
      });
      const applied = applyReview(scenes, result, phrases, { ...hooks, maxPictures, maxAvatarSeconds, footageSearch, textOnScreen });
      const reviewed = mergeAdjacentAvatar(applied.scenes, ctaRanges).scenes;
      scenes = splitAtRanges(reviewed, [...(opening ? [opening] : []), ...ctaRanges], phrases);
      if (result.verdict) ctx.note(`Editor: ${result.verdict}`);
      for (const l of reviewLines(applied.results)) ctx.note(l);
    } catch (e) {
      if (signal.aborted || e instanceof UserAbortError) throw e;
      ctx.note(`The editor review failed (${e instanceof Error ? e.message : String(e)}); keeping the first cut.`);
    }
  }

  // Rooms, then persist.
  scenes = await assignRooms(scenes, character.rooms, llm, signal);
  const beats = toBeats({ scenes, footage, peopleIds: people.map((x) => x.id), plugRanges, hasProduct: !!product, productPlugStyle: product?.plugStyle });
  store.saveBeats(beats);
  store.saveCtaSlots(linkSlots(slots, beats));

  // Cost projection and summary.
  const final = store.beats();
  const faceSecs = final.filter((b) => b.kind === "avatar").reduce((n, b) => n + (b.endMs - b.startMs) / 1000, 0);
  const planSecs = Math.min(faceSecs, p.avatarPlan ? p.avatarPlan.secondsLeft : 0);
  const avatarUsd = planSecs * (p.avatarPlan?.usdPerSec ?? 0) + (faceSecs - planSecs) * p.avatarPayUsdPerSec;
  const motionUsd = final.reduce((n, b) => n + (b.sourceRef.animate ? motionClipSeconds(model, (b.endMs - b.startMs) / 1000) * motionRate : 0), 0);
  const projectedPictures = final.filter((b) => b.kind !== "avatar").length * p.pictureUsd + motionUsd;
  const projectedTotal = avatarUsd + projectedPictures + overheadUsd;
  store.updateStep("beats", { estimatedCostUsd: projectedPictures });
  store.updateStep("sourcing", { estimatedCostUsd: projectedPictures });
  store.updateStep("avatar", { estimatedCostUsd: avatarUsd });
  if (projectedTotal < 0.8 * budgetUsd) ctx.note(`The editor found no more useful places to spend: projected ${usd(projectedTotal)} of ${usd(budgetUsd)}.`);
  const summary = `${final.length} scenes, ${Math.round(faceSecs)} s of the speaker on camera, projected ${usd(projectedTotal)} of ${usd(budgetUsd)} budget.`;
  ctx.note(summary);
  store.updateStep("beats", { message: summary });
  cache.clear();
}

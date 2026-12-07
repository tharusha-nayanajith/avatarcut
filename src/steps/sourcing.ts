// Scene sourcing step (spec 3.7): find or make the picture or clip for every non-avatar beat.
import { existsSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { pool, Semaphore } from "../core/pool.js";
import type { Beat } from "../core/types.js";
import { makeSourceContext, secondsOf } from "../source/context.js";
import { findRepeats, redoRepeats } from "../source/dedupe.js";
import { animatePicture } from "../source/motion.js";
import { guard, runSourceQueue, type QueueDeps } from "../source/queue.js";
import { sourceBeatFootage } from "../source/route.js";
import { beatFiles } from "../render/preupload.js";
import { isAbort } from "../source/tools.js";
import { errText } from "../source/vision.js";

/** Animations run at once. Muse also keeps its own one-at-a-time slot, so this mostly limits the OpenRouter path. */
export const MOTION_CONCURRENCY = 2;

/** Picture beats that still need footage, plus avatar beats with an overlay that has not been made. */
export function todoBeats(beats: Beat[]): Beat[] {
  return beats.filter((b) => (b.kind !== "avatar" ? b.status !== "done" || !b.assetPath : !!b.sourceRef.overlay && !b.overlayPath));
}

/** Picture scenes that were meant to move but still show their still, with the still on disk. */
export function unanimated(beats: Beat[], exists: (rel: string) => boolean): Beat[] {
  return beats.filter((b) => b.kind !== "avatar" && b.status === "done" && b.sourceRef.animate === true && b.sourceRef.animated !== true
    && !!b.assetPath && /.(png|jpe?g|webp)$/i.test(b.assetPath) && exists(b.assetPath));
}

const sceneList = (beats: Beat[]) => beats.map((b) => b.idx + 1).join(", ");

function counts(beats: Beat[]): string {
  const by = new Map<string, number>();
  for (const b of beats) by.set(b.kind === "avatar" ? "side pictures" : b.kind, (by.get(b.kind === "avatar" ? "side pictures" : b.kind) ?? 0) + 1);
  return [...by].map(([k, n]) => `${n} ${k}`).join(", ");
}

export interface SourcingDeps extends QueueDeps {
  animate?: typeof animatePicture;
}

/**
 * The motion lane: a still that should move is animated beside the sourcing queue as soon as it is saved, so its
 * picture slot is free for the next scene instead of waiting on Muse. A failed animation goes back in the lane once
 * straight away (Muse often fails once and then works), instead of waiting for the pass at the end of the step.
 */
function motionLane(ctx: StepContext, deps: SourcingDeps, exists: (rel: string) => boolean, upload: (id: string) => void = () => {}) {
  const animate = deps.animate ?? animatePicture;
  const motionOn = ctx.settings.motionProvider === "muse" || !!ctx.settings.keys.openRouter;
  const makeCtx = deps.makeCtx ?? ((s, sig) => makeSourceContext(s, sig));
  const slots = new Semaphore(MOTION_CONCURRENCY);
  const running = new Set<Promise<void>>();
  /** Beats whose animation was tried twice in this run; the final pass leaves them alone. */
  const retried = new Set<string>();
  let budgetStop = false;
  /** Animate one beat. Never throws except on cancel; a budget stop ends the lane. */
  const one = async (b: Beat) => {
    if (budgetStop || ctx.signal.aborted) return;
    const g = guard(ctx, secondsOf(b) * ctx.settings.prices.motionUsdPerSec, deps.check);
    if (!g.ok) {
      budgetStop = true;
      ctx.note(g.message ?? "the budget guard stopped the animations");
      return;
    }
    try {
      await animate(makeCtx(ctx, ctx.signal), b, ctx.store.path(b.assetPath!));
      upload(b.id);
    } catch (e) {
      if (isAbort(e, ctx.signal)) return;
      ctx.note(`scene ${b.idx + 1} could not be animated (${errText(e)})`);
    }
  };
  /** A still that is meant to move, is not a repeat about to be redone, and the lane can still work on. */
  const ready = (id: string): Beat | null => {
    const b = ctx.store.beat(id);
    if (!motionOn || budgetStop || ctx.signal.aborted || !b || !unanimated([b], exists).length) return null;
    if (findRepeats(ctx.store.beats()).some((r) => r.beatId === id)) return null;
    return b;
  };
  const start = (id: string, b: Beat, again: boolean) => {
    const job = slots
      .run(async () => {
        await one(ctx.store.beat(id) ?? b);
        if (again) return;
        // Only a real failure (saved as motionError) is worth another try; a setup problem would fail the same way.
        const cur = ready(id);
        if (!cur?.sourceRef.motionError) return;
        retried.add(id);
        ctx.note(`scene ${cur.idx + 1} did not animate; trying once more`);
        start(id, cur, true);
      }, { signal: ctx.signal })
      .catch(() => undefined);
    running.add(job);
    void job.finally(() => running.delete(job));
  };
  return {
    motionOn,
    retried,
    /** Start animating the beat if it is a finished still meant to move and not a repeat about to be redone. */
    kick(id: string) {
      const b = ready(id);
      if (b) start(id, b, false);
    },
    /** Wait for every animation started so far, including the retries they started. */
    async settle() {
      while (running.size) await Promise.all([...running]);
    },
    /** One more try for each still that should move. */
    async retry(beats: Beat[]) {
      await pool(beats, MOTION_CONCURRENCY, (b) => one(b));
    },
  };
}

export async function runSourcing(ctx: StepContext, deps: SourcingDeps = {}): Promise<void> {
  const beats = ctx.store.beats();
  if (!beats.length) throw new StepError("There are no scenes yet, run the beats step first.");
  const todo = todoBeats(beats);
  const exists = (rel: string) => existsSync(ctx.store.path(rel));
  /** Hand the beat's finished files to the background S3 upload (Lambda renders only). */
  const upload = (id: string) => {
    const b = ctx.store.beat(id);
    if (b && ctx.preUpload) ctx.preUpload(beatFiles(b));
  };
  const lane = motionLane(ctx, deps, exists, upload);
  const route = deps.route ?? ((c, id) => sourceBeatFootage(c, id));
  const queueDeps: QueueDeps = {
    ...deps,
    route: async (c, id) => {
      await route(c, id);
      upload(id);
      lane.kick(id);
    },
  };
  if (!todo.length && !unanimated(beats, exists).length) {
    ctx.note("every picture scene already has footage");
    return;
  }
  if (todo.length) {
    // A failed side picture leaves its avatar beat done, which the queue skips; reopen it for another try.
    for (const b of todo) if (b.kind === "avatar" && b.status === "done") ctx.store.updateBeat(b.id, { status: "pending" });
    ctx.note(`sourcing ${todo.length} scenes (${counts(todo)})`);
    ctx.progress(0, todo.length);
    // Repeats are reset below, so the animations started so far must finish first.
    const first = await runSourceQueue(ctx, todo.map((b) => b.id), queueDeps).finally(() => lane.settle());
    if (first.stopped) throw new StepError(first.stopped);
    if (ctx.signal.aborted) throw new Error("cancelled");

    const after = guard(ctx);
    if (!after.ok) throw new StepError(after.message ?? "The budget guard stopped sourcing.");

    // Dedupe pass: one extra round for footage that repeats.
    const repeats = redoRepeats(ctx.store);
    if (repeats.length) {
      ctx.note(`${repeats.length} scenes repeated footage already on screen; sourcing them again`);
      const second = await runSourceQueue(ctx, repeats, queueDeps).finally(() => lane.settle());
      if (second.stopped) throw new StepError(second.stopped);
    }
  }

  // Final pass: one more try for every still that should move and was not already retried in the lane, such as
  // ones left from an earlier run.
  const failedMotion = unanimated(ctx.store.beats(), exists).filter((b) => !lane.retried.has(b.id));
  if (failedMotion.length && lane.motionOn) {
    ctx.note(`${failedMotion.length} scenes did not animate (${sceneList(failedMotion)}); trying them once more`);
    await lane.retry(failedMotion);
    if (ctx.signal.aborted) throw new Error("cancelled");
  }

  const all = ctx.store.beats();
  const stillStill = unanimated(all, exists);
  const pictures = all.filter((b) => b.kind !== "avatar");
  const withFootage = pictures.filter((b) => b.status === "done" && (b.assetPath || b.sourceRef.holdOf)).length;
  const attention = pictures.filter((b) => b.status === "needs_attention" || b.status === "failed").length;
  const sideFailed = all.filter((b) => b.kind === "avatar" && b.sourceRef.sideError).length;
  const parts = [`${withFootage} of ${pictures.length} picture scenes have footage`];
  if (attention) parts.push(`${attention} need attention`);
  if (sideFailed) parts.push(`${sideFailed} side pictures failed`);
  ctx.note(parts.join(", ") + (attention ? ". Open the storyboard to fix them." : "."));
  if (stillStill.length) {
    const why = stillStill[0].sourceRef.motionError;
    ctx.note(
      `WARNING: ${stillStill.length} scenes meant to move are still pictures (scenes ${sceneList(stillStill)})`
      + (why ? `. Last error: ${why.slice(0, 200)}` : "")
      + `. Retry one with: npm run avatarcut -- motion ${ctx.store.project().id} --beat <scene>`,
    );
  }
}

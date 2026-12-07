// Motion (spec 13): turn a still picture into a short generated video clip. Failure is never fatal.
import { statSync, writeFileSync } from "node:fs";
import { motionClipSeconds, runVideoJob } from "../core/openrouter.js";
import { probeDurationMs, trimFlashFrames } from "../core/media.js";
import type { Beat } from "../core/types.js";
import { beatFile, secondsOf, type SourceContext } from "./context.js";
import { isAbort } from "./tools.js";
import { errText } from "./vision.js";
import { MUSE_MOTION_MODEL, runMuseMotion } from "./muse.js";

/** Prompt for a few seconds of raw handheld phone video of exactly the given picture. */
export function phoneVideoPrompt(intent?: string): string {
  const rules = [
    "A few seconds of raw, handheld phone video of exactly the attached picture, as if the phone had been recording when the picture was taken.",
    "The picture barely comes alive. Very little happens.",
    "Anything that would already be moving keeps moving slowly and gently: steam, smoke, water, flame, rain, leaves, cloth, distant traffic, shifting light.",
    "A simple action that is already under way continues, slow and even, and never finishes. A hand that is stirring keeps stirring.",
    "At most one motion. No new actions. Nothing starts and nothing ends.",
    "Everything else stays as it is: no cuts, no camera move beyond a small handheld wobble, no new subjects, no change of look.",
  ];
  const text = intent?.trim();
  if (text) {
    rules.push(
      `The picture shows: ${text}. That is already in the frame; it is not a story to act out. If it names a simple action, that action continues slowly. Anything beyond it is held still.`,
    );
  }
  return rules.join(" ");
}

export interface MotionDeps {
  runVideoJob?: typeof runVideoJob;
  runMuseMotion?: typeof runMuseMotion;
  trimFlashFrames?: typeof trimFlashFrames;
  probeDurationMs?: typeof probeDurationMs;
}

export type MotionContext = Pick<SourceContext, "store" | "settings" | "signal" | "host" | "aspect" | "note" | "cost" | "holdWatchdog">;

/**
 * Muse failures worth one more try straight away: it answered with text instead of a video, or the CLI failed.
 * Setup problems would fail the same way again, and a timeout already used the scene's time (the sourcing step's
 * final pass retries those).
 */
export function retryableMotionError(e: unknown): boolean {
  const text = errText(e);
  return /^Muse (returned no MP4 video|returned no media list|returned an empty video|failed:)/.test(text) || text === "the animated clip is empty";
}

/**
 * Animate the beat's still. Returns true when the beat now points at a clip. Any failure other than cancellation is
 * noted, saved on the beat as sourceRef.motionError and leaves the still in place (the beat stays done).
 */
export async function animatePicture(ctx: MotionContext, beat: Beat, stillPath: string, deps: MotionDeps = {}): Promise<boolean> {
  const muse = ctx.settings.motionProvider === "muse";
  if (!muse && !ctx.host) {
    ctx.note("no file hosting set up; keeping the still");
    return false;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const ok = await animateOnce(ctx, beat, stillPath, deps);
      if (ok) ctx.store.updateBeat(beat.id, { sourceRef: { motionError: null } });
      return ok;
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      if (muse && attempt < 2 && retryableMotionError(e)) {
        ctx.note(`Muse did not make the clip (${errText(e).slice(0, 160)}); trying once more`);
        continue;
      }
      ctx.store.updateBeat(beat.id, { sourceRef: { motionError: errText(e).slice(0, 500) } });
      ctx.note(`could not animate the picture (${errText(e)}); keeping the still`);
      return false;
    }
  }
}

async function animateOnce(ctx: MotionContext, beat: Beat, stillPath: string, deps: MotionDeps): Promise<boolean> {
  const run = deps.runVideoJob ?? runVideoJob;
  const trim = deps.trimFlashFrames ?? trimFlashFrames;
  const probe = deps.probeDurationMs ?? probeDurationMs;
  const muse = ctx.settings.motionProvider === "muse";
  ctx.signal.throwIfAborted();
  const model = muse ? MUSE_MOTION_MODEL : ctx.settings.models.motion;
  const seconds = motionClipSeconds(model, secondsOf(beat));
  const prompt = phoneVideoPrompt(beat.intent);
  ctx.note(`animating the picture for ${seconds} s via ${muse ? "Muse" : "OpenRouter"}`);
  const options = {
    prompt,
    aspectRatio: ctx.aspect,
    resolution: ctx.settings.models.motionResolution,
    duration: seconds,
    signal: ctx.signal,
    onStatus: (s: string, elapsed: number) => ctx.note(`motion job ${s} (${elapsed} s)`),
  };
  const onWait = () => {
    ctx.note("waiting for another Muse video to finish");
    return ctx.holdWatchdog?.();
  };
  const job = muse ? await (deps.runMuseMotion ?? runMuseMotion)(ctx.settings.muse, { ...options, stillPath, onWait }).then((r) => ({
    ...r, usd: ctx.settings.prices.motionUsdPerSec * r.seconds, estimated: true,
  })) : await run(ctx.settings.keys.openRouter, {
    ...options,
    model,
    imageUrl: await ctx.host!(stillPath, ctx.signal),
  });
  ctx.cost({ model, usd: job.estimated && !job.usd ? ctx.settings.prices.motionUsdPerSec * seconds : job.usd, beatId: beat.id, estimated: job.estimated });
  const clipPath = beatFile(ctx, beat.id, "mp4");
  ctx.signal.throwIfAborted();
  writeFileSync(clipPath, job.bytes);
  try {
    const before = await probe(clipPath);
    await trim(clipPath, { head: true, tail: true });
    const after = await probe(clipPath);
    const cut = (before - after) / 1000;
    if (cut > 0.05) ctx.note(`trimmed ${cut.toFixed(2)} s of flash frames from the animated clip`);
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`could not trim the animated clip (${errText(e)})`);
  }
  const clipMs = await probe(clipPath);
  if (ctx.signal.aborted) return false;
  if (!(statSync(clipPath).size > 0) || !(clipMs > 0)) throw new Error("the animated clip is empty");
  ctx.store.updateBeat(beat.id, {
    assetPath: ctx.store.rel(clipPath),
    sourceRef: {
      animated: true,
      motionModel: model,
      motionProvider: ctx.settings.motionProvider,
      motionPrompt: prompt,
      jobId: job.jobId,
      stillPath: ctx.store.rel(stillPath),
      clipMs,
    },
  });
  return true;
}

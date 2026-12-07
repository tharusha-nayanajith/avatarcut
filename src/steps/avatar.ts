// Avatar step: talking-head takes from the portrait and slices of the narration.
// HeyGen (through its MCP server) is tried first, OpenRouter video models are the fallback.
import { existsSync, writeFileSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import type { Beat, FaceBox } from "../core/types.js";
import { LAYOUT } from "../core/paths.js";
import { SettingsSchema, type Settings } from "../core/settings.js";
import { checkBudget } from "../core/budget.js";
import { makeHost } from "../core/hosting.js";
import { pool } from "../core/pool.js";
import { probeDurationMs, sliceAudio, trimFlashFrames } from "../core/media.js";
import {
  OpenRouterAvatarEngine,
  avatarModelRange,
  pickOpenRouterAvatarModel,
  withAvatarChain,
  type AvatarEngine,
  type AvatarInput,
} from "../avatar/engines.js";
import { HeygenEngine } from "../avatar/heygen.js";
import { AuthStore } from "../avatar/oauth.js";
import { ensureShot, locateFace } from "../avatar/shot.js";
import { isPosterPlug, planTakes, splitProRata, type Take } from "../avatar/takes.js";
import { assembleReady, avatarModeOf, buildPacks, manualWaiting } from "../avatar/manual.js";
import { beatFiles } from "../render/preupload.js";

const NEUTRAL_PROMPT = "The person speaks naturally to the camera with calm, relaxed body language.";
const TAKE_CONCURRENCY = 2;

export interface AvatarStepDeps {
  /** Replace the engine chain (tests). */
  engine?: AvatarEngine;
}

/**
 * A settings section that is missing from the saved file arrives as a bare `{}` (the schema's section default skips the
 * inner defaults), so parse once more to fill them in. Falls back to the object as given if it does not parse.
 */
function withSectionDefaults(settings: Settings): Settings {
  const r = SettingsSchema.safeParse(settings);
  return r.success ? r.data : settings;
}

export async function runAvatar(ctx: StepContext, deps: AvatarStepDeps = {}): Promise<void> {
  const { store } = ctx;
  const settings = withSectionDefaults(ctx.settings);
  const project = store.project();
  const character = store.character();

  const manual = avatarModeOf(project, settings) === "manual";
  if (!manual && (!character.portraitPath || !existsSync(character.portraitPath))) return ctx.skip("the character has no portrait image, so no avatar clips were made");
  const voicePath = store.path(LAYOUT.voice);
  if (!existsSync(voicePath)) return ctx.skip("there is no narration (audio/voice.mp3), so no avatar clips were made");

  // Poster plugs cover the whole frame; they never need the presenter.
  for (const b of store.beats()) {
    if (b.kind === "avatar" && isPosterPlug(b) && b.sourceRef.clipSkipped !== "poster") store.updateBeat(b.id, { sourceRef: { clipSkipped: "poster" } });
  }

  if (manual) return runManual(ctx, settings);

  const voiceMs = await probeDurationMs(voicePath);
  const hasClip = (b: Beat) => b.sourceType === "avatar" && !!b.assetPath && store.exists(b.assetPath);

  const heygenUsable = settings.heygen.enabled && settings.models.avatar.startsWith("heygen/") && new AuthStore().hasLogin();
  const orModel = pickOpenRouterAvatarModel(settings);
  const host = makeHost(settings);
  const engine =
    deps.engine ??
    withAvatarChain([
      ...(settings.heygen.enabled && settings.models.avatar.startsWith("heygen/") ? [new HeygenEngine({ settings })] : []),
      new OpenRouterAvatarEngine(settings, host, orModel),
    ]);

  // Without HeyGen, clips are bounded by what the OpenRouter model can make in one go.
  const maxTakeMs = heygenUsable || deps.engine ? undefined : avatarModelRange(orModel).max * 1000;
  const takes = planTakes(store.beats(), { projectAspect: project.aspect, voiceMs, maxTakeMs, hasClip });
  if (!takes.length) {
    await engine.close?.();
    return ctx.skip("no avatar beats need a clip");
  }

  const resolution = settings.models.avatarResolution;
  const secondsCap = project.maxAvatarSeconds ?? null;
  let secondsStarted = 0;
  let reservedUsd = 0; // takes in flight are not in the ledger yet
  let done = 0;
  let failed = 0;
  ctx.progress(0, takes.length);
  ctx.note(`${takes.length} avatar take${takes.length === 1 ? "" : "s"} to make`);

  const shotJobs = new Map<string, Promise<{ path: string; face: FaceBox | null }>>();
  const shotFor = (take: Take) => {
    const key = `${take.settingId ?? ""}|${take.aspect}`;
    let job = shotJobs.get(key);
    if (!job) {
      job = (async () => {
        const shot = await ensureShot({
          store,
          settings,
          character,
          settingId: take.settingId,
          aspect: take.aspect,
          signal: ctx.signal,
          onCost: (c) => ctx.cost({ model: c.model, usd: c.usd, estimated: c.estimated, beatId: null }),
        });
        return { path: shot.path, face: await locateFace(ctx.llm, shot.path, ctx.signal) };
      })();
      shotJobs.set(key, job);
      job.catch(() => shotJobs.delete(key));
    }
    return job;
  };

  const markFailed = (take: Take, message: string) => {
    for (const id of take.beatIds) store.updateBeat(id, { status: "needs_attention", error: message });
  };

  async function makeTake(take: Take): Promise<void> {
    const shot = await shotFor(take);

    if (secondsCap != null && secondsStarted + take.seconds > secondsCap) {
      throw new Error(`the ${secondsCap} s limit on avatar time would be passed`);
    }
    const dir = store.ensureDir(LAYOUT.avatarDir);
    const audioPath = `${dir}/${take.id}.voice.mp3`;
    const videoPath = `${dir}/${take.id}.mp4`;
    await sliceAudio(voicePath, take.fromMs, take.toMs, audioPath, ctx.signal);

    const input: AvatarInput = {
      model: settings.models.avatar,
      prompt: take.gesture ?? NEUTRAL_PROMPT,
      imagePath: shot.path,
      audioPath,
      seconds: take.seconds,
      gesture: take.gesture,
      aspectRatio: take.aspect,
      resolution,
      signal: ctx.signal,
    };
    const quote = await engine.quote(input);
    const planned = quote.usd;
    const check = checkBudget(store, settings, reservedUsd + planned);
    if (!check.ok) throw new Error(check.message ?? "budget exceeded");
    reservedUsd += planned;
    secondsStarted += take.seconds;
    let result;
    try {
      result = await engine.run(input);
    } finally {
      reservedUsd -= planned;
    }

    writeFileSync(videoPath, result.bytes);
    try {
      await trimFlashFrames(videoPath, { tail: true });
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      // a failed trim leaves the original clip, which is still usable
    }
    const clipMs = await probeDurationMs(videoPath);
    if (!clipMs) throw new Error("the generated clip could not be read");

    const beats = take.beatIds.map((id) => store.beat(id)).filter((b): b is Beat => !!b);
    const shares = splitProRata(result.usd, beats);
    const creditShares = result.credits != null ? splitProRata(result.credits, beats, 3) : null;
    for (const b of beats) {
      store.updateBeat(b.id, {
        assetPath: store.rel(videoPath),
        shotPath: store.rel(shot.path),
        sourceType: "avatar",
        status: "done",
        error: null,
        sourceRef: {
          model: result.model,
          jobId: result.jobId,
          durationMs: b.endMs - b.startMs,
          clipMs,
          clipAspect: take.aspect,
          clipOffsetMs: b.startMs - take.fromMs,
          takeOf: take.beatIds,
          face: shot.face,
        },
      });
      ctx.cost({
        model: result.model,
        usd: shares.get(b.id) ?? 0,
        beatId: b.id,
        estimated: result.estimated,
        coveredBy: result.coveredBy ?? null,
        credits: creditShares?.get(b.id) ?? null,
      });
    }
  }

  await pool(takes, TAKE_CONCURRENCY, async (take) => {
    if (ctx.signal.aborted) return;
    try {
      await makeTake(take);
      for (const id of take.beatIds) {
        const b = store.beat(id);
        if (b) ctx.preUpload?.(beatFiles(b));
      }
    } catch (e) {
      if (ctx.signal.aborted) return;
      failed++;
      const msg = e instanceof Error ? e.message : String(e);
      markFailed(take, msg);
      // keep the presenter shot so the render can show the still portrait instead of a placeholder
      const shot = await shotFor(take).catch(() => null);
      if (shot) for (const id of take.beatIds) store.updateBeat(id, { shotPath: store.rel(shot.path), sourceRef: { face: shot.face } });
      ctx.note(`avatar take ${take.id} failed: ${msg}`);
    } finally {
      ctx.progress(++done, takes.length);
    }
  });
  await engine.close?.();

  if (ctx.signal.aborted) throw new Error("cancelled");
  if (failed) ctx.note(`${takes.length - failed} of ${takes.length} avatar takes made; ${failed} need attention (the render shows the still portrait for those)`);
}

/** Manual mode: cut the avatar beats' narration into packs to make by hand in HeyGen; the render waits for the videos. */
async function runManual(ctx: StepContext, settings: Settings): Promise<void> {
  const { store } = ctx;
  const cut = await assembleReady(store, { llm: ctx.llm, signal: ctx.signal });
  if (cut.length) ctx.note(`cut ${cut.length} presenter clip${cut.length === 1 ? "" : "s"} from the uploaded HeyGen videos`);
  const built = await buildPacks(store, settings, { signal: ctx.signal });
  if (!built) return ctx.skip("no avatar beats need a clip");
  const waiting = manualWaiting(store, settings);
  if (!waiting.length) return ctx.note("every avatar pack has its HeyGen video");
  const n = built.manifest.packs.length;
  const total = built.manifest.packs.reduce((sum, p) => sum + p.durationMs, 0);
  ctx.note(
    `${n} avatar pack${n === 1 ? "" : "s"} (${(total / 1000).toFixed(0)} s) ready for HeyGen; ${waiting.length} still need${waiting.length === 1 ? "s" : ""} a video: ${waiting.join(", ")}`,
  );
}

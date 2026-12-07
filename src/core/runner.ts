import { AUTO_STEPS, POST_STEPS, STEPS, type StepName } from "./types.js";
import type { StepContext, StepFn } from "./context.js";
import { StepError } from "./context.js";
import { loadSettings, type Settings } from "./settings.js";
import { ProjectStore, nowIso } from "./store.js";
import { getLlm } from "../llm/chain.js";
import { runTts } from "../steps/tts.js";
import { runTiming } from "../steps/timing.js";
import { runResearch } from "../steps/research.js";
import { runBeats } from "../steps/beats.js";
import { runSourcing } from "../steps/sourcing.js";
import { runReview } from "../steps/review.js";
import { runAvatar } from "../steps/avatar.js";
import { runRender } from "../steps/render.js";
import { avatarModeOf, buildPacks, manualWaiting } from "../avatar/manual.js";
import { preflight, type PreflightCheck } from "./doctor.js";
import { preUploader, projectFiles, type PreUploader } from "../render/preupload.js";

const STEP_FNS: Record<StepName, StepFn> = {
  tts: runTts,
  timing: runTiming,
  research: runResearch,
  beats: runBeats,
  sourcing: runSourcing,
  review: runReview,
  avatar: runAvatar,
  render: runRender,
};

export interface RunOptions {
  from?: StepName;
  /** Stop after this step (inclusive). */
  to?: StepName;
  signal?: AbortSignal;
  log?: (step: StepName, line: string) => void;
  settings?: Settings;
  /** Test hook: the AWS sign-in check made before a run that ends in a Lambda render. */
  checkLogin?: (settings: Settings, signal: AbortSignal) => Promise<unknown>;
  /** The caller goes on to render after this run (`run --approve` stops at review, approves, then renders). */
  expectRender?: boolean;
  /** Test hook: writes the HeyGen packs right after planning in manual avatar mode. */
  buildPacks?: typeof buildPacks;
  /** Test hook: the disk, Codex and Muse checks made before the run; false skips them. */
  preflight?: ((settings: Settings, steps: StepName[], signal: AbortSignal) => Promise<PreflightCheck[]>) | false;
  /** Replace the background S3 upload (tests); null turns it off. */
  preUploader?: PreUploader | null;
}

/**
 * Manual avatar mode: the packs need only the scenes, the timing and the voice, so write them as soon as the scenes are
 * planned. The user makes the HeyGen videos while the pictures are sourced. A failure here only costs that head start;
 * the avatar step builds the packs again.
 */
export async function packsAfterPlanning(store: ProjectStore, settings: Settings, signal: AbortSignal, log: (step: StepName, line: string) => void, build = buildPacks) {
  if (avatarModeOf(store.project(), settings) !== "manual") return;
  try {
    const built = await build(store, settings, { signal });
    if (!built) return;
    const waiting = manualWaiting(store, settings);
    if (!waiting.length) return log("beats", "every HeyGen pack already has its video");
    const total = built.manifest.packs.reduce((n, p) => n + p.durationMs, 0);
    log("beats", `${built.manifest.packs.length} HeyGen packs (${Math.round(total / 1000)} s) are ready now: make their videos while the pictures are made (\`avatarcut avatar-packs ${store.id}\` lists the audio files). Give them back with \`avatarcut avatar-clip-all ${store.id} <folder>\` once this run stops.`);
  } catch (e) {
    if (signal.aborted) return;
    log("beats", `the HeyGen packs could not be written yet (${e instanceof Error ? e.message : String(e)}); the presenter step makes them after approval`);
  }
}

const checkLambdaLogin = async (settings: Settings, signal: AbortSignal) =>
  (await import("../render/lambda.js")).checkLambdaLogin(settings.render.lambda, {}, signal);

/**
 * Whether this run is expected to get to the render step: it stops at the review gate when automatic steps re-run
 * (that resets the approval) or the project is not approved, and in manual avatar mode it waits for HeyGen videos.
 */
export function reachesRender(store: ProjectStore, settings: Settings, selected: StepName[]): boolean {
  if (!selected.includes("render")) return false;
  if (selected.some((s) => AUTO_STEPS.includes(s)) || !store.project().approved) return false;
  if (avatarModeOf(store.project(), settings) === "manual") return !selected.includes("avatar") && !manualWaiting(store, settings).length;
  return true;
}

export interface RunResult {
  ok: boolean;
  failedStep?: StepName;
  error?: string;
  /** The run ended early, cleanly, because it needs the user: the storyboard approval or the HeyGen pack videos. */
  waiting?: "approval" | "heygen";
}

/**
 * Run steps in order from `from` to `to`. Every selected step and `review` reset to pending first. A thrown
 * error marks the step failed (or cancelled) and stops the run; later steps stay pending.
 */
export async function runPipeline(projectId: string, opts: RunOptions = {}): Promise<RunResult> {
  const store = new ProjectStore(projectId);
  const settings = opts.settings ?? loadSettings();
  const signal = opts.signal ?? new AbortController().signal;
  const log = opts.log ?? ((s, l) => console.log(`[${s}] ${l}`));
  const from = STEPS.indexOf(opts.from ?? "tts");
  const to = STEPS.indexOf(opts.to ?? "render");
  const selected = STEPS.slice(from, to + 1);

  // An expired AWS sign-in used to surface only at the render, after the rest of the run. Check it first.
  if (settings.render.engine === "lambda" && ((opts.expectRender && avatarModeOf(store.project(), settings) !== "manual") || reachesRender(store, settings, selected))) {
    try {
      await (opts.checkLogin ?? checkLambdaLogin)(settings, signal);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      store.updateStep("render", { status: "failed", error: message, finishedAt: nowIso() });
      log("render", message);
      return { ok: false, failedStep: "render", error: message };
    }
  }

  // A signed-out Codex or Muse, or a full disk, used to surface only after the voice and the planning.
  if (opts.preflight !== false) {
    let checks: PreflightCheck[];
    try {
      checks = await (opts.preflight ?? preflight)(settings, selected, signal);
    } catch (e) {
      if (signal.aborted) return { ok: false, failedStep: selected[0], error: "cancelled" };
      checks = [];
      log(selected[0] ?? "tts", `the checks before the run could not finish (${e instanceof Error ? e.message : String(e)}); going on`);
    }
    for (const c of checks) if (c.level === "warn") log(c.step, `warning, ${c.name}: ${c.detail}${c.fix ? `. ${c.fix}` : ""}`);
    const bad = checks.filter((c) => c.level === "fail");
    if (bad.length) {
      const message = bad.map((c) => `${c.name}: ${c.fix && c.fix !== c.detail ? `${c.detail}. ${c.fix}` : c.detail}`).join(" | ");
      store.updateStep(bad[0].step, { status: "failed", error: message, finishedAt: nowIso() });
      log(bad[0].step, `stopped before the run: ${message}`);
      return { ok: false, failedStep: bad[0].step, error: message };
    }
  }

  for (const s of selected) store.updateStep(s, { status: "pending", progressDone: 0, progressTotal: 0, message: null, error: null, startedAt: null, finishedAt: null });
  if (selected.some((s) => AUTO_STEPS.includes(s))) store.updateStep("review", { status: "pending" });
  // Re-running anything before the gate needs a fresh approval.
  if (selected.some((s) => AUTO_STEPS.includes(s)) && selected.includes("review")) store.updateProject({ approved: false });
  store.updateProject({ budgetFrom: nowIso() });

  // For a Lambda render, files go to S3 as they are made, so the render step finds them there.
  let current: StepName = selected[0] ?? "tts";
  const uploader: PreUploader | null = opts.preUploader !== undefined ? opts.preUploader : preUploader({ store, settings, signal, note: (t) => log(current, t) });
  const UPLOAD_FROM = STEPS.indexOf("beats"); // the voice is final once the scenes are planned
  try {
    return await runSteps();
  } finally {
    // The run may end at the approval gate; finish what was queued so the files are there when it resumes.
    await uploader?.flush();
  }

  async function runSteps(): Promise<RunResult> {
    for (const step of selected) {
      current = step;
      if (POST_STEPS.includes(step) && !store.project().approved) {
        log(step, `waiting for approval: check the storyboard, then run \`avatarcut approve ${projectId}\``);
        return { ok: true, waiting: "approval" };
      }
      if (step === "render") {
        const waiting = manualWaiting(store, settings);
        if (waiting.length) {
          log(step, `waiting for the HeyGen videos of ${waiting.join(", ")}: upload them in the app or run \`avatarcut avatar-clip-all ${projectId} <folder>\``);
          return { ok: true, waiting: "heygen" };
        }
      }
      // The render checks every file itself; let the uploads in flight finish first so it does not race them.
      if (step === "render") await uploader?.flush();
      const llm = getLlm(settings, { store, step, note: (t) => log(step, t), signal });
      let skipped: string | null = null;
      const ctx: StepContext = {
        step,
        store,
        settings,
        llm,
        signal,
        note: (text) => {
          store.updateStep(step, { message: text });
          log(step, text);
        },
        progress: (done, total) => store.updateStep(step, { progressDone: done, progressTotal: total }),
        cost: (row) =>
          store.addCost({ step, model: row.model, usd: row.usd, beatId: row.beatId ?? null, tokensIn: row.tokensIn ?? 0, tokensOut: row.tokensOut ?? 0, estimated: row.estimated ?? false, coveredBy: row.coveredBy ?? null, credits: row.credits ?? null }),
        skip: (reason) => {
          skipped = reason;
        },
        preUpload: uploader ? (rels) => uploader.add(rels) : undefined,
      };
      store.updateStep(step, { status: "running", startedAt: nowIso(), error: null });
      const t0 = Date.now();
      try {
        await STEP_FNS[step](ctx);
        store.updateStep(step, skipped ? { status: "skipped", message: skipped, finishedAt: nowIso() } : { status: "done", finishedAt: nowIso() });
        log(step, skipped ? `skipped: ${skipped}` : `done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        if (step === "beats" && !skipped) await packsAfterPlanning(store, settings, signal, log, opts.buildPacks);
        // Picks up what the step made without handing it over itself (the voice, imported HeyGen clips).
        if (STEPS.indexOf(step) >= UPLOAD_FROM && step !== "render") uploader?.add(projectFiles(store));
      } catch (e) {
        const cancelled = signal.aborted;
        const message = e instanceof Error ? e.message : String(e);
        store.updateStep(step, { status: cancelled ? "cancelled" : "failed", error: message, finishedAt: nowIso() });
        log(step, `${cancelled ? "cancelled" : "failed"}: ${message}`);
        if (!(e instanceof StepError) && !cancelled && process.env.AVATARCUT_DEBUG) console.error(e);
        return { ok: false, failedStep: step, error: message };
      }
    }
    return { ok: true };
  }
}

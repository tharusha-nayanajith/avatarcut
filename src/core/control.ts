import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname } from "node:path";
import { AUTO_STEPS, STEPS, type Beat, type StepName, type StepState } from "./types.js";
import { LAYOUT } from "./paths.js";
import { ProjectStore, nowIso, readJson, writeJson } from "./store.js";
import { loadSettings, type Settings } from "./settings.js";
import { runPipeline, type RunOptions, type RunResult } from "./runner.js";
import { acquireLock, activeLock, killTree, releaseLock, RUN_LOG, type RunLock } from "./lock.js";
import { checkBudget, projectBudgetUsd } from "./budget.js";
import { imageProblem, probeDurationMs, trimFlashFrames } from "./media.js";
import { avatarModeOf, loadManifest, manualWaiting } from "../avatar/manual.js";
import { unanimated } from "../steps/sourcing.js";
import { slugify } from "../render/timeline.js";

/**
 * Exit codes shared by run, wait, status and doctor, so an agent can tell "done" from "needs you" without parsing
 * text. Anything not listed (a typo, a missing file) exits 1.
 */
export const EXIT = {
  done: 0,
  error: 1,
  failed: 2,
  /** Waiting for the user: the storyboard approval or the HeyGen pack videos. */
  waiting: 3,
  /** A sign-in expired or is missing (AWS, HeyGen). */
  login: 4,
  overBudget: 5,
  /** Another process is running this project. */
  busy: 6,
  /** `wait` timed out while the run is still going; call it again. */
  running: 7,
} as const;

export const LAST_RUN = `${LAYOUT.logsDir}/last-run.json`;

export interface LastRun extends RunResult {
  startedAt: string;
  endedAt: string;
  from: StepName;
  to: StepName | null;
  source: RunLock["source"];
  exitCode: number;
}

export type ErrorKind = "aws_login" | "heygen_login" | "budget" | "codex_limit" | "other";

export function classifyError(message: string | null | undefined): ErrorKind {
  const m = message ?? "";
  if (/AWS sign-in for profile|ExpiredToken|token has expired|login --profile|Set render\.lambda\.profile/i.test(m)) return "aws_login";
  if (/HeyGen is not connected|heygen-login/i.test(m)) return "heygen_login";
  if (/^Stopped to protect your budget|budget guard stopped|budget exceeded/i.test(m)) return "budget";
  if (/usage limit/i.test(m)) return "codex_limit";
  return "other";
}

export function exitCodeOf(r: RunResult): number {
  if (r.ok) return r.waiting ? EXIT.waiting : EXIT.done;
  const kind = classifyError(r.error);
  return kind === "aws_login" || kind === "heygen_login" ? EXIT.login : kind === "budget" ? EXIT.overBudget : EXIT.failed;
}

export function firstUnfinished(store: ProjectStore): StepName {
  const steps = store.steps();
  return STEPS.find((s) => steps[s].status !== "done" && steps[s].status !== "skipped") ?? "render";
}

/** One line in logs/run.log. Every run appends here, whoever started it, so `avatarcut logs` and `wait` see it. */
export function appendRunLog(store: ProjectStore, step: string, line: string): void {
  const p = store.path(RUN_LOG);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, `${new Date().toISOString().slice(0, 19)}Z [${step}] ${line}\n`);
}

export interface ProjectRunOptions {
  from?: StepName;
  to?: StepName;
  /** Mirrors `run --approve`: the runner resets approval when it re-runs steps before the gate, so it is re-applied after review. */
  approve?: boolean;
  signal?: AbortSignal;
  log?: (step: StepName | "run", line: string) => void;
  source: RunLock["source"];
  settings?: Settings;
  /** Runs after the lock is taken, before the pipeline (e.g. reopening scenes for `retry`). */
  prepare?: (store: ProjectStore) => void;
  /** Runs after the pipeline, still under the lock. */
  finish?: (store: ProjectStore, r: RunResult) => void;
  /** Test hook. */
  runPipeline?: (id: string, opts: RunOptions) => Promise<RunResult>;
}

/**
 * Run a project under its run lock, write every line to logs/run.log and the outcome to logs/last-run.json.
 * Throws ProjectBusyError when another process holds the lock.
 */
export async function runProject(id: string, opts: ProjectRunOptions): Promise<LastRun> {
  const store = new ProjectStore(id);
  store.project();
  const from = opts.from ?? firstUnfinished(store);
  const to = opts.to ?? null;
  const release = acquireLock(store, { from, to, source: opts.source });
  const startedAt = nowIso();
  const pipeline = opts.runPipeline ?? runPipeline;
  const log = (step: StepName | "run", line: string) => {
    appendRunLog(store, step, line);
    opts.log?.(step, line);
  };
  let result: RunResult;
  try {
    log("run", `=== run started from ${from}${to ? ` to ${to}` : ""} (${opts.source}, pid ${process.pid})`);
    opts.prepare?.(store);
    const base = { signal: opts.signal, log, settings: opts.settings };
    if (opts.approve) store.updateProject({ approved: true });
    if (opts.approve && STEPS.indexOf(from) <= STEPS.indexOf("review")) {
      result = await pipeline(id, { ...base, from, to: "review", expectRender: (to ?? "render") === "render" });
      if (result.ok && !result.waiting && STEPS.indexOf(to ?? "render") > STEPS.indexOf("review")) {
        store.updateProject({ approved: true });
        result = await pipeline(id, { ...base, from: "avatar", to: to ?? undefined });
      }
    } else {
      result = await pipeline(id, { ...base, from, to: to ?? undefined });
    }
    opts.finish?.(store, result);
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const last: LastRun = { ...result, startedAt, endedAt: nowIso(), from, to, source: opts.source, exitCode: exitCodeOf(result) };
  try {
    log("run", `=== run ended: ${describeResult(last)} (exit ${last.exitCode})`);
    writeJson(store.path(LAST_RUN), last);
  } finally {
    release();
  }
  return last;
}

export function describeResult(r: RunResult): string {
  if (r.ok) return r.waiting === "approval" ? "waiting for your approval" : r.waiting === "heygen" ? "waiting for the HeyGen videos" : "finished";
  return `stopped${r.failedStep ? ` at ${r.failedStep}` : ""}: ${r.error ?? "unknown error"}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Project state: what is going on and what to do next, for `status --json` and `wait`.

export interface SceneIssue {
  scene: number;
  id: string;
  kind: string;
  problem: "failed" | "needs_attention" | "side_picture_failed" | "not_animated";
  error: string | null;
}

export interface NextAction {
  /** wait | approve | upload_packs | aws_login | heygen_login | raise_budget | codex_limit | fix_scenes | run | done */
  action: string;
  /** The command to run, when there is one. Commands marked needsUser must not be run without the user's OK. */
  command: string | null;
  needsUser: boolean;
  why: string;
}

export interface ProjectState {
  id: string;
  title: string;
  running: boolean;
  run: { pid: number; source: RunLock["source"]; startedAt: string; from: StepName; to: StepName | null } | null;
  /** The step running now, or the first one not finished. */
  stage: StepName | null;
  /** running | waiting_approval | waiting_heygen | failed | interrupted | ready | done */
  state: string;
  approved: boolean;
  steps: Record<StepName, { status: string; progress: string | null; message: string | null; error: string | null }>;
  scenes: number;
  attention: SceneIssue[];
  waitingPacks: string[];
  product: { title: string; url: string | null; hasImage: boolean } | null;
  output: string | null;
  spentUsd: number;
  runSpentUsd: number;
  budgetUsd: number | null;
  lastRun: LastRun | null;
  next: NextAction;
  exitCode: number;
}

export function sceneIssues(store: ProjectStore, beats: Beat[] = store.beats()): SceneIssue[] {
  const out: SceneIssue[] = [];
  const exists = (rel: string) => existsSync(store.path(rel));
  const still = new Set(unanimated(beats, exists).map((b) => b.id));
  for (const b of beats) {
    const base = { scene: b.idx + 1, id: b.id, kind: b.kind };
    if (b.status === "failed" || b.status === "needs_attention") out.push({ ...base, problem: b.status, error: b.error });
    else if (b.kind === "avatar" && b.sourceRef.sideError) out.push({ ...base, problem: "side_picture_failed", error: String(b.sourceRef.sideError) });
    else if (still.has(b.id)) out.push({ ...base, problem: "not_animated", error: b.sourceRef.motionError ?? null });
  }
  return out;
}

/** The render step's output file (same name as in steps/render.ts), when it exists. */
export function renderOutput(store: ProjectStore): string | null {
  const p = store.project();
  const rel = `${LAYOUT.renderDir}/${slugify(p.title, p.id)}-${p.aspect.replace(":", "x")}.mp4`;
  return store.exists(rel) ? store.path(rel) : null;
}

function awsLoginCommand(error: string | null): string | null {
  const m = /Sign in with (.+? login --profile \S+?)(?:,|$)/.exec(error ?? "");
  return m ? m[1] : null;
}

export function projectState(id: string, settings: Settings = loadSettings()): ProjectState {
  const store = new ProjectStore(id);
  const p = store.project();
  const lock = activeLock(store);
  const steps = store.steps();
  const beats = store.beats();
  const attention = sceneIssues(store, beats);
  const waitingPacks = manualWaiting(store, settings);
  // Manual mode writes the packs right after planning, so the user can make the HeyGen videos during sourcing.
  const packsReady = waitingPacks.length ? `; meanwhile the user can make the HeyGen videos for ${waitingPacks.join(", ")} (\`avatarcut avatar-packs ${id}\` lists the audio files; give them back with \`avatarcut avatar-clip-all ${id} <folder>\` when no run is going)` : "";
  const lastRun = readJson<LastRun | null>(store.path(LAST_RUN), null);
  const stepView = Object.fromEntries(
    STEPS.map((s) => {
      const st: StepState = steps[s];
      return [s, { status: st.status, progress: st.progressTotal ? `${st.progressDone}/${st.progressTotal}` : null, message: st.message, error: st.error }];
    }),
  ) as ProjectState["steps"];
  const runningStep = STEPS.find((s) => steps[s].status === "running") ?? null;
  const failedStep = STEPS.find((s) => steps[s].status === "failed" || steps[s].status === "cancelled") ?? null;
  const unfinished = STEPS.find((s) => steps[s].status !== "done" && steps[s].status !== "skipped") ?? null;
  const output = renderOutput(store);
  const budget = projectBudgetUsd(p, store.timing(), settings);
  const g = checkBudget(store, settings);
  const cmd = (c: string) => `avatarcut ${c}`;
  const fixScenes = attention.filter((a) => a.problem !== "not_animated");
  const stillScenes = attention.filter((a) => a.problem === "not_animated");

  let state: string;
  let next: NextAction;
  let exitCode: number;
  if (lock) {
    state = "running";
    exitCode = EXIT.running;
    next = { action: "wait", command: cmd(`wait ${id} --timeout 40`), needsUser: false, why: `running ${runningStep ?? "the pipeline"}${packsReady}` };
  } else if (runningStep) {
    state = "interrupted";
    exitCode = EXIT.failed;
    next = { action: "run", command: cmd(`run ${id} --detach`), needsUser: false, why: `the run stopped without finishing ${runningStep} (the process was closed); run again to continue` };
  } else if (failedStep && steps[failedStep].status === "cancelled" && /^(stopped by the user|cancelled)$/i.test(steps[failedStep].error ?? "")) {
    state = "stopped";
    exitCode = EXIT.waiting;
    next = { action: "run", command: cmd(`run ${id} --from ${failedStep} --detach`), needsUser: true, why: `the user stopped the run during ${failedStep}; run again when they say so` };
  } else if (failedStep) {
    const error = steps[failedStep].error;
    const kind = classifyError(error);
    state = "failed";
    if (kind === "aws_login") {
      exitCode = EXIT.login;
      next = { action: "aws_login", command: awsLoginCommand(error), needsUser: true, why: "the AWS sign-in expired; the user signs in, then run again" };
    } else if (kind === "heygen_login") {
      exitCode = EXIT.login;
      next = { action: "heygen_login", command: cmd("heygen-login"), needsUser: true, why: "HeyGen is not connected; the user signs in in the browser" };
    } else if (kind === "budget") {
      exitCode = EXIT.overBudget;
      next = { action: "raise_budget", command: null, needsUser: true, why: error ?? "over budget" };
    } else if (kind === "codex_limit") {
      exitCode = EXIT.failed;
      next = { action: "codex_limit", command: cmd(`run ${id} --detach`), needsUser: true, why: error ?? "Codex usage limit" };
    } else {
      exitCode = EXIT.failed;
      next = { action: "run", command: cmd(`run ${id} --from ${failedStep} --detach`), needsUser: false, why: `${failedStep} failed: ${error ?? "unknown error"}` };
    }
  } else if (unfinished && STEPS.indexOf(unfinished) > STEPS.indexOf("review") && !p.approved) {
    state = "waiting_approval";
    exitCode = EXIT.waiting;
    const issues = fixScenes.length ? ` ${fixScenes.length} scenes need attention first (${fixScenes.map((a) => a.scene).join(", ")}); \`avatarcut retry ${id} --failed\` tries them again.` : "";
    next = { action: "approve", command: cmd(`approve ${id} --detach`), needsUser: true, why: `the user checks the storyboard (\`avatarcut storyboard ${id}\`) and says to approve.${issues}${packsReady}` };
  } else if (unfinished === "render" && waitingPacks.length) {
    state = "waiting_heygen";
    exitCode = EXIT.waiting;
    next = { action: "upload_packs", command: cmd(`avatar-clip-all ${id} <folder>`), needsUser: true, why: `the user makes the HeyGen videos for ${waitingPacks.join(", ")} (\`avatarcut avatar-packs ${id}\` lists the audio files)` };
  } else if (unfinished) {
    state = "ready";
    exitCode = EXIT.done;
    next = { action: "run", command: cmd(`run ${id} --detach`), needsUser: false, why: `${unfinished} has not run yet` };
  } else {
    state = "done";
    exitCode = EXIT.done;
    next = fixScenes.length || stillScenes.length
      ? { action: "fix_scenes", command: cmd(`retry ${id} --failed --detach`), needsUser: false, why: `the video is rendered, but ${fixScenes.length} scenes need attention and ${stillScenes.length} meant to move are still pictures` }
      : { action: "done", command: null, needsUser: false, why: output ? `the video is at ${output}` : "every step is done" };
  }

  const product = p.product ? { title: p.product.title, url: p.product.url ?? null, hasImage: !!p.product.imagePath && store.exists(p.product.imagePath) } : null;
  return {
    id,
    title: p.title,
    running: !!lock,
    run: lock ? { pid: lock.pid, source: lock.source, startedAt: lock.startedAt, from: lock.from, to: lock.to } : null,
    stage: runningStep ?? unfinished,
    state,
    approved: !!p.approved,
    steps: stepView,
    scenes: beats.length,
    attention,
    waitingPacks,
    product,
    output,
    spentUsd: store.spentUsd(),
    runSpentUsd: g.spentUsd,
    budgetUsd: budget ?? null,
    lastRun,
    next,
    exitCode,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Scene edits: reopen scenes for another try, or put in a picture or clip by hand.

export function findScene(store: ProjectStore, ref: string): Beat {
  const beats = store.beats();
  const beat = beats.find((b) => b.id === ref) ?? (/^[1-9]\d*$/.test(ref) ? beats.find((b) => b.idx === Number(ref) - 1) : undefined);
  if (!beat) throw new Error(`no scene ${ref} in this project (scenes are 1 to ${beats.length})`);
  return beat;
}

/** The render has to run again after a scene changed by hand. */
export function renderStale(store: ProjectStore, why: string): void {
  if (store.steps().render.status !== "pending") store.updateStep("render", { status: "pending", message: why, error: null });
}

/**
 * Reopen scenes so the sourcing step makes them again. Picture scenes lose their footage; presenter scenes lose
 * only their side picture. Returns the scene numbers reopened.
 */
export function reopenScenes(store: ProjectStore, beats: Beat[]): number[] {
  for (const b of beats) {
    if (b.kind === "avatar") {
      if (!b.sourceRef.overlay) throw new Error(`scene ${b.idx + 1} is a presenter scene without a side picture; presenter clips come from HeyGen`);
      store.updateBeat(b.id, { overlayPath: null, sourceRef: { overlays: undefined, sideError: undefined } });
    } else {
      store.updateBeat(b.id, {
        status: "pending",
        assetPath: null,
        error: null,
        sourceType: null,
        sourceRef: { animated: undefined, motionError: undefined, holdOf: undefined, stillPath: undefined, clipMs: undefined, jobId: undefined, manual: undefined },
      });
    }
  }
  return beats.map((b) => b.idx + 1);
}

/** Scenes `retry --failed` reopens: failed, flagged, or a presenter scene whose side picture failed. */
export function failedScenes(store: ProjectStore): Beat[] {
  const ids = new Set(sceneIssues(store).filter((a) => a.problem !== "not_animated").map((a) => a.id));
  return store.beats().filter((b) => ids.has(b.id));
}

/**
 * The retry run: sourcing only, keeping the approval and the review result. Without this, `run --from sourcing`
 * resets review and the approval, and every scene's neighbours get re-checked.
 */
export function retryHooks(scenes: () => Beat[]): Pick<ProjectRunOptions, "prepare" | "finish" | "from" | "to"> {
  let review: StepState | null = null;
  let approved = false;
  return {
    from: "sourcing",
    to: "sourcing",
    prepare: (store) => {
      const list = scenes();
      if (!list.length) throw new Error("no scenes to retry");
      review = store.steps().review;
      approved = !!store.project().approved;
      reopenScenes(store, list);
    },
    finish: (store, r) => {
      if (review && (review.status === "done" || review.status === "skipped")) store.updateStep("review", review);
      if (approved) store.updateProject({ approved: true });
      if (r.ok) renderStale(store, "scenes were sourced again; render again to include them");
    },
  };
}

const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp"];
const CLIP_EXT = [".mp4", ".mov", ".webm"];

/**
 * Put a picture or clip of your own into a scene. On a presenter scene it replaces the side picture.
 * The old file stays on disk. Marks the render as needing a re-run.
 */
export async function setSceneMedia(store: ProjectStore, ref: string, file: string, opts: { probe?: typeof probeDurationMs } = {}): Promise<Beat> {
  const beat = findScene(store, ref);
  if (!existsSync(file)) throw new Error(`no file ${file}`);
  const ext = extname(file).toLowerCase();
  const isClip = CLIP_EXT.includes(ext);
  if (!isClip && !IMAGE_EXT.includes(ext)) throw new Error(`use a picture (${IMAGE_EXT.join(", ")}) or a clip (${CLIP_EXT.join(", ")})`);
  if (!isClip) {
    const problem = imageProblem(readFileSync(file));
    if (problem) throw new Error(`that picture is broken: ${problem}`);
  } else if (!(statSync(file).size > 0)) throw new Error("that clip is empty");
  store.ensureDir(LAYOUT.mediaDir);
  const rel = `${LAYOUT.mediaDir}/${beat.id}${beat.kind === "avatar" ? ".overlay" : ""}.manual-${Date.now().toString(36)}${ext}`;
  copyFileSync(file, store.path(rel));
  const clipMs = isClip ? await (opts.probe ?? probeDurationMs)(store.path(rel)) : undefined;
  if (isClip && !(clipMs! > 0)) throw new Error("that clip has no video length; is it a real video?");
  const updated = beat.kind === "avatar"
    ? store.updateBeat(beat.id, { overlayPath: rel, sourceRef: { overlays: [{ path: rel, isVideo: isClip, clipMs, focusX: null }], sideError: undefined } })
    : store.updateBeat(beat.id, {
      assetPath: rel,
      sourceType: "manual",
      status: "done",
      error: null,
      sourceRef: { manual: true, replacedPath: beat.assetPath, animated: isClip ? undefined : false, motionError: undefined, holdOf: undefined, stillPath: undefined, clipMs, focusX: null },
    });
  renderStale(store, `scene ${beat.idx + 1} was replaced by hand; render again to include it`);
  return updated!;
}

/**
 * Use a clip made outside avatarcut (e.g. downloaded from Muse) as the animation of a picture scene. Flash frames
 * at either end are cut, as for generated clips.
 */
export async function importMotionClip(
  store: ProjectStore,
  ref: string,
  file: string,
  opts: { provider?: "muse" | "openrouter"; trim?: boolean; probe?: typeof probeDurationMs; trimFlash?: typeof trimFlashFrames; note?: (t: string) => void } = {},
): Promise<Beat> {
  const beat = findScene(store, ref);
  if (beat.kind === "avatar") throw new Error("presenter scenes take their clips from HeyGen; use avatar-clip");
  if (!existsSync(file)) throw new Error(`no file ${file}`);
  const ext = extname(file).toLowerCase();
  if (!CLIP_EXT.includes(ext)) throw new Error(`the clip must be ${CLIP_EXT.join(", ")}`);
  const still = beat.assetPath && IMAGE_EXT.includes(extname(beat.assetPath).toLowerCase()) ? beat.assetPath : (beat.sourceRef.stillPath ?? null);
  if (!still || !store.exists(still)) throw new Error(`scene ${beat.idx + 1} has no still picture to animate; set one with \`scene set\` first`);
  store.ensureDir(LAYOUT.mediaDir);
  const rel = `${LAYOUT.mediaDir}/${beat.id}${ext}`;
  copyFileSync(file, store.path(rel));
  const probe = opts.probe ?? probeDurationMs;
  if (opts.trim !== false) {
    try {
      const before = await probe(store.path(rel));
      await (opts.trimFlash ?? trimFlashFrames)(store.path(rel), { head: true, tail: true });
      const cut = (before - (await probe(store.path(rel)))) / 1000;
      if (cut > 0.05) opts.note?.(`trimmed ${cut.toFixed(2)} s of flash frames`);
    } catch (e) {
      opts.note?.(`could not trim the clip (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const clipMs = await probe(store.path(rel));
  if (!(clipMs > 0)) throw new Error("that clip has no video length; is it a real video?");
  const updated = store.updateBeat(beat.id, {
    assetPath: rel,
    status: "done",
    error: null,
    sourceRef: { animate: true, animated: true, motionProvider: opts.provider ?? "muse", motionModel: "imported", motionError: null, stillPath: still, clipMs, manual: true },
  });
  renderStale(store, `scene ${beat.idx + 1} got an imported clip; render again to include it`);
  return updated!;
}

// ---------------------------------------------------------------------------------------------------------------
// HeyGen packs from a folder.

export interface PackMatch {
  file: string;
  pack: string | null;
  why: string;
}

/** Match video files to packs by the pack number in the file name ("pack-03.mp4", "Pack 3 final.mp4", "03.mp4"). */
export function matchPackFiles(files: string[], packIds: string[]): PackMatch[] {
  const byNum = new Map(packIds.map((id) => [Number(/(\d+)$/.exec(id)?.[1] ?? NaN), id]));
  const taken = new Set<string>();
  return files.map((file) => {
    const name = file.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
    const m = /pack[\s_-]*0*(\d+)/i.exec(name) ?? /^0*(\d+)(?:\D|$)/.exec(name);
    if (!m) return { file, pack: null, why: "no pack number in the file name" };
    const pack = byNum.get(Number(m[1])) ?? null;
    if (!pack) return { file, pack: null, why: `there is no pack ${m[1]}` };
    if (taken.has(pack)) return { file, pack: null, why: `another file is already ${pack}` };
    taken.add(pack);
    return { file, pack, why: "name" };
  });
}

export const packIdsOf = (store: ProjectStore): string[] => loadManifest(store)?.packs.map((p) => p.id) ?? [];

export function isManual(store: ProjectStore, settings: Settings): boolean {
  return avatarModeOf(store.project(), settings) === "manual";
}

export const AUTO = AUTO_STEPS;

/**
 * Stop another process's run of this project: kill it and everything it started, mark the step it was on as
 * cancelled, and drop the lock. Returns the lock that was stopped, or null when nothing was running.
 */
export function stopProject(store: ProjectStore, kill: (pid: number) => void = killTree): RunLock | null {
  const lock = activeLock(store);
  if (!lock) return null;
  if (lock.pid !== process.pid) kill(lock.pid);
  const steps = store.steps();
  for (const s of STEPS) if (steps[s].status === "running") store.updateStep(s, { status: "cancelled", error: "stopped by the user", finishedAt: nowIso() });
  appendRunLog(store, "run", `=== run stopped by the user (pid ${lock.pid})`);
  releaseLock(store, lock.pid);
  return lock;
}

/** What a run does, in a form that can be passed to a detached child process as JSON. */
export interface RunSpec {
  from?: StepName;
  to?: StepName;
  approve?: boolean;
  /** Source these scenes again (1-based numbers or ids), or every failed one; see retryHooks. */
  retry?: string[] | "failed";
}

export function runSpecOptions(spec: RunSpec): Omit<ProjectRunOptions, "source" | "log" | "signal"> {
  if (!spec.retry) return { from: spec.from, to: spec.to, approve: spec.approve };
  const retry = spec.retry;
  let store: ProjectStore | null = null;
  const hooks = retryHooks(() => (retry === "failed" ? failedScenes(store!) : retry.map((r) => findScene(store!, r))));
  const prepare = hooks.prepare!;
  return { ...hooks, prepare: (s) => prepare((store = s)) };
}

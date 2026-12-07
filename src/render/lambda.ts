import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import * as lambda from "@remotion/lambda";
import { cancelRenderOnLambda, getAwsClient } from "@remotion/lambda/client";
import { APP_ROOT, workspaceRoot } from "../core/paths.js";
import { saveSettings, settingsPath, SettingsSchema, type Settings } from "../core/settings.js";
import { Semaphore } from "../core/pool.js";
import { writeJson } from "../core/store.js";
import { compositionFrames, type Timeline } from "./timeline.js";
import { crfFor, JPEG_QUALITY, scaleFor, X264_PRESET, type RenderOptions, type RenderResult } from "./render.js";
import { deleteProjectAssets, LAMBDA_REGION, uploadAssets } from "./lambda-assets.js";
import { webpackOverride } from "./webpack.js";

type Config = Settings["render"]["lambda"];
type Deps = Partial<Pick<typeof lambda, "getOrCreateBucket" | "deployFunction" | "deploySite" | "getFunctions" | "getSites" | "deleteSite" | "deleteFunction" | "renderMediaOnLambda" | "getRenderProgress" | "downloadMedia" | "deleteRender">> & {
  cancelRenderOnLambda?: typeof cancelRenderOnLambda;
  uploadAssets?: typeof uploadAssets;
  deleteProjectAssets?: typeof deleteProjectAssets;
  save?: (patch: Partial<Config>) => void;
  wait?: (signal?: AbortSignal) => Promise<void>;
};

// Remotion selects credentials through process.env. Serialize our calls until it is restored.
const profileSlot = new Semaphore(1);
export function withProfile<T>(cfg: Config, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (cfg.region !== LAMBDA_REGION) throw new Error(`Lambda resources must be in ${LAMBDA_REGION}`);
  return profileSlot.run(async () => {
    const previous = process.env.REMOTION_AWS_PROFILE;
    const profile = previous?.trim() || cfg.profile || process.env.AWS_PROFILE?.trim();
    if (!profile || profile === "default") throw new Error("Set render.lambda.profile or REMOTION_AWS_PROFILE to a named AWS profile.");
    process.env.REMOTION_AWS_PROFILE = profile;
    try { return await fn(); }
    finally {
      if (previous === undefined) delete process.env.REMOTION_AWS_PROFILE;
      else process.env.REMOTION_AWS_PROFILE = previous;
    }
  }, { signal });
}

function saveConfig(patch: Partial<Config>): void {
  const path = settingsPath();
  const settings = SettingsSchema.parse(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
  Object.assign(settings.render.lambda, patch);
  saveSettings(settings);
}

export interface TrackedRender {
  region: typeof LAMBDA_REGION; bucketName: string; functionName: string; renderId: string;
  /** Added later; older entries have neither. */
  projectId?: string; outFile?: string; startedAt?: string;
}
export function trackedRenders(): TrackedRender[] {
  const path = join(workspaceRoot(), "lambda-renders.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
}
function trackRender(job: TrackedRender, remove = false): void {
  const path = join(workspaceRoot(), "lambda-renders.json");
  const jobs = trackedRenders().filter((j) => j.bucketName !== job.bucketName || j.renderId !== job.renderId);
  if (!remove) jobs.push(job);
  writeJson(path, jobs);
}

/** Prefer the standard Windows AWS CLI v2 install path when present, otherwise use aws on PATH. */
export const AWS_CLI = process.platform === "win32" && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, "Programs", "Amazon", "AWSCLIV2", "aws.exe")
  : "aws";

/**
 * Check the profile's AWS sign-in before hours of work end in a render. `aws login` sessions last at most 12 hours,
 * so they often lapse mid-run. Throws a message saying how to sign in again.
 */
export async function checkLambdaLogin(cfg: Config, deps: { getAwsClient?: typeof getAwsClient } = {}, signal?: AbortSignal): Promise<string> {
  return withProfile(cfg, async () => {
    const profile = process.env.REMOTION_AWS_PROFILE!;
    try {
      const { client, sdk } = (deps.getAwsClient ?? getAwsClient)({ region: LAMBDA_REGION, service: "sts" });
      const r = await client.send(new sdk.GetCallerIdentityCommand({}), { abortSignal: signal });
      return r.Account ?? "";
    } catch (e) {
      if (signal?.aborted) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      const cmd = `"${AWS_CLI}" login --profile ${profile}`;
      throw new Error(`The AWS sign-in for profile ${profile} does not work (${msg.slice(0, 160)}). Sign in with ${cmd}, then run again.`);
    }
  }, signal);
}

export async function setupLambda(cfg: Config, opts: { yes?: boolean; onNote?: (text: string) => void } = {}, deps: Deps = {}): Promise<Config> {
  opts.onNote?.(`Create/reuse a Remotion S3 bucket, ${cfg.memorySizeInMb} MB Lambda (${cfg.diskSizeInMb} MB disk, ${cfg.timeoutInSeconds} s), logs and site ${cfg.siteName} in ${cfg.region}; project assets will be public-read. AWS charges apply.`);
  if (!opts.yes) throw new Error("lambda setup creates paid AWS resources; pass --yes to continue.");
  return withProfile(cfg, async () => {
    const save = deps.save ?? saveConfig;
    const { bucketName } = await (deps.getOrCreateBucket ?? lambda.getOrCreateBucket)({ region: LAMBDA_REGION });
    save({ bucketName });
    const { functionName } = await (deps.deployFunction ?? lambda.deployFunction)({
      region: LAMBDA_REGION, createCloudWatchLogGroup: true, memorySizeInMb: cfg.memorySizeInMb,
      diskSizeInMb: cfg.diskSizeInMb, timeoutInSeconds: cfg.timeoutInSeconds,
    });
    save({ functionName });
    const { serveUrl, siteName } = await (deps.deploySite ?? lambda.deploySite)({
      region: LAMBDA_REGION, bucketName, siteName: cfg.siteName,
      entryPoint: join(APP_ROOT, "src", "remotion", "index.ts"), options: { webpackOverride },
    });
    save({ serveUrl, siteName });
    return { ...cfg, bucketName, functionName, serveUrl, siteName };
  });
}

export async function lambdaStatus(cfg: Config, deps: Deps = {}) {
  return withProfile(cfg, async () => {
    const functions = await (deps.getFunctions ?? lambda.getFunctions)({ region: LAMBDA_REGION, compatibleOnly: true });
    const sites = await (deps.getSites ?? lambda.getSites)({ region: LAMBDA_REGION, forceBucketName: cfg.bucketName });
    return { region: LAMBDA_REGION, functions, ...sites };
  });
}

export async function teardownLambda(cfg: Config, opts: { yes?: boolean; onNote?: (text: string) => void } = {}, deps: Deps = {}): Promise<void> {
  opts.onNote?.(`Delete site ${cfg.siteName}, function ${cfg.functionName ?? "(unset)"}, tracked renders and projects/ uploads in ${cfg.bucketName ?? "(unset)"} (${cfg.region}); keep the bucket and logs.`);
  if (!opts.yes) throw new Error("lambda teardown deletes AWS resources and outputs; pass --yes to continue.");
  await withProfile(cfg, async () => {
    if (cfg.bucketName) {
      for (const job of trackedRenders().filter((j) => j.bucketName === cfg.bucketName && j.region === LAMBDA_REGION)) {
        await (deps.deleteRender ?? lambda.deleteRender)({ region: LAMBDA_REGION, bucketName: job.bucketName, renderId: job.renderId });
        trackRender(job, true);
      }
      await (deps.deleteProjectAssets ?? deleteProjectAssets)(cfg.bucketName);
      await (deps.deleteSite ?? lambda.deleteSite)({ region: LAMBDA_REGION, bucketName: cfg.bucketName, siteName: cfg.siteName });
    }
    if (cfg.functionName) await (deps.deleteFunction ?? lambda.deleteFunction)({ region: LAMBDA_REGION, functionName: cfg.functionName });
    (deps.save ?? saveConfig)({ bucketName: undefined, functionName: undefined, serveUrl: undefined });
  });
}

/** Budget allowance, not an AWS quote. Actual reported compute cost goes into the ledger. */
export function estimateLambdaCost(timeline: Timeline, cfg: Config): number {
  return Math.max(0.05, timeline.durationMs / 60_000 * 0.25 * cfg.memorySizeInMb / 2048);
}

export async function renderVideoOnLambda(opts: RenderOptions & {
  config: Config; projectId: string; onCost: (row: { model: string; usd: number; estimated: boolean }) => void;
}, deps: Deps = {}): Promise<RenderResult> {
  const cfg = opts.config;
  opts.signal?.throwIfAborted();
  if (!cfg.bucketName || !cfg.functionName || !cfg.serveUrl) throw new Error("Run lambda setup --yes before rendering on Lambda.");
  const { bucketName, functionName, serveUrl } = cfg;
  const site = new URL(serveUrl);
  if (site.protocol !== "https:" || site.host !== `${bucketName}.s3.${LAMBDA_REGION}.amazonaws.com`) {
    throw new Error(`Lambda serveUrl must use its bucket in ${LAMBDA_REGION}; run lambda setup again.`);
  }
  return withProfile(cfg, async () => {
    const started = Date.now();
    const baseUrl = await (deps.uploadAssets ?? uploadAssets)({
      timeline: opts.timeline, projectId: opts.projectId, projectDir: opts.projectDir, bucketName,
      signal: opts.signal, onNote: opts.onNote,
    });
    opts.signal?.throwIfAborted();
    const timeline: Timeline = { ...opts.timeline, mode: "url", baseUrl };
    // Remotion automatically spills large inputProps to S3. forceBucketName keeps that in this bucket.
    const job = await (deps.renderMediaOnLambda ?? lambda.renderMediaOnLambda)({
      region: LAMBDA_REGION, functionName, serveUrl, forceBucketName: bucketName,
      composition: "video", inputProps: { timeline }, codec: "h264", privacy: "private",
      crf: crfFor(opts.quality), jpegQuality: JPEG_QUALITY, scale: scaleFor(opts.quality), x264Preset: X264_PRESET,
      audioBitrate: "128k", encodingMaxRate: "20M", encodingBufferSize: "40M",
      framesPerLambda: cfg.framesPerLambda, concurrency: cfg.concurrency,
      timeoutInMilliseconds: cfg.timeoutInSeconds * 1000, enableCancellation: true,
    });
    const ref: TrackedRender = { region: LAMBDA_REGION, bucketName: job.bucketName, renderId: job.renderId, functionName };
    const tracked: TrackedRender = { ...ref, projectId: opts.projectId, outFile: opts.outFile, startedAt: new Date().toISOString() };
    let cancellation: Promise<void> | undefined;
    const cancel = () => cancellation ??= (deps.cancelRenderOnLambda ?? cancelRenderOnLambda)({
      region: LAMBDA_REGION, bucketName: job.bucketName, renderId: job.renderId,
    }).catch((error: Error) => { opts.onNote?.(`Lambda cancellation failed: ${error.message}`); });
    const onAbort = () => { void cancel(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    let accrued = 0;
    let finished = false;
    try {
      trackRender(tracked);
      while (true) {
        opts.signal?.throwIfAborted();
        const progress = await (deps.getRenderProgress ?? lambda.getRenderProgress)({ ...ref });
        const cost = progress.costs.accruedSoFar;
        if (Number.isFinite(cost) && cost > accrued) {
          opts.onCost({ model: "aws/lambda", usd: cost - accrued, estimated: false });
          accrued = cost;
        }
        opts.onProgress?.(progress.overallProgress, 1);
        opts.onNote?.(`Lambda render ${(progress.overallProgress * 100).toFixed(0)}% ($${accrued.toFixed(4)})`);
        if (progress.fatalErrorEncountered) throw new Error(`Lambda render failed: ${progress.errors.map((e) => e.message).join("; ") || "unknown Remotion error"}`);
        opts.signal?.throwIfAborted();
        if (progress.done) { finished = true; break; }
        await (deps.wait ?? ((signal) => setTimeout(2000, undefined, { signal })))(opts.signal);
      }
      mkdirSync(dirname(opts.outFile), { recursive: true });
      await (deps.downloadMedia ?? lambda.downloadMedia)({
        ...ref, outPath: opts.outFile, signal: opts.signal,
      });
      if (!cfg.keepOutput) {
        await (deps.deleteRender ?? lambda.deleteRender)({ region: LAMBDA_REGION, bucketName: job.bucketName, renderId: job.renderId });
        trackRender(ref, true);
      }
      return { outFile: opts.outFile, frames: compositionFrames(timeline.durationMs, timeline.fps), seconds: (Date.now() - started) / 1000, attempts: ["Lambda"] };
    } catch (error) {
      if (!finished) await cancel();
      throw error;
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      await cancellation;
    }
  }, opts.signal);
}

/**
 * Download a Lambda render that finished after its run stopped (the run was killed, or the download failed).
 * Picks the newest tracked render of the project unless a render ID is given; deletes it from S3 unless keepOutput.
 */
export async function fetchLambdaRender(cfg: Config, opts: { projectId?: string; renderId?: string; outFile?: string; signal?: AbortSignal; onNote?: (text: string) => void }, deps: Deps = {}): Promise<{ outFile: string; renderId: string }> {
  const jobs = trackedRenders().filter((j) => (opts.renderId ? j.renderId === opts.renderId : !opts.projectId || j.projectId === opts.projectId));
  const job = jobs[jobs.length - 1];
  if (!job) throw new Error(opts.renderId ? `no tracked Lambda render ${opts.renderId}` : "no tracked Lambda render for this project; it was already downloaded or deleted");
  const outFile = opts.outFile ?? job.outFile;
  if (!outFile) throw new Error("this render was started by an older version; pass --out <file>");
  return withProfile(cfg, async () => {
    const ref: TrackedRender = { region: LAMBDA_REGION, bucketName: job.bucketName, functionName: job.functionName, renderId: job.renderId };
    const progress = await (deps.getRenderProgress ?? lambda.getRenderProgress)(ref);
    if (progress.fatalErrorEncountered) throw new Error(`that Lambda render failed: ${progress.errors.map((e) => e.message).join("; ") || "unknown Remotion error"}`);
    if (!progress.done) throw new Error(`that Lambda render is still going (${(progress.overallProgress * 100).toFixed(0)}%); try again in a minute`);
    opts.onNote?.(`downloading render ${job.renderId}`);
    mkdirSync(dirname(outFile), { recursive: true });
    await (deps.downloadMedia ?? lambda.downloadMedia)({ ...ref, outPath: outFile, signal: opts.signal });
    if (!cfg.keepOutput) {
      await (deps.deleteRender ?? lambda.deleteRender)({ region: LAMBDA_REGION, bucketName: job.bucketName, renderId: job.renderId });
      trackRender(job, true);
    }
    return { outFile, renderId: job.renderId };
  }, opts.signal);
}

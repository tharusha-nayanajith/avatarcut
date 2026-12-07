import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import * as s3 from "@aws-sdk/client-s3";
import * as lambda from "@remotion/lambda";
import { cancelRenderOnLambda, getAwsClient } from "@remotion/lambda/client";
import { loadSettings, saveSettings, SettingsSchema } from "../src/core/settings.js";
import { ProjectStore } from "../src/core/store.js";
import { APP_ROOT } from "../src/core/paths.js";
import type { StepContext } from "../src/core/context.js";
import type { Beat, Project } from "../src/core/types.js";
import { buildTimeline, type Timeline } from "../src/render/timeline.js";
import { collectAssets, deleteProjectAssets, LAMBDA_REGION, uploadAssets, uploadFiles } from "../src/render/lambda-assets.js";
import { checkLambdaLogin, estimateLambdaCost, lambdaStatus, renderVideoOnLambda, setupLambda, teardownLambda } from "../src/render/lambda.js";
import { renderVideo } from "../src/render/render.js";
import { webpackOverride } from "../src/render/webpack.js";
import { assetUrl } from "../src/remotion/util.js";
import { runRender } from "../src/steps/render.js";
import { reachesRender, runPipeline } from "../src/core/runner.js";

vi.mock("@remotion/lambda", () => ({
  getOrCreateBucket: vi.fn(), deployFunction: vi.fn(), deploySite: vi.fn(), getFunctions: vi.fn(), getSites: vi.fn(),
  deleteSite: vi.fn(), deleteFunction: vi.fn(), renderMediaOnLambda: vi.fn(), getRenderProgress: vi.fn(),
  downloadMedia: vi.fn(), deleteRender: vi.fn(),
}));
vi.mock("@remotion/lambda/client", () => ({ getAwsClient: vi.fn(), cancelRenderOnLambda: vi.fn() }));
vi.mock("../src/render/render.js", async (original) => ({ ...await original<object>(), renderVideo: vi.fn() }));

let home: string;
beforeEach(() => {
  vi.resetAllMocks();
  home = mkdtempSync(join(tmpdir(), "avatarcut-lambda-test-"));
  vi.stubEnv("AVATARCUT_HOME", home);
  vi.stubEnv("AVATARCUT_RENDER_ENGINE", "");
  vi.stubEnv("REMOTION_AWS_PROFILE", "");
  vi.stubEnv("AWS_PROFILE", "");
  vi.mocked(cancelRenderOnLambda).mockResolvedValue();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function config(patch: Record<string, unknown> = {}) {
  return SettingsSchema.parse({ render: { lambda: {
    profile: "agent-toolkit", bucketName: "remotionlambda-test", functionName: "remotion-render-test",
    serveUrl: `https://remotionlambda-test.s3.${LAMBDA_REGION}.amazonaws.com/sites/avatarcut/index.html`, ...patch,
  } } }).render.lambda;
}
const project = { id: "p_test", title: "Test movie", aspect: "16:9", script: "Some words.", textOnScreen: false } as Project;
function timeline(): Timeline {
  return buildTimeline({ project, beats: [], timing: null, ctaSlots: [], voiceMs: 1000 }).timeline;
}
function progress(patch: Partial<lambda.RenderProgress> = {}): lambda.RenderProgress {
  return { done: false, overallProgress: 0.5, costs: { accruedSoFar: 0.01 }, fatalErrorEncountered: false, errors: [], ...patch } as lambda.RenderProgress;
}
function renderFixture(patch: Record<string, unknown> = {}) {
  vi.mocked(lambda.renderMediaOnLambda).mockResolvedValue({ renderId: "job1", bucketName: "remotionlambda-test" } as lambda.RenderMediaOnLambdaOutput);
  vi.mocked(lambda.getRenderProgress).mockResolvedValue(progress({ done: true, overallProgress: 1 }));
  vi.mocked(lambda.downloadMedia).mockResolvedValue({ outputPath: join(home, "movie.mp4"), sizeInBytes: 100 });
  vi.mocked(lambda.deleteRender).mockResolvedValue({ freedBytes: 100 });
  return {
    opts: {
      config: config(patch), timeline: timeline(), projectId: project.id, projectDir: home,
      outFile: join(home, "render", "movie.mp4"), quality: "720p" as const,
      onCost: vi.fn(), onProgress: vi.fn(), onNote: vi.fn(),
    },
    deps: {
      uploadAssets: vi.fn<typeof uploadAssets>().mockResolvedValue(`https://remotionlambda-test.s3.${LAMBDA_REGION}.amazonaws.com/projects/p_test`),
      wait: vi.fn(async () => {}),
    },
  };
}

describe("Lambda settings and setup", () => {
  it("keeps local as the default and fills the Lambda prefault block", () => {
    expect(SettingsSchema.parse({}).render).toEqual({ engine: "local", lambda: {
      region: LAMBDA_REGION, memorySizeInMb: 3008, diskSizeInMb: 2048, timeoutInSeconds: 240,
      siteName: "avatarcut", keepOutput: false,
    } });
    expect(SettingsSchema.parse({ render: {} }).render.engine).toBe("local");
  });

  it("uses environment overrides without storing them", () => {
    saveSettings(SettingsSchema.parse({ render: { lambda: { profile: "saved" } } }));
    vi.stubEnv("AVATARCUT_RENDER_ENGINE", "lambda");
    vi.stubEnv("REMOTION_AWS_PROFILE", "environment");
    expect(loadSettings().render).toMatchObject({ engine: "lambda", lambda: { profile: "environment" } });
    expect(readFileSync(join(home, "settings.json"), "utf8")).not.toContain("environment");
    vi.stubEnv("AVATARCUT_RENDER_ENGINE", "invalid");
    expect(() => loadSettings()).toThrow();
  });

  it("rejects other regions and conflicting parallelism options", () => {
    expect(() => config({ region: "us-east-1" })).toThrow();
    expect(() => config({ framesPerLambda: 30, concurrency: 8 })).toThrow("not both");
  });

  it("prints a creation summary and refuses setup without --yes", async () => {
    const onNote = vi.fn();
    await expect(setupLambda(config(), { onNote })).rejects.toThrow("--yes");
    expect(onNote).toHaveBeenCalledWith(expect.stringContaining("AWS charges apply"));
    expect(lambda.getOrCreateBucket).not.toHaveBeenCalled();
  });

  it("the actual CLI also refuses setup and teardown without --yes", () => {
    for (const cmd of ["setup", "teardown"]) {
      try {
        execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "lambda", cmd], { cwd: APP_ROOT, env: process.env, stdio: "pipe", timeout: 25_000 });
        throw new Error("expected command to refuse");
      } catch (error) {
        expect((error as { stderr: Buffer }).stderr.toString()).toContain("--yes");
      }
    }
  }, 60_000);

  it("deploys in order, shares the local webpack override and saves all names", async () => {
    vi.mocked(lambda.getOrCreateBucket).mockResolvedValue({ bucketName: "remotionlambda-test", alreadyExisted: false });
    vi.mocked(lambda.deployFunction).mockResolvedValue({ functionName: "fn", alreadyExisted: false });
    vi.mocked(lambda.deploySite).mockResolvedValue({ serveUrl: config().serveUrl!, siteName: "avatarcut", stats: { uploadedFiles: 1, deletedFiles: 0, untouchedFiles: 0 } });
    const result = await setupLambda(config(), { yes: true });
    expect(lambda.getOrCreateBucket).toHaveBeenCalledWith({ region: LAMBDA_REGION });
    expect(lambda.deployFunction).toHaveBeenCalledWith({ region: LAMBDA_REGION, createCloudWatchLogGroup: true, memorySizeInMb: 3008, diskSizeInMb: 2048, timeoutInSeconds: 240 });
    expect(lambda.deploySite).toHaveBeenCalledWith(expect.objectContaining({
      entryPoint: join(APP_ROOT, "src", "remotion", "index.ts"), options: { webpackOverride }, region: LAMBDA_REGION,
    }));
    expect(vi.mocked(lambda.getOrCreateBucket).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(lambda.deployFunction).mock.invocationCallOrder[0]);
    expect(vi.mocked(lambda.deployFunction).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(lambda.deploySite).mock.invocationCallOrder[0]);
    expect(loadSettings().render.lambda).toMatchObject({ bucketName: result.bucketName, functionName: "fn", serveUrl: result.serveUrl });
    expect(process.env.REMOTION_AWS_PROFILE).toBe("");
    expect((await webpackOverride({ resolve: { extensionAlias: { ".mjs": [".mts"] } } })).resolve?.extensionAlias).toEqual({ ".mjs": [".mts"], ".js": [".tsx", ".ts", ".js"] });
  });

  it("retains partial setup state if deployment fails", async () => {
    vi.mocked(lambda.getOrCreateBucket).mockResolvedValue({ bucketName: "remotionlambda-test", alreadyExisted: false });
    vi.mocked(lambda.deployFunction).mockRejectedValue(new Error("quota exceeded"));
    await expect(setupLambda(config(), { yes: true })).rejects.toThrow("quota exceeded");
    expect(loadSettings().render.lambda.bucketName).toBe("remotionlambda-test");
    expect(lambda.deploySite).not.toHaveBeenCalled();
  });

  it("never falls back to the dead default profile", async () => {
    await expect(lambdaStatus({ ...config(), profile: undefined })).rejects.toThrow("named AWS profile");
    expect(lambda.getFunctions).not.toHaveBeenCalled();
  });

  it("uses an environment profile and restores it after a failure", async () => {
    vi.stubEnv("REMOTION_AWS_PROFILE", "override");
    vi.mocked(lambda.getFunctions).mockImplementation(async () => {
      expect(process.env.REMOTION_AWS_PROFILE).toBe("override");
      throw new Error("read failure");
    });
    await expect(lambdaStatus(config())).rejects.toThrow("read failure");
    expect(process.env.REMOTION_AWS_PROFILE).toBe("override");
  });

  it("checks the sign-in with STS under the configured profile", async () => {
    const send = vi.fn(async () => {
      expect(process.env.REMOTION_AWS_PROFILE).toBe("agent-toolkit");
      return { Account: "123456789012" };
    });
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: { GetCallerIdentityCommand: class {} } } as never);
    await expect(checkLambdaLogin(config())).resolves.toBe("123456789012");
    expect(getAwsClient).toHaveBeenCalledWith({ region: LAMBDA_REGION, service: "sts" });
  });

  it("explains how to sign in again when the session has expired", async () => {
    const send = vi.fn(async () => {
      throw new Error("Your session has expired. Please reauthenticate.");
    });
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: { GetCallerIdentityCommand: class {} } } as never);
    await expect(checkLambdaLogin(config())).rejects.toThrow(/session has expired.*login --profile agent-toolkit/);
  });

  it("status reads only functions and sites in the configured region", async () => {
    vi.mocked(lambda.getFunctions).mockResolvedValue([]);
    vi.mocked(lambda.getSites).mockResolvedValue({ sites: [], buckets: [] });
    expect(await lambdaStatus(config())).toEqual({ region: LAMBDA_REGION, functions: [], sites: [], buckets: [] });
    expect(lambda.getFunctions).toHaveBeenCalledWith({ region: LAMBDA_REGION, compatibleOnly: true });
    expect(lambda.getSites).toHaveBeenCalledWith({ region: LAMBDA_REGION, forceBucketName: config().bucketName });
    expect(lambda.getOrCreateBucket).not.toHaveBeenCalled();
  });
});

describe("Lambda assets", () => {
  it("collects every nested reference, including room tone, without duplicates", () => {
    const tl = timeline();
    tl.audioRel = "audio/voice.mp3";
    tl.beats = [{ assetRel: "media/a.png", avatarClipRel: "avatar/a.mp4", avatarStillRel: "avatar/a.png", overlayRel: "media/o.png", overlays: [{ rel: "media/other.mp4" }] }] as Timeline["beats"];
    tl.cta = { imageRel: "plug/a.png", posterRel: "plug/poster.png", more: [{ imageRel: "plug/more.png" }, { imageRel: "media/a.png" }] } as Timeline["cta"];
    expect(collectAssets(tl)).toEqual([
      "_assets/roomtone.mp3", "audio/voice.mp3", "avatar/a.mp4", "avatar/a.png", "media/a.png", "media/o.png", "media/other.mp4", "plug/a.png", "plug/more.png", "plug/poster.png",
    ]);
    tl.beats.push({ assetRel: "missing.png", missing: true } as Timeline["beats"][number]);
    expect(collectAssets(tl)).not.toContain("missing.png");
  });

  it.each(["../outside.png", "C:/outside.png", "/outside.png", "media/../../outside.png"])("rejects unsafe asset path %s", (audioRel) => {
    expect(() => collectAssets({ ...timeline(), audioRel })).toThrow("safe relative path");
  });

  it("keeps S3 keys raw, encodes spaces and unicode once in assetUrl, and skips matching size and hash", async () => {
    const tl = timeline();
    tl.audioRel = "media/space café 東京.mp3";
    const assetsDir = join(home, "shared");
    mkdirSync(assetsDir);
    mkdirSync(join(home, "media"));
    writeFileSync(join(assetsDir, "roomtone.mp3"), "tone");
    writeFileSync(join(home, tl.audioRel), "voice");
    const saved = new Map<string, { ContentLength?: number; Metadata?: Record<string, string> }>();
    const send = vi.fn(async (command: s3.HeadObjectCommand | s3.PutObjectCommand) => {
      const Key = command.input.Key!;
      if (command instanceof s3.HeadObjectCommand) {
        if (saved.has(Key)) return saved.get(Key);
        throw Object.assign(new Error("missing"), { name: "NotFound" });
      }
      const input = command.input as s3.PutObjectCommandInput;
      const chunks = [];
      for await (const chunk of input.Body as AsyncIterable<Buffer>) chunks.push(chunk);
      expect(input.Metadata?.sha256).toBe(createHash("sha256").update(Buffer.concat(chunks)).digest("hex"));
      expect(input.ACL).toBe("public-read");
      saved.set(Key, { ContentLength: input.ContentLength, Metadata: input.Metadata });
      return {};
    });
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: s3 } as never);
    const args = { timeline: tl, projectId: project.id, projectDir: home, bucketName: "remotionlambda-test", assetsDir };
    const baseUrl = await uploadAssets(args);
    const url = assetUrl({ ...tl, baseUrl }, tl.audioRel);
    expect(url).toBe(`${baseUrl}/media/space%20caf%C3%A9%20%E6%9D%B1%E4%BA%AC.mp3`);
    expect(decodeURIComponent(new URL(url).pathname.slice(1))).toBe(`projects/${project.id}/${tl.audioRel}`);
    expect(saved.has(`projects/${project.id}/_assets/roomtone.mp3`)).toBe(true);
    await uploadAssets(args);
    expect(send.mock.calls.filter(([c]) => c instanceof s3.PutObjectCommand)).toHaveLength(2);
    writeFileSync(join(home, tl.audioRel), "other"); // Same size, different hash.
    await uploadAssets(args);
    expect(send.mock.calls.filter(([c]) => c instanceof s3.PutObjectCommand)).toHaveLength(3);
    saved.set(`projects/${project.id}/${tl.audioRel}`, { ContentLength: 99, Metadata: saved.get(`projects/${project.id}/${tl.audioRel}`)!.Metadata });
    await uploadAssets(args);
    expect(send.mock.calls.filter(([c]) => c instanceof s3.PutObjectCommand)).toHaveLength(4);
    expect(getAwsClient).toHaveBeenCalledWith({ region: LAMBDA_REGION, service: "s3" });
  });

  it("uploads files ahead of the render one by one: a bad file fails alone and a matching one is skipped", async () => {
    mkdirSync(join(home, "media"));
    writeFileSync(join(home, "media/a.png"), "a");
    writeFileSync(join(home, "media/same.png"), "same");
    const sha = createHash("sha256").update("same").digest("hex");
    const send = vi.fn(async (command: s3.HeadObjectCommand | s3.PutObjectCommand) => {
      if (command instanceof s3.HeadObjectCommand) {
        if (command.input.Key!.endsWith("same.png")) return { ContentLength: 4, Metadata: { sha256: sha } };
        throw Object.assign(new Error("missing"), { name: "NotFound" });
      }
      return {};
    });
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: s3 } as never);
    const r = await uploadFiles({ rels: ["media/a.png", "media/same.png", "media/gone.png", "../outside.png"], projectId: project.id, projectDir: home, bucketName: "b" });
    expect(r.done.sort()).toEqual(["media/a.png", "media/same.png"]);
    expect(r.uploaded).toBe(1);
    expect(r.failed.map((f) => f.rel).sort()).toEqual(["../outside.png", "media/gone.png"]);
    const puts = send.mock.calls.filter(([c]) => c instanceof s3.PutObjectCommand).map(([c]) => c.input.Key);
    expect(puts).toEqual([`projects/${project.id}/media/a.png`]);
  });

  it("does not treat S3 permission failures as missing objects", async () => {
    const tl = { ...timeline(), bedRel: "", audioRel: "voice.mp3" };
    writeFileSync(join(home, "voice.mp3"), "voice");
    const send = vi.fn().mockRejectedValue(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: s3 } as never);
    await expect(uploadAssets({ timeline: tl, projectId: project.id, projectDir: home, bucketName: "b" })).rejects.toThrow("denied");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refuses to upload a cut-short picture and names it", async () => {
    const tl = { ...timeline(), bedRel: "", audioRel: "voice.mp3" };
    tl.beats = [{ assetRel: "media/a.png" }] as Timeline["beats"];
    writeFileSync(join(home, "voice.mp3"), "voice");
    mkdirSync(join(home, "media"));
    writeFileSync(join(home, "media/a.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000)]));
    const send = vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { name: "NotFound" }));
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: s3 } as never);
    await expect(uploadAssets({ timeline: tl, projectId: project.id, projectDir: home, bucketName: "b" })).rejects.toThrow("media/a.png is broken");
  });

  it("paginates cleanup and reports per-object deletion failures", async () => {
    const send = vi.fn().mockResolvedValueOnce({ Contents: [{ Key: "projects/p/a" }], IsTruncated: true, NextContinuationToken: "next" })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ Contents: [{ Key: "projects/p/b" }] }).mockResolvedValueOnce({ Errors: [{ Key: "projects/p/b", Message: "denied" }] });
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: s3 } as never);
    await expect(deleteProjectAssets("b")).rejects.toThrow("projects/p/b: denied");
    expect(send.mock.calls[2][0].input).toMatchObject({ Prefix: "projects/", ContinuationToken: "next" });
  });
});

describe("Lambda rendering", () => {
  it("passes shared quality options, downloads to outFile, forwards progress and records cost once", async () => {
    const { opts, deps } = renderFixture({ framesPerLambda: 60 });
    vi.mocked(lambda.getRenderProgress).mockResolvedValueOnce(progress())
      .mockResolvedValueOnce(progress({ costs: { accruedSoFar: 0.01 } as lambda.RenderProgress["costs"] }))
      .mockResolvedValueOnce(progress({ done: true, overallProgress: 1, costs: { accruedSoFar: 0.03 } as lambda.RenderProgress["costs"] }));
    const result = await renderVideoOnLambda(opts, deps);
    expect(lambda.renderMediaOnLambda).toHaveBeenCalledWith(expect.objectContaining({
      region: LAMBDA_REGION, composition: "video", codec: "h264", privacy: "private", forceBucketName: "remotionlambda-test",
      crf: 22, jpegQuality: 92, scale: 2 / 3, x264Preset: "fast", framesPerLambda: 60,
      timeoutInMilliseconds: 240_000, enableCancellation: true,
      inputProps: { timeline: { ...opts.timeline, mode: "url", baseUrl: await deps.uploadAssets.mock.results[0].value } },
    }));
    expect(opts.onProgress.mock.calls).toEqual([[0.5, 1], [0.5, 1], [1, 1]]);
    expect(opts.onNote).toHaveBeenCalledWith(expect.stringContaining("Lambda render 100%"));
    expect(opts.onCost.mock.calls.every(([c]) => c.model === "aws/lambda" && c.estimated === false)).toBe(true);
    expect(opts.onCost.mock.calls.reduce((n, [c]) => n + c.usd, 0)).toBeCloseTo(0.03);
    expect(deps.wait).toHaveBeenCalledTimes(2);
    expect(lambda.downloadMedia).toHaveBeenCalledWith(expect.objectContaining({ outPath: opts.outFile, renderId: "job1" }));
    expect(result).toMatchObject({ outFile: opts.outFile, frames: 45 });
    expect(lambda.deleteRender).toHaveBeenCalledWith({ region: LAMBDA_REGION, bucketName: "remotionlambda-test", renderId: "job1" });
    expect(vi.mocked(lambda.downloadMedia).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(lambda.deleteRender).mock.invocationCallOrder[0]);
    expect(JSON.parse(readFileSync(join(home, "lambda-renders.json"), "utf8"))).toEqual([]);
  });

  it("polls at two-second intervals by default", async () => {
    const { opts, deps } = renderFixture();
    vi.mocked(lambda.getRenderProgress).mockResolvedValueOnce(progress()).mockResolvedValueOnce(progress({ done: true }));
    const started = Date.now();
    await renderVideoOnLambda(opts, { uploadAssets: deps.uploadAssets });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it("passes concurrency and large props intact with the bucket for Remotion's S3 spill", async () => {
    const { opts, deps } = renderFixture({ concurrency: 8 });
    opts.timeline.fontFamily = "x".repeat(250_000);
    await renderVideoOnLambda(opts, deps);
    expect(lambda.renderMediaOnLambda).toHaveBeenCalledWith(expect.objectContaining({
      concurrency: 8, framesPerLambda: undefined, forceBucketName: opts.config.bucketName,
      inputProps: { timeline: expect.objectContaining({ fontFamily: opts.timeline.fontFamily }) },
    }));
  });

  it("the installed SDK spills large props privately to the regional bucket with all AWS commands mocked", async () => {
    const actual = await vi.importActual<typeof import("@remotion/lambda/client")>("@remotion/lambda/client");
    vi.stubEnv("REMOTION_SKIP_AWS_CREDENTIALS_CHECK", "1");
    const requestHandler = { handle: async () => { throw new Error("Unexpected unmocked AWS request"); } };
    const puts: s3.PutObjectCommandInput[] = [];
    const invokes: { Payload: string }[] = [];
    const s3Client = actual.getAwsClient({ region: LAMBDA_REGION, service: "s3", requestHandler }).client;
    s3Client.middlewareStack.add(() => async (args) => {
      puts.push(args.input as s3.PutObjectCommandInput);
      return { output: { $metadata: {} }, response: {} };
    }, { step: "initialize", name: "mockS3BeforeCredentials" });
    const lambdaClient = actual.getAwsClient({ region: LAMBDA_REGION, service: "lambda", requestHandler }).client;
    lambdaClient.middlewareStack.add(() => async (args) => {
      invokes.push(args.input as { Payload: string });
      return {
        output: { $metadata: {}, StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify({ type: "success", renderId: "job1", bucketName: "remotionlambda-test" })) },
        response: {},
      };
    }, { step: "initialize", name: "mockLambdaBeforeCredentials" });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { opts, deps } = renderFixture({ concurrency: 8 });
      opts.config.functionName = "remotion-render-4-0-539-mem2048mb-disk2048mb-240sec";
      opts.timeline.fontFamily = "x".repeat(250_000);
      await renderVideoOnLambda(opts, { ...deps, renderMediaOnLambda: (input) => actual.renderMediaOnLambda({ ...input, requestHandler }) });
      expect(puts).toHaveLength(1);
      expect(puts[0]).toMatchObject({ Bucket: "remotionlambda-test", ACL: "private" });
      expect(String(puts[0].Key)).toContain("input-props/");
      expect(JSON.parse(puts[0].Body as string).timeline.fontFamily).toBe(opts.timeline.fontFamily);
      const payload = JSON.parse(invokes[0].Payload);
      expect(payload.inputProps).toMatchObject({ type: "bucket-url", bucketName: "remotionlambda-test" });
      expect(payload.bucketName).toBe("remotionlambda-test");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Uploading them to S3"));
    } finally {
      warning.mockRestore();
      s3Client.destroy();
      lambdaClient.destroy();
    }
  });

  it("cancels on abort while waiting and retains the last reported cost", async () => {
    const { opts, deps } = renderFixture();
    const ctl = new AbortController();
    deps.wait.mockImplementation(async () => { ctl.abort(new Error("user stopped")); ctl.signal.throwIfAborted(); });
    vi.mocked(lambda.getRenderProgress).mockResolvedValue(progress());
    await expect(renderVideoOnLambda({ ...opts, signal: ctl.signal }, deps)).rejects.toThrow("user stopped");
    expect(cancelRenderOnLambda).toHaveBeenCalledExactlyOnceWith({ region: LAMBDA_REGION, bucketName: "remotionlambda-test", renderId: "job1" });
    expect(opts.onCost).toHaveBeenCalledWith({ model: "aws/lambda", usd: 0.01, estimated: false });
    expect(lambda.downloadMedia).not.toHaveBeenCalled();
  });

  it("cancels when abort arrives during render submission", async () => {
    const { opts, deps } = renderFixture();
    const ctl = new AbortController();
    vi.mocked(lambda.renderMediaOnLambda).mockImplementation(async () => {
      ctl.abort(new Error("submission stopped"));
      return { renderId: "job1", bucketName: "remotionlambda-test" } as lambda.RenderMediaOnLambdaOutput;
    });
    await expect(renderVideoOnLambda({ ...opts, signal: ctl.signal }, deps)).rejects.toThrow("submission stopped");
    expect(cancelRenderOnLambda).toHaveBeenCalledTimes(1);
    expect(lambda.getRenderProgress).not.toHaveBeenCalled();
  });

  it("does no work for a pre-aborted render", async () => {
    const { opts, deps } = renderFixture();
    await expect(renderVideoOnLambda({ ...opts, signal: AbortSignal.abort(new Error("stopped")) }, deps)).rejects.toThrow("stopped");
    expect(deps.uploadAssets).not.toHaveBeenCalled();
  });

  it("surfaces fatal Remotion messages and records failed-render cost", async () => {
    const { opts, deps } = renderFixture();
    vi.mocked(lambda.getRenderProgress).mockResolvedValue(progress({ fatalErrorEncountered: true, errors: [{ message: "frame 9: image could not load" }, { message: "browser stopped" }] as lambda.RenderProgress["errors"] }));
    await expect(renderVideoOnLambda(opts, deps)).rejects.toThrow("frame 9: image could not load; browser stopped");
    expect(opts.onCost).toHaveBeenCalledTimes(1);
    expect(lambda.downloadMedia).not.toHaveBeenCalled();
    expect(lambda.deleteRender).not.toHaveBeenCalled();
  });

  it("cancels a running job if progress polling fails", async () => {
    const { opts, deps } = renderFixture();
    vi.mocked(lambda.getRenderProgress).mockRejectedValue(new Error("network down"));
    await expect(renderVideoOnLambda(opts, deps)).rejects.toThrow("network down");
    expect(cancelRenderOnLambda).toHaveBeenCalledTimes(1);
  });

  it("retains the S3 output when download fails or keepOutput is true", async () => {
    const first = renderFixture();
    vi.mocked(lambda.downloadMedia).mockRejectedValue(new Error("disk full"));
    await expect(renderVideoOnLambda(first.opts, first.deps)).rejects.toThrow("disk full");
    expect(lambda.deleteRender).not.toHaveBeenCalled();
    const second = renderFixture({ keepOutput: true });
    await renderVideoOnLambda(second.opts, second.deps);
    expect(lambda.deleteRender).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(join(home, "lambda-renders.json"), "utf8"))).toHaveLength(1);
  });

  it("teardown requires --yes and deletes tracked outputs, uploads, site and function", async () => {
    const { opts, deps } = renderFixture({ keepOutput: true });
    await renderVideoOnLambda(opts, deps);
    await expect(teardownLambda(opts.config)).rejects.toThrow("--yes");
    expect(lambda.deleteRender).not.toHaveBeenCalled();
    const deleteAssets = vi.fn<typeof deleteProjectAssets>().mockResolvedValue();
    await teardownLambda(opts.config, { yes: true }, { deleteProjectAssets: deleteAssets });
    expect(lambda.deleteRender).toHaveBeenCalledWith({ region: LAMBDA_REGION, bucketName: opts.config.bucketName, renderId: "job1" });
    expect(deleteAssets).toHaveBeenCalledWith(opts.config.bucketName);
    expect(lambda.deleteSite).toHaveBeenCalledWith({ region: LAMBDA_REGION, bucketName: opts.config.bucketName, siteName: "avatarcut" });
    expect(lambda.deleteFunction).toHaveBeenCalledWith({ region: LAMBDA_REGION, functionName: opts.config.functionName });
    expect(loadSettings().render.lambda.functionName).toBeUndefined();
  });

  it("rejects missing setup and a cross-region site before uploads", async () => {
    const { opts, deps } = renderFixture();
    await expect(renderVideoOnLambda({ ...opts, config: { ...opts.config, serveUrl: undefined } }, deps)).rejects.toThrow("lambda setup");
    await expect(renderVideoOnLambda({ ...opts, config: { ...opts.config, serveUrl: "https://other.s3.us-east-1.amazonaws.com/site" } }, deps)).rejects.toThrow(LAMBDA_REGION);
    expect(deps.uploadAssets).not.toHaveBeenCalled();
  });
});

function stepFixture(engine: "local" | "lambda" = "local"): StepContext {
  const store = ProjectStore.create({ title: "Test movie", titleImplicit: false, script: "Words.", characterId: "none", aspect: "16:9", footageSearch: false, textOnScreen: false, approved: true });
  store.saveBeats([{ id: "b1", idx: 0, startMs: 0, endMs: 1000, kind: "ai_image", sourceRef: {}, assetPath: null }] as Beat[]);
  return {
    step: "render", store, settings: SettingsSchema.parse({ render: { engine, lambda: config() } }),
    signal: new AbortController().signal, note: vi.fn(), progress: vi.fn(), cost: vi.fn(), skip: vi.fn(), llm: {} as StepContext["llm"],
  };
}

describe("AWS sign-in check before a run", () => {
  const approvedStore = (approved: boolean) =>
    ProjectStore.create({ title: "Test movie", titleImplicit: false, script: "Words.", characterId: "none", aspect: "16:9", footageSearch: false, textOnScreen: false, approved });

  it("expects a render only when the run gets past the review gate", () => {
    const s = SettingsSchema.parse({});
    expect(reachesRender(approvedStore(true), s, ["avatar", "render"])).toBe(true);
    expect(reachesRender(approvedStore(true), s, ["render"])).toBe(true);
    expect(reachesRender(approvedStore(false), s, ["avatar", "render"])).toBe(false);
    expect(reachesRender(approvedStore(true), s, ["sourcing", "review", "avatar", "render"])).toBe(false);
    expect(reachesRender(approvedStore(true), s, ["avatar"])).toBe(false);
  });

  it("fails before any step when the Lambda sign-in has expired", async () => {
    const store = approvedStore(true);
    const settings = SettingsSchema.parse({ render: { engine: "lambda", lambda: { profile: "agent-toolkit" } } });
    const checkLogin = vi.fn(async () => {
      throw new Error("The AWS sign-in for profile agent-toolkit does not work");
    });
    const r = await runPipeline(store.id, { from: "avatar", settings, checkLogin, log: () => {} });
    expect(r).toMatchObject({ ok: false, failedStep: "render", error: expect.stringMatching(/sign-in/) });
    expect(checkLogin).toHaveBeenCalledOnce();
    expect(store.steps().avatar.status).not.toBe("running");
    expect(store.steps().render.status).toBe("failed");
  });

  it("hands the finished files to the background upload after each step and waits for it before returning", async () => {
    const store = approvedStore(false);
    store.saveBeats([{
      id: "b0", idx: 0, startMs: 0, endMs: 1000, text: "", intent: "", kind: "ai_image", needsFace: 0, avatarLocked: false, styleId: null, settingId: null,
      shotPath: null, overlayPath: null, sourceType: "ai_image", sourceRef: {}, assetPath: "media/a.png", status: "done", error: null, createdAt: "", updatedAt: "",
    } as Beat]);
    store.ensureDir("media");
    writeFileSync(store.path("media/a.png"), "a");
    const added: string[] = [];
    let flushed = 0;
    const preUploader = { add: (rels: (string | null | undefined)[]) => void added.push(...rels.filter((r): r is string => !!r)), flush: async () => void flushed++ };
    const r = await runPipeline(store.id, { from: "sourcing", to: "sourcing", settings: SettingsSchema.parse({}), preflight: false, preUploader, log: () => {} });
    expect(r.ok).toBe(true);
    expect(added).toEqual(["media/a.png", "audio/voice.mp3"]);
    expect(flushed).toBe(1);
  });

  it("skips the check for local renders", async () => {
    const store = approvedStore(false);
    const checkLogin = vi.fn();
    await runPipeline(store.id, { from: "avatar", settings: SettingsSchema.parse({}), checkLogin, log: () => {} });
    expect(checkLogin).not.toHaveBeenCalled();
  });
});

describe("render step engine selection and budget", () => {
  it("still selects the local engine by default and writes the same output path", async () => {
    const ctx = stepFixture();
    vi.mocked(renderVideo).mockResolvedValue({ outFile: "", frames: 45, seconds: 1, attempts: [] });
    await runRender(ctx);
    expect(renderVideo).toHaveBeenCalledWith(expect.objectContaining({ outFile: ctx.store.path("render/test-movie-16x9.mp4") }));
    expect(lambda.renderMediaOnLambda).not.toHaveBeenCalled();
  });

  it("checks the Lambda allowance before any upload or render", async () => {
    const ctx = stepFixture("lambda");
    ctx.store.addCost({ step: "sourcing", model: "test", usd: 100, estimated: false, tokensIn: 0, tokensOut: 0 });
    expect(estimateLambdaCost(timeline(), ctx.settings.render.lambda)).toBeGreaterThan(0);
    await expect(runRender(ctx)).rejects.toThrow("protect your budget");
    expect(getAwsClient).not.toHaveBeenCalled();
    expect(lambda.renderMediaOnLambda).not.toHaveBeenCalled();
    expect(renderVideo).not.toHaveBeenCalled();
  });

  it("selects Lambda, downloads the same path and forwards its costs through ctx.cost", async () => {
    renderFixture();
    const ctx = stepFixture("lambda");
    const send = vi.fn(async (command: s3.HeadObjectCommand | s3.PutObjectCommand) => {
      if (command instanceof s3.PutObjectCommand) {
        for await (const _chunk of command.input.Body as AsyncIterable<Buffer>) { /* consume mocked upload */ }
      }
      return {};
    });
    vi.mocked(getAwsClient).mockReturnValue({ client: { send }, sdk: s3 } as never);
    await runRender(ctx);
    expect(renderVideo).not.toHaveBeenCalled();
    expect(lambda.renderMediaOnLambda).toHaveBeenCalledTimes(1);
    expect(lambda.downloadMedia).toHaveBeenCalledWith(expect.objectContaining({ outPath: ctx.store.path("render/test-movie-16x9.mp4") }));
    expect(ctx.cost).toHaveBeenCalledWith({ model: "aws/lambda", usd: 0.01, estimated: false });
    expect(ctx.progress).toHaveBeenCalledWith(1, 1);
  });
});

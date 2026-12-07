import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Beat, Project } from "../src/core/types.js";
import { loadSettings, SettingsSchema } from "../src/core/settings.js";
import { ProjectStore, writeJson } from "../src/core/store.js";
import { acquireLock, activeLock, ProjectBusyError, RUN_LOCK, RUN_LOG } from "../src/core/lock.js";
import {
  classifyError, EXIT, exitCodeOf, failedScenes, importMotionClip, matchPackFiles, projectState, reopenScenes,
  runProject, runSpecOptions, setSceneMedia, stopProject,
} from "../src/core/control.js";
import { applyDefaultProduct, productUrlProblem, saveDefaultProduct, setProjectProduct } from "../src/core/product.js";
import { cleanTargets, diskCheck, doctor } from "../src/core/doctor.js";
import { buildTimeline } from "../src/render/timeline.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(3000, 7),
  Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
]);

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "avatarcut-control-test-"));
  vi.stubEnv("AVATARCUT_HOME", home);
  vi.stubEnv("AVATARCUT_RENDER_ENGINE", "");
  vi.stubEnv("REMOTION_AWS_PROFILE", "");
  vi.stubEnv("AWS_PROFILE", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function project(patch: Partial<Project> = {}): ProjectStore {
  return ProjectStore.create({
    title: "Test", titleImplicit: false, script: "Words.", characterId: "none", aspect: "16:9",
    footageSearch: false, textOnScreen: false, approved: false, ...patch,
  });
}

let n = 0;
function beat(o: Partial<Beat> = {}): Beat {
  const idx = n++;
  return {
    id: `b${idx}`, idx, startMs: idx * 1000, endMs: idx * 1000 + 1000, text: "", intent: "", kind: "ai_image", needsFace: 0,
    avatarLocked: false, styleId: null, settingId: null, shotPath: null, overlayPath: null, sourceType: null,
    sourceRef: {}, assetPath: null, status: "done", error: null, updatedAt: "", ...o,
  } as Beat;
}

function file(name: string, body: Buffer | string = PNG): string {
  const p = join(home, "in", name);
  mkdirSync(join(home, "in"), { recursive: true });
  writeFileSync(p, body);
  return p;
}

function doneUpTo(store: ProjectStore, last: string) {
  for (const s of ["tts", "timing", "research", "beats", "sourcing", "review", "avatar", "render"]) {
    store.updateStep(s as never, { status: "done" });
    if (s === last) break;
  }
}

// ---------------------------------------------------------------------------------------------------------------

describe("run lock", () => {
  it("is held by one live process, refuses others and lets go of a dead holder", () => {
    const store = project();
    const release = acquireLock(store, { from: "tts", to: null, source: "cli" });
    expect(activeLock(store)?.pid).toBe(process.pid);
    // the same process may take it again (approve's second phase)
    expect(() => acquireLock(store, { from: "avatar", to: null, source: "cli" })).not.toThrow();
    writeFileSync(store.path(RUN_LOCK), JSON.stringify({ pid: 1, startedAt: "x", from: "tts", to: null, source: "detached" }));
    // pid 1 is never a avatarcut run on Windows; on Linux it is init, so only check the error type when alive
    const live = activeLock(store);
    if (live) {
      expect(() => acquireLock(store, { from: "tts", to: null, source: "cli" })).toThrow(ProjectBusyError);
      try {
        acquireLock(store, { from: "tts", to: null, source: "cli" });
      } catch (e) {
        expect((e as Error).message).toContain(`avatarcut wait ${store.id}`);
        expect((e as Error).message).toContain("a background run");
      }
    }
    writeFileSync(store.path(RUN_LOCK), JSON.stringify({ pid: 2 ** 30, startedAt: "x", from: "tts", to: null, source: "cli" }));
    expect(activeLock(store)).toBeNull();
    acquireLock(store, { from: "tts", to: null, source: "cli" })();
    release();
    expect(existsSync(store.path(RUN_LOCK))).toBe(false);
  });

  it("runProject logs, records the last run, releases the lock and refuses a second run", async () => {
    const store = project();
    let inside: unknown = null;
    const r = await runProject(store.id, {
      source: "cli",
      runPipeline: async (_id, o) => {
        inside = activeLock(store);
        expect(() => acquireLock(store, { from: "tts", to: null, source: "ui" })).not.toThrow(); // same pid
        o.log?.("tts", "hello");
        return { ok: true, waiting: "approval" };
      },
    });
    expect(inside).not.toBeNull();
    expect(r.exitCode).toBe(EXIT.waiting);
    expect(activeLock(store)).toBeNull();
    const log = readFileSync(store.path(RUN_LOG), "utf8");
    expect(log).toContain("[tts] hello");
    expect(log).toContain("=== run ended: waiting for your approval (exit 3)");
    expect(JSON.parse(readFileSync(store.path("logs/last-run.json"), "utf8")).exitCode).toBe(3);
  });

  it("runProject turns a throw into a failed result and still releases", async () => {
    const store = project();
    const r = await runProject(store.id, { source: "cli", runPipeline: async () => { throw new Error("boom"); } });
    expect(r).toMatchObject({ ok: false, error: "boom", exitCode: EXIT.failed });
    expect(activeLock(store)).toBeNull();
  });

  it("stopProject kills the holder, cancels the running step and drops the lock", () => {
    const store = project();
    // only a live pid counts as a holder, so the lock names this process; stopProject never kills its own pid
    writeJson(store.path(RUN_LOCK), { pid: process.pid, startedAt: "x", from: "tts", to: null, source: "detached" });
    store.updateStep("timing", { status: "running" });
    const killed: number[] = [];
    const lock = stopProject(store, (pid) => killed.push(pid));
    expect(lock?.source).toBe("detached");
    expect(killed).toEqual([]); // our own pid is never killed
    expect(store.steps().timing).toMatchObject({ status: "cancelled", error: "stopped by the user" });
    expect(activeLock(store)).toBeNull();
    expect(projectState(store.id).state).toBe("stopped");
    expect(stopProject(store)).toBeNull();
  });
});

describe("errors, exit codes and the next action", () => {
  it("classifies the errors a run stops on", () => {
    expect(classifyError("The AWS sign-in for profile agent-toolkit does not work (Your session has expired.)")).toBe("aws_login");
    expect(classifyError("HeyGen is not connected. Run `avatarcut heygen-login`.")).toBe("heygen_login");
    expect(classifyError("Stopped to protect your budget: $5.10 of $5.00")).toBe("budget");
    expect(classifyError("You've hit your usage limit. Try again at 3pm.")).toBe("codex_limit");
    expect(classifyError("ffmpeg exited 1")).toBe("other");
    expect(classifyError(null)).toBe("other");
  });

  it("maps results to exit codes", () => {
    expect(exitCodeOf({ ok: true })).toBe(EXIT.done);
    expect(exitCodeOf({ ok: true, waiting: "heygen" })).toBe(EXIT.waiting);
    expect(exitCodeOf({ ok: false, error: "Set render.lambda.profile or REMOTION_AWS_PROFILE" })).toBe(EXIT.login);
    expect(exitCodeOf({ ok: false, error: "budget exceeded" })).toBe(EXIT.overBudget);
    expect(exitCodeOf({ ok: false, error: "x" })).toBe(EXIT.failed);
  });

  it("says what to do next at each stage", () => {
    const store = project();
    expect(projectState(store.id)).toMatchObject({ state: "ready", exitCode: 0, next: { action: "run", needsUser: false } });

    doneUpTo(store, "sourcing");
    store.updateStep("review", { status: "failed", error: "The AWS sign-in for profile agent-toolkit does not work (expired). Sign in with \"aws\" login --profile agent-toolkit, then run again." });
    const aws = projectState(store.id);
    expect(aws).toMatchObject({ state: "failed", exitCode: EXIT.login, next: { action: "aws_login", needsUser: true } });

    store.updateStep("review", { status: "done", error: null });
    store.saveBeats([beat({ status: "needs_attention", error: "no picture" }), beat()]);
    const gate = projectState(store.id);
    expect(gate).toMatchObject({ state: "waiting_approval", exitCode: EXIT.waiting, next: { action: "approve", needsUser: true } });
    expect(gate.next.why).toContain("retry");
    expect(gate.attention.map((a) => a.scene)).toEqual([1]);

    store.updateProject({ approved: true });
    doneUpTo(store, "render");
    const done = projectState(store.id);
    expect(done.state).toBe("done");
    expect(done.next.action).toBe("fix_scenes");
  });

  it("flags a run that was killed mid-step as interrupted", () => {
    const store = project();
    store.updateStep("tts", { status: "running" });
    expect(projectState(store.id)).toMatchObject({ state: "interrupted", exitCode: EXIT.failed });
  });
});

describe("retry", () => {
  it("reopens picture scenes and only the side picture of presenter scenes", () => {
    const store = project();
    store.saveBeats([
      beat({ assetPath: "media/a.png", sourceRef: { animated: true, stillPath: "media/a.still.png" } }),
      beat({ kind: "avatar", assetPath: "avatar/x.mp4", overlayPath: "media/side.png", sourceRef: { overlay: { prompt: "p" } as never, sideError: "failed" } }),
      beat({ kind: "avatar", assetPath: "avatar/y.mp4" }),
    ]);
    const [a, side, bare] = store.beats();
    expect(reopenScenes(store, [a, side])).toEqual([1, 2]);
    expect(store.beat(a.id)).toMatchObject({ status: "pending", assetPath: null });
    expect(store.beat(a.id)!.sourceRef.animated).toBeUndefined();
    expect(store.beat(side.id)).toMatchObject({ overlayPath: null, assetPath: "avatar/x.mp4" });
    expect(() => reopenScenes(store, [bare])).toThrow(/presenter scene without a side picture/);
  });

  it("keeps the approval and the review result, and marks the render stale", async () => {
    const store = project({ approved: true });
    doneUpTo(store, "render");
    store.saveBeats([beat({ status: "failed", error: "x", assetPath: null }), beat({ assetPath: "media/ok.png" })]);
    expect(failedScenes(store).map((b) => b.idx)).toEqual([0]);
    const r = await runProject(store.id, {
      source: "cli",
      ...runSpecOptions({ retry: "failed" }),
      runPipeline: async (_id, o) => {
        expect(o).toMatchObject({ from: "sourcing", to: "sourcing" });
        expect(store.beats()[0].status).toBe("pending");
        // the runner resets later steps and the approval when it re-runs sourcing
        store.updateProject({ approved: false });
        store.updateStep("review", { status: "pending" });
        return { ok: true };
      },
    });
    expect(r.ok).toBe(true);
    expect(store.project().approved).toBe(true);
    expect(store.steps().review.status).toBe("done");
    expect(store.steps().render.status).toBe("pending");
  });

  it("refuses an empty retry", async () => {
    const store = project();
    const r = await runProject(store.id, { source: "cli", ...runSpecOptions({ retry: "failed" }), runPipeline: async () => ({ ok: true }) });
    expect(r).toMatchObject({ ok: false, error: "no scenes to retry" });
  });
});

describe("scene set and motion import", () => {
  it("puts a picture into a picture scene by number, and into a presenter scene's side", async () => {
    const store = project();
    doneUpTo(store, "render");
    store.saveBeats([beat({ assetPath: "media/old.png" }), beat({ kind: "avatar", assetPath: "avatar/c.mp4" })]);
    const b = await setSceneMedia(store, "1", file("mine.png"));
    expect(b).toMatchObject({ sourceType: "manual", status: "done" });
    expect(b.assetPath).toMatch(/^media\/b\d+\.manual-.+\.png$/);
    expect(store.exists(b.assetPath!)).toBe(true);
    expect(b.sourceRef.replacedPath).toBe("media/old.png");
    expect(store.steps().render.status).toBe("pending");

    const side = await setSceneMedia(store, store.beats()[1].id, file("side.mp4", "x"), { probe: async () => 4000 });
    expect(side.assetPath).toBe("avatar/c.mp4");
    expect(side.overlayPath).toMatch(/\.overlay\.manual-.+\.mp4$/);
    expect(side.sourceRef.overlays?.[0]).toMatchObject({ isVideo: true, clipMs: 4000 });
  });

  it("rejects missing scenes, odd files and broken pictures", async () => {
    const store = project();
    store.saveBeats([beat()]);
    await expect(setSceneMedia(store, "9", file("a.png"))).rejects.toThrow(/no scene 9 .*1 to 1/);
    await expect(setSceneMedia(store, "1", file("a.gif"))).rejects.toThrow(/use a picture/);
    await expect(setSceneMedia(store, "1", file("cut.png", PNG.subarray(0, 1000)))).rejects.toThrow(/broken/);
  });

  it("imports a Muse clip as the animation of a still scene", async () => {
    const store = project();
    store.ensureDir("media");
    writeFileSync(store.path("media/still.png"), PNG);
    store.saveBeats([beat({ assetPath: "media/still.png" }), beat({ kind: "avatar" })]);
    const lengths = [5000, 4800, 4800];
    const b = await importMotionClip(store, "1", file("muse.mp4", "x"), { probe: async () => lengths.shift()!, trimFlash: async () => 0 });
    expect(b.assetPath).toBe(`media/${b.id}.mp4`);
    expect(b.sourceRef).toMatchObject({ animated: true, motionProvider: "muse", motionModel: "imported", stillPath: "media/still.png", clipMs: 4800 });
    await expect(importMotionClip(store, "2", file("m.mp4", "x"))).rejects.toThrow(/HeyGen/);
  });
});

describe("matchPackFiles", () => {
  const packs = ["pack-01", "pack-02", "pack-03", "pack-10"];
  it("matches pack numbers in the names and explains the rest", () => {
    const r = matchPackFiles(["/d/pack-02.mp4", "/d/Pack 3 final.mp4", "/d/10.mp4", "/d/7.mp4", "/d/intro.mp4", "/d/pack_2 again.mp4"], packs);
    expect(r.map((m) => m.pack)).toEqual(["pack-02", "pack-03", "pack-10", null, null, null]);
    expect(r[3].why).toContain("no pack 7");
    expect(r[4].why).toContain("no pack number");
    expect(r[5].why).toContain("already pack-02");
  });
});

describe("product defaults", () => {
  it("checks the url", () => {
    expect(productUrlProblem(null)).toBeNull();
    expect(productUrlProblem("https://breadbook.shop/book")).toBeNull();
    expect(productUrlProblem("not a url")).not.toBeNull();
  });

  it("saves a default once and gives every new project its own copy of the picture", () => {
    const d = saveDefaultProduct({ title: "The Bread Book", url: "https://breadbook.shop/bread", image: file("card.png") });
    expect(d.imagePath && existsSync(d.imagePath)).toBe(true);
    const store = project({ product: null });
    const p = applyDefaultProduct(store, loadSettings())!;
    expect(p).toMatchObject({ title: "The Bread Book", url: "https://breadbook.shop/bread" });
    // project-relative, so Lambda renders can upload it
    expect(p.imagePath).not.toMatch(/^[a-z]:|^[\\/]/i);
    expect(store.exists(p.imagePath!)).toBe(true);
    // a project that already has one keeps it
    setProjectProduct(store, { title: "Other" });
    expect(applyDefaultProduct(store, loadSettings())!.title).toBe("Other");
  });

  it("the timeline draws the plug once a product is set, and tells how to set one otherwise", () => {
    const base = { id: "p1", title: "T", aspect: "16:9", script: "x", textOnScreen: false } as Project;
    const beats = [beat({ assetPath: "media/a.png", sourceRef: { plug: true } })];
    const none = buildTimeline({ project: { ...base, product: null }, beats, timing: null, ctaSlots: [] });
    expect(none.timeline.cta).toBeNull();
    expect(none.warnings.join()).toContain("avatarcut product set p1");
    const some = buildTimeline({ project: { ...base, product: { title: "Book", url: "https://breadbook.shop", imagePath: "product/card.png" } }, beats, timing: null, ctaSlots: [] });
    expect(some.timeline.cta?.title).toBe("Book");
    expect(some.timeline.plugs.length).toBe(1);
  });
});

describe("doctor and clean", () => {
  it("grades free disk space", () => {
    expect(diskCheck("d", "/x", 500 * 1024 ** 2).level).toBe("fail");
    expect(diskCheck("d", "/x", 2 * 1024 ** 3).level).toBe("warn");
    expect(diskCheck("d", "/x", 10 * 1024 ** 3).level).toBe("ok");
    expect(diskCheck("d", "/x", null).level).toBe("warn");
  });

  it("reports a failed AWS sign-in with the command to fix it", async () => {
    const settings = SettingsSchema.parse({ render: { engine: "lambda" }, });
    const checks = await doctor(settings, {
      bin: async (name) => ({ name, level: "ok", detail: "v1" }),
      free: () => 50 * 1024 ** 3,
      awsLogin: async () => { throw new Error("The AWS sign-in for profile agent-toolkit does not work (expired). Sign in with \"aws\" login --profile agent-toolkit, then run again."); },
    });
    const aws = checks.find((c) => c.name.startsWith("aws"))!;
    expect(aws.level).toBe("fail");
    expect(aws.fix).toContain("login --profile agent-toolkit");
    expect(checks.find((c) => c.name === "default product")?.level).toBe("warn");
  });

  it("finds old temp folders, dead half-written files and old Codex copies, and skips running projects", () => {
    const now = Date.now();
    const old = (p: string, hours: number) => utimesSync(p, (now - hours * 3600_000) / 1000, (now - hours * 3600_000) / 1000);
    const tmp = join(home, "tmp");
    for (const d of ["avatarcut-0jQ45F", "avatarcut-stt-9oRgHv", "avatarcut-bundle-a1B2c3", "avatarcut-NewOne", "other-old", "avatarcut-src-backup-202611031657", "avatarcut-stt-x"]) {
      mkdirSync(join(tmp, d), { recursive: true });
      if (d !== "avatarcut-NewOne") old(join(tmp, d), 3);
    }
    const codex = join(home, "codex");
    mkdirSync(codex);
    writeFileSync(join(codex, "a.png"), "x");
    writeFileSync(join(codex, "b.png"), "x");
    old(join(codex, "a.png"), 48);

    const idle = project();
    writeFileSync(idle.path(`beats.json.${2 ** 30}.tmp`), "half");
    writeFileSync(idle.path(`beats.json.${process.pid}.tmp`), "being written");
    const busy = project();
    writeFileSync(busy.path(`beats.json.${2 ** 30}.tmp`), "half");
    writeJson(busy.path(RUN_LOCK), { pid: process.pid, startedAt: "x", from: "tts", to: null, source: "cli" });

    const items = cleanTargets({ now, tmp, codexImages: codex }).map((i) => i.path);
    expect(items).toContain(join(tmp, "avatarcut-0jQ45F"));
    expect(items).toContain(join(tmp, "avatarcut-stt-9oRgHv"));
    expect(items).toContain(join(tmp, "avatarcut-bundle-a1B2c3"));
    expect(items).not.toContain(join(tmp, "avatarcut-NewOne"));
    expect(items).not.toContain(join(tmp, "other-old"));
    // Folders the user named themselves are kept, even when they start with avatarcut-.
    expect(items).not.toContain(join(tmp, "avatarcut-src-backup-202611031657"));
    expect(items).not.toContain(join(tmp, "avatarcut-stt-x"));
    expect(items).toContain(join(codex, "a.png"));
    expect(items).not.toContain(join(codex, "b.png"));
    expect(items).toContain(idle.path(`beats.json.${2 ** 30}.tmp`));
    expect(items).not.toContain(idle.path(`beats.json.${process.pid}.tmp`));
    expect(items.some((p) => p.startsWith(busy.dir))).toBe(false);
  });
});

describe("lambda fetch", () => {
  const cfg = () => SettingsSchema.parse({ render: { lambda: { profile: "agent-toolkit", bucketName: "bkt", functionName: "fn", serveUrl: "https://x" } } }).render.lambda;
  const track = (jobs: object[]) => writeJson(join(home, "lambda-renders.json"), jobs);

  it("downloads the newest finished render of the project and forgets it", async () => {
    const { fetchLambdaRender, trackedRenders } = await import("../src/render/lambda.js");
    const out = join(home, "out", "v.mp4");
    track([
      { region: "ap-southeast-2", bucketName: "bkt", functionName: "fn", renderId: "r1", projectId: "p1", outFile: join(home, "old.mp4") },
      { region: "ap-southeast-2", bucketName: "bkt", functionName: "fn", renderId: "r2", projectId: "p1", outFile: out },
      { region: "ap-southeast-2", bucketName: "bkt", functionName: "fn", renderId: "r3", projectId: "p2", outFile: join(home, "p2.mp4") },
    ]);
    const downloadMedia = vi.fn(async () => ({}) as never);
    const deleteRender = vi.fn(async () => ({ freedBytes: 0 }));
    const r = await fetchLambdaRender(cfg(), { projectId: "p1" }, {
      getRenderProgress: async () => ({ done: true, fatalErrorEncountered: false, errors: [], overallProgress: 1 }) as never,
      downloadMedia, deleteRender,
    });
    expect(r).toEqual({ outFile: out, renderId: "r2" });
    expect(downloadMedia).toHaveBeenCalledWith(expect.objectContaining({ renderId: "r2", outPath: out }));
    expect(deleteRender).toHaveBeenCalled();
    expect(trackedRenders().map((j) => j.renderId)).toEqual(["r1", "r3"]);
  });

  it("says when the render is still going or unknown", async () => {
    const { fetchLambdaRender } = await import("../src/render/lambda.js");
    await expect(fetchLambdaRender(cfg(), { projectId: "nope" })).rejects.toThrow(/no tracked Lambda render/);
    track([{ region: "ap-southeast-2", bucketName: "bkt", functionName: "fn", renderId: "r1", projectId: "p1", outFile: join(home, "v.mp4") }]);
    await expect(fetchLambdaRender(cfg(), { projectId: "p1" }, {
      getRenderProgress: async () => ({ done: false, fatalErrorEncountered: false, errors: [], overallProgress: 0.42 }) as never,
    })).rejects.toThrow(/still going \(42%\)/);
  });
});

describe("HeyGen packs right after planning", () => {
  it("writes the packs in manual mode, says so, and keeps going when it fails", async () => {
    const { packsAfterPlanning } = await import("../src/core/runner.js");
    const settings = SettingsSchema.parse({});
    const lines: string[] = [];
    const log = (_s: string, l: string) => void lines.push(l);
    const build = vi.fn().mockResolvedValue({ manifest: { packs: [{ durationMs: 30_000 }, { durationMs: 20_000 }] }, fresh: true });

    await packsAfterPlanning(project({ avatarMode: "api" }), settings, new AbortController().signal, log, build);
    expect(build).not.toHaveBeenCalled();

    const store = project({ avatarMode: "manual" });
    await packsAfterPlanning(store, settings, new AbortController().signal, log, build);
    expect(build).toHaveBeenCalledOnce();

    build.mockRejectedValueOnce(new Error("ffmpeg broke"));
    await packsAfterPlanning(store, settings, new AbortController().signal, log, build);
    expect(lines.at(-1)).toContain("could not be written yet (ffmpeg broke)");
  });
});

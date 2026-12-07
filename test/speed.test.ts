import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Semaphore } from "../src/core/pool.js";
import { SettingsSchema } from "../src/core/settings.js";
import { ProjectStore } from "../src/core/store.js";
import { codexExecArgs, codexImageLimit, CODEX_IMAGE_CONCURRENCY, LOW_MEMORY_BYTES } from "../src/source/codex.js";
import { preUploader, projectFiles } from "../src/render/preupload.js";
import type { Beat } from "../src/core/types.js";

let home: string;
const oldHome = process.env.AVATARCUT_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "avatarcut-speed-test-"));
  process.env.AVATARCUT_HOME = home;
});
afterAll(() => {
  if (oldHome === undefined) delete process.env.AVATARCUT_HOME;
  else process.env.AVATARCUT_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe("codex picture runs", () => {
  it("skip the user's config and pass the model and effort themselves", () => {
    expect(codexExecArgs({ model: "gpt-6-luna", effort: "low", referencePaths: ["a.png"] })).toEqual([
      "exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--json", "-s", "workspace-write",
      "-m", "gpt-6-luna", "-c", 'model_reasoning_effort="low"', "-i", "a.png", "-",
    ]);
    expect(codexExecArgs({})).not.toContain("-m");
  });

  it("defaults to gpt-6-luna at low effort", () => {
    expect(SettingsSchema.parse({}).codex).toMatchObject({ imageModel: "gpt-6-luna", imageEffort: "low" });
  });

  it("run three at once, two when memory is low, or a fixed number from the environment", () => {
    expect(codexImageLimit(LOW_MEMORY_BYTES * 2, 0)).toBe(CODEX_IMAGE_CONCURRENCY);
    expect(codexImageLimit(LOW_MEMORY_BYTES - 1, 0)).toBe(Math.min(2, CODEX_IMAGE_CONCURRENCY));
    expect(codexImageLimit(1, 5)).toBe(5);
  });
});

describe("Semaphore with a changing limit", () => {
  it("reads the limit each time, closing slots when it drops and opening them when it rises", async () => {
    let limit = 3;
    const sem = new Semaphore(() => limit);
    let active = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    const job = () => sem.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => gates.push(r));
      active--;
    });
    const all = Array.from({ length: 6 }, job);
    await Promise.resolve();
    expect(active).toBe(3);
    limit = 1;
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(active).toBe(2); // the freed slot stays closed
    gates.shift()!();
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(active).toBe(1);
    limit = 3;
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(active).toBe(2); // both waiters let in
    while (gates.length) gates.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    while (gates.length) gates.shift()!();
    await Promise.all(all);
    expect(peak).toBe(3);
  });

  it("never drops below one slot", async () => {
    const sem = new Semaphore(() => 0);
    await expect(sem.run(async () => 7)).resolves.toBe(7);
  });
});

function store(beats: Partial<Beat>[]) {
  const s = ProjectStore.create({ title: "Up", titleImplicit: false, script: "x", characterId: "none", aspect: "16:9", footageSearch: false, textOnScreen: false, approved: false });
  s.saveBeats(beats.map((b, idx) => ({
    id: `b${idx}`, idx, startMs: 0, endMs: 1000, text: "", intent: "", kind: "ai_image", needsFace: 0, avatarLocked: false, styleId: null, settingId: null,
    shotPath: null, overlayPath: null, sourceType: null, sourceRef: {}, assetPath: null, status: "done", error: null, createdAt: "", updatedAt: "", ...b,
  }) as Beat));
  s.ensureDir("media");
  s.ensureDir("audio");
  return s;
}
const lambdaSettings = (bucketName?: string) => SettingsSchema.parse({ render: { engine: "lambda", lambda: { profile: "agent-toolkit", bucketName } } });
const direct = async <T>(_cfg: unknown, fn: () => Promise<T>) => fn();

describe("pre-upload to S3", () => {
  it("is off for a local render or without a bucket", () => {
    const s = store([]);
    const base = { store: s, signal: new AbortController().signal, note: () => {} };
    expect(preUploader({ ...base, settings: SettingsSchema.parse({}) })).toBeNull();
    expect(preUploader({ ...base, settings: lambdaSettings() })).toBeNull();
  });

  it("lists the beats' files and the voice the render uses", () => {
    const s = store([{ assetPath: "media/a.png", shotPath: "avatar/s.png", overlayPath: "media/o.png", sourceRef: { overlays: [{ path: "media/o2.png", isVideo: false }] } }]);
    expect(projectFiles(s)).toEqual(["media/a.png", "avatar/s.png", "media/o.png", "media/o2.png", "audio/voice.mp3"]);
  });

  it("uploads existing files once, again after they change, and leaves missing ones out", async () => {
    const s = store([]);
    writeFileSync(s.path("media/a.png"), "a");
    writeFileSync(s.path("media/b.png"), "b");
    const upload = vi.fn(async (o: { rels: string[] }) => ({ done: o.rels, uploaded: o.rels.length, failed: [] }));
    const up = preUploader({ store: s, settings: lambdaSettings("bucket"), signal: new AbortController().signal, note: () => {} }, { upload: upload as never, withProfile: direct })!;
    up.add(["media/a.png", "media/b.png", "media/missing.png", null, "media/a.png"]);
    await up.flush();
    expect(upload.mock.calls.flatMap(([o]) => o.rels).sort()).toEqual(["media/a.png", "media/b.png"]);
    up.add(["media\a.png", "media/b.png"]);
    await up.flush();
    expect(upload).toHaveBeenCalledTimes(1);
    writeFileSync(s.path("media/a.png"), "a changed");
    utimesSync(s.path("media/a.png"), new Date(), new Date(Date.now() + 5000));
    up.add(["media/a.png"]);
    await up.flush();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1][0]).toMatchObject({ rels: ["media/a.png"], projectId: s.id, bucketName: "bucket" });
  });

  it("notes the first failed file once and stops for good on a sign-in error", async () => {
    const s = store([]);
    for (const f of ["a", "b", "c"]) writeFileSync(s.path(`media/${f}.png`), f);
    const notes: string[] = [];
    const upload = vi.fn(async (o: { rels: string[] }) => ({ done: [], uploaded: 0, failed: o.rels.map((rel) => ({ rel, error: "denied" })) }));
    let calls = 0;
    const withProfile = async <T>(_cfg: unknown, fn: () => Promise<T>) => {
      if (++calls === 3) throw new Error("Set render.lambda.profile");
      return fn();
    };
    const up = preUploader({ store: s, settings: lambdaSettings("bucket"), signal: new AbortController().signal, note: (t) => void notes.push(t) }, { upload: upload as never, withProfile })!;
    up.add(["media/a.png"]);
    await up.flush();
    up.add(["media/b.png"]);
    await up.flush();
    up.add(["media/c.png"]);
    await up.flush();
    up.add(["media/a.png"]);
    await up.flush();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/could not upload media\/a.png to S3 ahead of the render \(denied\)/);
    expect(notes[1]).toMatch(/stopped uploading files to S3 ahead of the render \(Set render.lambda.profile\)/);
  });
});

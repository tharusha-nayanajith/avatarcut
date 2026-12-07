import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SettingsSchema } from "../src/core/settings.js";
import { ProjectStore } from "../src/core/store.js";
import { codexUsage, codexUsageCheck, preflight } from "../src/core/doctor.js";
import { runPipeline } from "../src/core/runner.js";
import { checkMuseLogin } from "../src/source/muse.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "avatarcut-preflight-test-"));
  vi.stubEnv("AVATARCUT_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const GB = 1024 ** 3;
const now = Date.parse("2026-11-08T03:00:00Z");
const secs = (iso: string) => Math.round(Date.parse(iso) / 1000);
const limits = (primary: number, weekly: number) =>
  JSON.stringify({ rate_limits: { limit_id: "codex", limit_name: null, primary: { used_percent: primary, window_minutes: 300, resets_at: secs("2026-11-08T06:00:00Z") }, secondary: { used_percent: weekly, window_minutes: 10080, resets_at: secs("2026-11-11T14:00:00Z") } } });

describe("Codex plan usage", () => {
  it("reads the last report that has numbers, skipping empty ones", () => {
    const dir = join(home, "codex", "sessions", "2026", "11", "08");
    mkdirSync(dir, { recursive: true });
    const empty = JSON.stringify({ rate_limits: { limit_id: "codex", limit_name: null, primary: null, secondary: null } });
    writeFileSync(join(dir, "rollout-a.jsonl"), [limits(10, 50), limits(20, 97), empty].join("\n"));
    const u = codexUsage(join(home, "codex"), now)!;
    expect(u.map((x) => x.usedPercent)).toEqual([20, 97]);
    expect(codexUsageCheck(u)).toMatchObject({ level: "warn", detail: expect.stringContaining("97% of the weekly limit") });
    expect(codexUsageCheck([{ usedPercent: 100, windowMinutes: 300, resetsAt: new Date(now + 3600_000) }])).toMatchObject({ level: "fail" });
    expect(codexUsage(join(home, "codex"), Date.parse("2026-11-12T00:00:00Z"))).toEqual([]);
    expect(codexUsage(join(home, "nothing"), now)).toBeNull();
  });
});

describe("preflight", () => {
  const s = SettingsSchema.parse({ codex: { images: true }, motionProvider: "muse", muse: { email: "a@b.c" } });

  it("checks Codex and Muse only when sourcing is about to run", async () => {
    const codexLogin = vi.fn(async () => {});
    const museLogin = vi.fn(async () => {});
    const deps = { free: () => 50 * GB, codexLogin, museLogin, codexUsage: () => [] };
    expect((await preflight(s, ["avatar", "render"], undefined, deps)).map((c) => c.name)).toEqual(["disk"]);
    expect(codexLogin).not.toHaveBeenCalled();
    const all = await preflight(s, ["beats", "sourcing", "review"], undefined, deps);
    expect(all.map((c) => [c.name, c.level])).toEqual([["disk", "ok"], ["codex plan limit", "ok"], ["muse", "ok"]]);
    expect(codexLogin).toHaveBeenCalledOnce();
    expect(museLogin).toHaveBeenCalledOnce();
  });

  it("stops the run before the first step when Codex is signed out or the disk is full", async () => {
    const store = ProjectStore.create({ title: "t", script: "hello", aspect: "9:16" } as any);
    const lines: string[] = [];
    const r = await runPipeline(store.id, {
      settings: s,
      log: (_s, l) => void lines.push(l),
      preflight: (set, steps) => preflight(set, steps, undefined, {
        free: () => 0.5 * GB,
        codexLogin: async () => {
          throw new Error("Codex is not signed in. The user runs `codex login`, then runs again.");
        },
        museLogin: async () => {},
      }),
    });
    expect(r).toMatchObject({ ok: false, failedStep: "tts" });
    expect(r.error).toMatch(/disk: .*free/);
    expect(r.error).toMatch(/codex: Codex is not signed in/);
    expect(store.steps().tts.status).toBe("failed");
    expect(store.steps().sourcing.status).not.toBe("running");
    expect(lines[0]).toMatch(/^stopped before the run/);
  });

  it("logs warnings and goes on", async () => {
    const store = ProjectStore.create({ title: "t", script: "hello", aspect: "9:16" } as any);
    const lines: string[] = [];
    const r = await runPipeline(store.id, {
      from: "review", to: "review", settings: s,
      log: (_s, l) => void lines.push(l),
      preflight: async () => [{ name: "disk", level: "warn", detail: "2.0 GB free", fix: "under 3 GB", step: "review" }],
    });
    expect(lines[0]).toBe("warning, disk: 2.0 GB free. under 3 GB");
    expect(r.failedStep).not.toBe("tts");
  });
});

describe("Muse login check", () => {
  const cfg = SettingsSchema.parse({ muse: { email: "a@b.c" } }).muse;
  it("passes on a verified login and explains a failed one", async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "Reusing saved Muse login.\nMuse login verified.\n" }));
    await checkMuseLogin(cfg, undefined, { run: run as any });
    expect((run.mock.calls[0] as any)[1]).toEqual(expect.arrayContaining(["--mode", "login", "--non-interactive"]));
    const bad = vi.fn(async () => ({ code: 1, stdout: "", stderr: "no saved session for a@b.c\n" }));
    await expect(checkMuseLogin(cfg, undefined, { run: bad as any })).rejects.toThrow(/not signed in \(no saved session for a@b.c\)/);
    await expect(checkMuseLogin({ ...cfg, email: "" })).rejects.toThrow(/muse.email is not set/);
  });
});

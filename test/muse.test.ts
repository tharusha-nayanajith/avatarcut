import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SettingsSchema } from "../src/core/settings.js";
import { runMuseMotion } from "../src/source/muse.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "muse-test-"));
  dirs.push(dir);
  const stillPath = join(dir, "picture with spaces.png");
  writeFileSync(stillPath, "image");
  return {
    cfg: SettingsSchema.parse({ muse: { email: "owner@example.com", executablePath: "path with spaces/muse-protocol.exe" } }).muse,
    req: { stillPath, prompt: "Gentle motion. Literal `text` and $(text).", duration: 5, aspectRatio: "9:16", resolution: "720p" },
  };
}

describe("Muse motion bridge", () => {
  it("passes the local reference and saved-session flags, reads only the returned output and removes temporary files", async () => {
    const { cfg, req } = fixture();
    let output = "";
    const run = vi.fn(async (_bin: string, args: string[], opts?: any) => {
      expect(args[args.indexOf("--ref") + 1]).toBe(req.stillPath);
      expect(args).toEqual(expect.arrayContaining(["--non-interactive", "--auth", "auto", "--mode", "video"]));
      expect(args[args.indexOf("--prompt") + 1]).toContain(req.prompt);
      expect(opts.env).toMatchObject({ MUSE_EMAIL: cfg.email, MUSE_PROXY: "direct" });
      output = args[args.indexOf("--output") + 1];
      mkdirSync(join(output, "media"));
      writeFileSync(join(output, "media", "clip.mp4"), "generated video");
      return { code: 0, stdout: JSON.stringify([{ filename: "clip.mp4", kind: "video", mime: "video/mp4", seconds: 6 }]), stderr: "Muse login verified." };
    });
    const result = await runMuseMotion(cfg, req, { run });
    expect(run.mock.calls[0][0]).toBe(cfg.executablePath);
    expect(result).toMatchObject({ jobId: "clip", seconds: 6 });
    expect(result.bytes.toString()).toBe("generated video");
    expect(existsSync(output)).toBe(false);
  });

  it.each([
    { stdout: "not JSON", message: "invalid media details" },
    { stdout: "{}", message: "no media list" },
    { stdout: "[]", message: "no MP4 video" },
    { stdout: JSON.stringify([{ filename: "../../secret.mp4", kind: "video", mime: "video/mp4" }]), message: "invalid media filename" },
    { stdout: JSON.stringify([{ filename: "..\\secret.mp4", kind: "video", mime: "video/mp4" }]), message: "invalid media filename" },
  ])("rejects unusable output and cleans up ($message)", async ({ stdout, message }) => {
    const { cfg, req } = fixture();
    let output = "";
    await expect(runMuseMotion(cfg, req, { run: async (_bin, args) => {
      output = args[args.indexOf("--output") + 1];
      return { code: 0, stdout, stderr: "" };
    } })).rejects.toThrow(message);
    expect(existsSync(output)).toBe(false);
  });

  it("reports a failed login without treating stale files as a new video", async () => {
    const { cfg, req } = fixture();
    await expect(runMuseMotion(cfg, req, { run: async () => ({ code: 1, stdout: "", stderr: "no usable saved Muse login" }) })).rejects.toThrow("no usable saved Muse login");
  });

  it("cancels a running process through the signal", async () => {
    const { cfg, req } = fixture();
    const ctl = new AbortController();
    const task = runMuseMotion(cfg, { ...req, signal: ctl.signal }, { run: async (_bin, _args, opts) => {
      ctl.abort(new Error("cancelled by user"));
      opts!.signal!.throwIfAborted();
      throw new Error("unreachable");
    } });
    await expect(task).rejects.toThrow("cancelled by user");
  });

  it("fails before launching when the account or image is missing", async () => {
    const { cfg, req } = fixture();
    const run = vi.fn();
    await expect(runMuseMotion({ ...cfg, email: undefined }, req, { run })).rejects.toThrow("muse.email");
    writeFileSync(req.stillPath, "");
    await expect(runMuseMotion(cfg, req, { run })).rejects.toThrow("nonempty");
    expect(run).not.toHaveBeenCalled();
  });

  it("makes one video at a time and tells the waiting one", async () => {
    const { cfg, req } = fixture();
    let active = 0;
    let most = 0;
    const order: string[] = [];
    const run = async (_bin: string, args: string[]) => {
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 20));
      const output = args[args.indexOf("--output") + 1];
      mkdirSync(join(output, "media"));
      writeFileSync(join(output, "media", "clip.mp4"), "video");
      active--;
      return { code: 0, stdout: JSON.stringify([{ filename: "clip.mp4", kind: "video", mime: "video/mp4" }]), stderr: "" };
    };
    const onWait = vi.fn(() => {
      order.push("wait");
      return () => order.push("start");
    });
    await Promise.all([runMuseMotion(cfg, { ...req, onWait }, { run }), runMuseMotion(cfg, { ...req, onWait }, { run }), runMuseMotion(cfg, { ...req, onWait }, { run })]);
    expect(most).toBe(1);
    expect(onWait).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["wait", "wait", "start", "start"]);
  });

  it("a cancelled video leaves the line without launching", async () => {
    const { cfg, req } = fixture();
    let release!: () => void;
    const first = runMuseMotion(cfg, req, { run: async () => {
      await new Promise<void>((r) => (release = r));
      return { code: 1, stdout: "", stderr: "first failed" };
    } });
    const ctl = new AbortController();
    const second = vi.fn();
    const waiting = runMuseMotion(cfg, { ...req, signal: ctl.signal, onWait: () => { ctl.abort(new Error("cancelled by user")); } }, { run: second });
    await expect(waiting).rejects.toThrow("cancelled by user");
    release();
    await expect(first).rejects.toThrow("first failed");
    expect(second).not.toHaveBeenCalled();
    // The slot is free again.
    const third = vi.fn(async () => ({ code: 1, stdout: "", stderr: "third ran" }));
    await expect(runMuseMotion(cfg, req, { run: third })).rejects.toThrow("third ran");
  });
});

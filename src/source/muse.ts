// Muse uses local image references and the installed CLI's saved login.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Settings } from "../core/settings.js";
import { run } from "../core/media.js";
import { Semaphore } from "../core/pool.js";

export const MUSE_MOTION_MODEL = "muse/video";

// Every muse-protocol process renews and rewrites the same saved login, and they all use one account. Running them
// side by side can log each other out, so videos are made one at a time (AVATARCUT_MUSE_CONCURRENCY allows 2).
export const MUSE_CONCURRENCY = Math.min(2, Math.max(1, Math.floor(Number(process.env.AVATARCUT_MUSE_CONCURRENCY) || 1)));
const museSlots = new Semaphore(MUSE_CONCURRENCY);

export interface MuseMotionRequest {
  stillPath: string;
  prompt: string;
  duration: number;
  aspectRatio: string;
  resolution: string;
  signal?: AbortSignal;
  onStatus?: (status: string, elapsedS: number) => void;
  /** Called when another Muse video is running and this one has to wait; the returned function runs when it starts. */
  onWait?: () => (() => void) | void;
}

export async function runMuseMotion(cfg: Settings["muse"], req: MuseMotionRequest, deps: { run?: typeof run } = {}) {
  req.signal?.throwIfAborted();
  if (!cfg.email?.trim()) throw new Error("Set muse.email or MUSE_EMAIL to the account used by muse-protocol.");
  const stillPath = resolve(req.stillPath);
  const size = statSync(stillPath).size;
  if (size === 0 || size > 10 * 1024 * 1024) throw new Error("Muse reference images must be nonempty and at most 10 MiB.");
  // The timeout starts once this video has its slot, not while it waits for the one before it.
  return museSlots.run(() => generate(cfg, req, stillPath, deps), { signal: req.signal, onWait: req.onWait });
}

/**
 * Check the saved Muse login without making anything (about a second). Runs in the same slot as the videos, since
 * every muse-protocol process renews the same saved login.
 */
export async function checkMuseLogin(cfg: Settings["muse"], signal?: AbortSignal, deps: { run?: typeof run } = {}): Promise<void> {
  if (!cfg.email?.trim()) throw new Error("muse.email is not set: run `avatarcut settings set muse.email you@example.com`");
  const r = await museSlots.run(() => (deps.run ?? run)(cfg.executablePath ?? "muse-protocol", [
    "--auth", "auto", "--non-interactive", "--mode", "login", "--timeout", "30s",
  ], { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000), env: { ...process.env, MUSE_EMAIL: cfg.email, MUSE_PROXY: cfg.proxy } }), { signal })
    .catch((e) => {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error("muse-protocol was not found; install it or set muse.executablePath");
      throw e;
    });
  if (r.code !== 0) {
    const why = `${r.stderr}${r.stdout}`.trim().split(/\r?\n/).pop()?.slice(0, 200) || `exit ${r.code}`;
    throw new Error(`Muse is not signed in (${why}). The user signs in once with \`muse-protocol --mode login\` (MUSE_EMAIL set), then runs again.`);
  }
}

async function generate(cfg: Settings["muse"], req: MuseMotionRequest, stillPath: string, deps: { run?: typeof run }) {
  // Keep downloads on the image's drive, rather than filling the Windows system temp drive.
  const dir = mkdtempSync(join(dirname(stillPath), ".avatarcut-muse-"));
  const started = Date.now();
  const timeout = AbortSignal.timeout(cfg.timeoutMs);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  const prompt = `${req.prompt} Generate one video using the attached image as the starting frame. Aim for ${req.duration} seconds, ${req.aspectRatio} aspect ratio, ${req.resolution} resolution. Return the video file.`;
  const timer = setInterval(() => req.onStatus?.("generating via Muse", Math.round((Date.now() - started) / 1000)), 15_000);
  timer.unref();
  try {
    const result = await (deps.run ?? run)(cfg.executablePath ?? "muse-protocol", [
      "--auth", "auto", "--non-interactive", "--mode", "video",
      "--ref", stillPath, "--prompt", prompt, "--output", dir,
      "--timeout", `${cfg.timeoutMs}ms`,
    ], { signal, env: { ...process.env, MUSE_EMAIL: cfg.email, MUSE_PROXY: cfg.proxy } });
    signal.throwIfAborted();
    if (result.code !== 0) throw new Error(`Muse failed: ${result.stderr.trim().slice(-1200) || `exit ${result.code}`}`);
    let files: unknown;
    try { files = JSON.parse(result.stdout); }
    catch { throw new Error("Muse returned invalid media details; update muse-protocol to the reference-image capable build."); }
    if (!Array.isArray(files)) throw new Error("Muse returned no media list.");
    const video = files.find((f) => f && f.kind === "video" && f.mime === "video/mp4" && typeof f.filename === "string" && /\.mp4$/i.test(f.filename));
    if (!video) throw new Error("Muse returned no MP4 video; the still has been kept.");
    // The CLI reports filenames relative to output/media. Never accept a path outside it.
    if (basename(video.filename) !== video.filename || video.filename.includes("\\") || video.filename.includes("/")) {
      throw new Error("Muse returned an invalid media filename.");
    }
    const bytes = readFileSync(join(dir, "media", video.filename));
    if (!bytes.length) throw new Error("Muse returned an empty video.");
    return {
      bytes,
      jobId: basename(video.filename, ".mp4"),
      seconds: typeof video.seconds === "number" && Number.isFinite(video.seconds) && video.seconds > 0 ? video.seconds : req.duration,
    };
  } catch (e) {
    req.signal?.throwIfAborted();
    if (timeout.aborted) throw new Error("Muse motion generation timed out; the still has been kept.");
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error("Muse executable or output file not found; check muse.executablePath and update muse-protocol.");
    throw e;
  } finally {
    clearInterval(timer);
    rmSync(dir, { recursive: true, force: true });
  }
}

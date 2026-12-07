import { closeSync, existsSync, openSync, readSync, readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { StepName } from "./types.js";
import { run as runBin, FFMPEG, FFPROBE } from "./media.js";
import { projectsDir, workspaceRoot } from "./paths.js";
import { loadSettings, type Settings } from "./settings.js";
import { ProjectStore } from "./store.js";
import { activeLock, pidAlive } from "./lock.js";

export interface Check {
  name: string;
  level: "ok" | "warn" | "fail";
  detail: string;
  /** What to do about it, when it is not ok. */
  fix?: string;
}

const GB = 1024 ** 3;
const fmtGb = (b: number) => `${(b / GB).toFixed(1)} GB`;

export function freeBytes(path: string): number | null {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** A render needs a few GB on the workspace drive and on the temp drive (bundles, Codex and STT scratch files). */
export function diskCheck(name: string, path: string, free = freeBytes(path)): Check {
  if (free == null) return { name, level: "warn", detail: `could not read free space for ${path}` };
  const detail = `${fmtGb(free)} free (${path})`;
  if (free < 1 * GB) return { name, level: "fail", detail, fix: "free some space: `avatarcut clean`, then `npm cache clean --force` or empty the recycle bin" };
  if (free < 3 * GB) return { name, level: "warn", detail, fix: "under 3 GB; a long render can run out. `avatarcut clean` shows what can go" };
  return { name, level: "ok", detail };
}

async function binCheck(name: string, bin: string, args: string[], fix: string): Promise<Check> {
  try {
    const r = await runBin(bin, args, { signal: AbortSignal.timeout(15_000) });
    const first = `${r.stdout}${r.stderr}`.trim().split(/\r?\n/)[0] ?? "";
    return r.code === 0 ? { name, level: "ok", detail: first.slice(0, 100) } : { name, level: "fail", detail: `exit ${r.code}: ${first.slice(0, 160)}`, fix };
  } catch (e) {
    return { name, level: "fail", detail: e instanceof Error ? e.message : String(e), fix };
  }
}

export interface DoctorDeps {
  bin?: (name: string, bin: string, args: string[], fix: string) => Promise<Check>;
  awsLogin?: (settings: Settings) => Promise<unknown>;
  free?: (path: string) => number | null;
}

/** Everything a run needs, checked up front, so a missing tool fails here and not two hours into a run. */
export async function doctor(settings: Settings = loadSettings(), deps: DoctorDeps = {}): Promise<Check[]> {
  const bin = deps.bin ?? binCheck;
  const free = deps.free ?? freeBytes;
  const checks: Check[] = [];
  const ws = workspaceRoot();
  checks.push(diskCheck("disk (workspace)", ws, free(existsSync(ws) ? ws : join(ws, ".."))));
  const tmp = tmpdir();
  if (tmp.slice(0, 2).toLowerCase() !== ws.slice(0, 2).toLowerCase() || process.platform !== "win32") checks.push(diskCheck("disk (temp)", tmp, free(tmp)));
  checks.push(await bin("ffmpeg", FFMPEG, ["-version"], "install ffmpeg and put it on PATH, or set FFMPEG_PATH"));
  checks.push(await bin("ffprobe", FFPROBE, ["-version"], "install ffmpeg (it includes ffprobe), or set FFPROBE_PATH"));

  const { resolveCodexCommand } = await import("../source/codex.js");
  const codex = resolveCodexCommand();
  checks.push(await bin("codex (pictures)", codex.bin, [...codex.args, "--version"], "install the Codex CLI (`npm i -g @openai/codex`) and sign in with `codex login`"));

  if (settings.motionProvider === "muse") {
    if (!settings.muse.email?.trim()) checks.push({ name: "muse", level: "fail", detail: "muse.email is not set", fix: "avatarcut settings set muse.email you@example.com (the account muse-protocol uses)" });
    else checks.push(await bin("muse", settings.muse.executablePath ?? "muse-protocol", ["--help"], "install muse-protocol, or set muse.executablePath"));
  }

  const { authFilePath } = await import("../avatar/oauth.js");
  if (settings.defaults.avatarMode === "api") {
    checks.push(existsSync(authFilePath())
      ? { name: "heygen", level: "ok", detail: "connected (sign-in saved)" }
      : { name: "heygen", level: "warn", detail: "not connected; presenter scenes need it in api mode", fix: "the user runs `avatarcut heygen-login`, or use --avatar-mode manual" });
  } else checks.push({ name: "heygen", level: "ok", detail: "manual mode: you make the presenter videos in HeyGen" });

  if (settings.render.engine === "lambda") {
    try {
      await (deps.awsLogin ?? (async (s: Settings) => (await import("../render/lambda.js")).checkLambdaLogin(s.render.lambda)))(settings);
      checks.push({ name: "aws (lambda render)", level: "ok", detail: `signed in (${settings.render.lambda.profile ?? "default profile"})` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      checks.push({ name: "aws (lambda render)", level: "fail", detail: msg, fix: /login --profile \S+/.exec(msg)?.[0] ? `the user runs: ${/Sign in with (.+? login --profile \S+?)(?:,|$)/.exec(msg)?.[1] ?? msg}` : msg });
    }
  }

  if (!settings.keys.openRouter) checks.push({ name: "openrouter", level: "ok", detail: "no key: pictures come from Codex only, with no paid backup" });

  const product = settings.defaults.product;
  checks.push(product
    ? { name: "default product", level: product.imagePath && existsSync(product.imagePath) ? "ok" : "warn", detail: `${product.title}${product.url ? ` (${product.url})` : " (no url, no QR)"}${product.imagePath && existsSync(product.imagePath) ? "" : ", no picture"}` }
    : { name: "default product", level: "warn", detail: "none: plug scenes draw nothing", fix: "avatarcut product set --default --title \"...\" --url https://... --image <card.png>" });
  return checks;
}

// ---------------------------------------------------------------------------------------------------------------

export interface CodexUsage {
  /** Percent used of the 5-hour window and of the weekly window. */
  usedPercent: number;
  windowMinutes: number;
  resetsAt: Date;
}

/**
 * The ChatGPT plan usage Codex last reported, read from the newest session logs under CODEX_HOME (Codex writes it on
 * every turn). Only windows that have not reset yet count. Null when nothing recent is known.
 */
export function codexUsage(codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"), now = Date.now()): CodexUsage[] | null {
  const files: { path: string; mtime: number }[] = [];
  walk(join(codexHome, "sessions"), (path, name, isDir) => {
    if (!isDir && name.endsWith(".jsonl")) {
      try {
        files.push({ path, mtime: statSync(path).mtimeMs });
      } catch {}
    }
  });
  files.sort((a, b) => b.mtime - a.mtime);
  for (const f of files.slice(0, 3)) {
    // Session logs can be many MB; the latest report is near the end.
    let text = "";
    try {
      const fd = openSync(f.path, "r");
      try {
        const size = statSync(f.path).size;
        const len = Math.min(size, 512 * 1024);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        text = buf.toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    // Some turns log the record with no numbers; take the last one that has them.
    const re = /"(?:primary|secondary)":\{"used_percent":([\d.]+),"window_minutes":(\d+),"resets_at":(\d+)\}/g;
    const blocks = text.split('"rate_limits":{"limit_id":"codex"').slice(1).map((b) => [...b.slice(0, 600).matchAll(re)]).filter((m) => m.length);
    const last = blocks.at(-1);
    if (!last) continue;
    return last
      .map((m) => ({ usedPercent: Number(m[1]), windowMinutes: Number(m[2]), resetsAt: new Date(Number(m[3]) * 1000) }))
      .filter((u) => u.resetsAt.getTime() > now);
  }
  return null;
}

export function codexUsageCheck(usage: CodexUsage[] | null): Check {
  const name = "codex plan limit";
  if (!usage) return { name, level: "ok", detail: "no recent usage report" };
  if (!usage.length) return { name, level: "ok", detail: "the last limit windows have reset" };
  const worst = usage.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
  const span = worst.windowMinutes >= 1440 ? "weekly" : `${Math.round(worst.windowMinutes / 60)}-hour`;
  const detail = `${worst.usedPercent}% of the ${span} limit used, resets ${worst.resetsAt.toLocaleString()}`;
  if (worst.usedPercent >= 100) return { name, level: "fail", detail, fix: `Codex makes no pictures until ${worst.resetsAt.toLocaleString()}; run again after that` };
  if (worst.usedPercent >= 90) return { name, level: "warn", detail, fix: "a long video may hit the limit part way; the failed scenes can be redone after the reset" };
  return { name, level: "ok", detail };
}

export interface PreflightDeps {
  free?: (path: string) => number | null;
  codexLogin?: (settings: Settings, signal?: AbortSignal) => Promise<void>;
  codexUsage?: (settings: Settings) => CodexUsage[] | null;
  museLogin?: (settings: Settings, signal?: AbortSignal) => Promise<void>;
}

async function codexLogin(settings: Settings, signal?: AbortSignal): Promise<void> {
  const { resolveCodexCommand } = await import("../source/codex.js");
  const codex = resolveCodexCommand();
  const env = settings.codex.codexHome ? { ...process.env, CODEX_HOME: settings.codex.codexHome } : process.env;
  const t = AbortSignal.timeout(20_000);
  let r;
  try {
    r = await runBin(codex.bin, [...codex.args, "login", "status"], { env, signal: signal ? AbortSignal.any([signal, t]) : t });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error("the Codex CLI was not found; install it with `npm i -g @openai/codex`");
    throw e;
  }
  if (r.code !== 0 || /not logged in/i.test(r.stdout + r.stderr)) throw new Error("Codex is not signed in. The user runs `codex login`, then runs again.");
}

/** A check that failed, with the step it belongs to. */
export interface PreflightCheck extends Check {
  step: StepName;
}

/**
 * The quick checks for the steps about to run, so a missing login or a full disk stops the run now instead of after
 * the voice and the planning. The AWS sign-in for a Lambda render is checked by the runner itself.
 */
export async function preflight(settings: Settings, steps: StepName[], signal?: AbortSignal, deps: PreflightDeps = {}): Promise<PreflightCheck[]> {
  const out: PreflightCheck[] = [];
  if (!steps.length) return out;
  const free = deps.free ?? freeBytes;
  const ws = workspaceRoot();
  out.push({ ...diskCheck("disk", ws, free(existsSync(ws) ? ws : join(ws, ".."))), step: steps[0] });
  if (!steps.includes("sourcing")) return out;
  const failed = (name: string, e: unknown): PreflightCheck => {
    const detail = e instanceof Error ? e.message : String(e);
    return { name, level: "fail", detail, fix: detail, step: "sourcing" };
  };
  if (settings.codex.images) {
    try {
      await (deps.codexLogin ?? codexLogin)(settings, signal);
      out.push({ ...codexUsageCheck((deps.codexUsage ?? ((s) => codexUsage(s.codex.codexHome ?? undefined)))(settings)), step: "sourcing" });
    } catch (e) {
      if (signal?.aborted) throw e;
      out.push(failed("codex", e));
    }
  }
  if (settings.motionProvider === "muse") {
    try {
      await (deps.museLogin ?? (async (s, sig) => (await import("../source/muse.js")).checkMuseLogin(s.muse, sig)))(settings, signal);
      out.push({ name: "muse", level: "ok", detail: "signed in", step: "sourcing" });
    } catch (e) {
      if (signal?.aborted) throw e;
      out.push(failed("muse", e));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------

export interface CleanItem {
  path: string;
  bytes: number;
  why: string;
}

export function sizeOf(path: string): number {
  try {
    const st = statSync(path);
    if (!st.isDirectory()) return st.size;
    return readdirSync(path).reduce((s, f) => s + sizeOf(join(path, f)), 0);
  } catch {
    return 0;
  }
}

const HOUR = 3600_000;
const oldEnough = (path: string, ageMs: number, now: number) => {
  try {
    return now - statSync(path).mtimeMs > ageMs;
  } catch {
    return false;
  }
};

function walk(dir: string, hit: (path: string, name: string, isDir: boolean) => boolean | void): void {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (hit(p, e.name, e.isDirectory()) === true) continue;
    if (e.isDirectory()) walk(p, hit);
  }
}

/**
 * The temp folders avatarcut makes with mkdtemp: a prefix plus 6 random characters (source/tools, core/stt,
 * llm/codex, llm/claude, render/render). Only these names count, so a folder the user named `avatarcut-...` is kept.
 */
const TEMP_DIR = /^avatarcut-(?:(?:stt|codex|claude|bundle)-)?[A-Za-z0-9]{6}$/;

/**
 * Leftovers that are safe to delete: avatarcut's temp folders over an hour old, half-written `.tmp` files whose
 * writer is gone, Muse scratch folders, and Codex's copies of pictures avatarcut already saved (over a day old).
 * Projects with a run going are skipped. Nothing in a project's media, render or audio is touched.
 */
export function cleanTargets(opts: { now?: number; tmp?: string; codexImages?: string } = {}): CleanItem[] {
  const now = opts.now ?? Date.now();
  const out: CleanItem[] = [];
  const tmp = opts.tmp ?? tmpdir();
  try {
    for (const f of readdirSync(tmp)) {
      if (!TEMP_DIR.test(f)) continue;
      const p = join(tmp, f);
      if (oldEnough(p, HOUR, now)) out.push({ path: p, bytes: sizeOf(p), why: "avatarcut temp folder" });
    }
  } catch {}

  for (const p of ProjectStore.list()) {
    const store = new ProjectStore(p.id);
    if (activeLock(store)) continue;
    walk(store.dir, (path, name, isDir) => {
      if (isDir && name.startsWith(".avatarcut-muse-") && oldEnough(path, HOUR, now)) {
        out.push({ path, bytes: sizeOf(path), why: "Muse scratch folder" });
        return true;
      }
      const m = !isDir && /\.(\d+)\.tmp$/.exec(name);
      if (m && !pidAlive(Number(m[1]))) out.push({ path, bytes: sizeOf(path), why: "half-written file" });
    });
  }

  const codex = opts.codexImages ?? join(homedir(), ".codex", "generated_images");
  try {
    for (const f of readdirSync(codex)) {
      const p = join(codex, f);
      if (oldEnough(p, 24 * HOUR, now)) out.push({ path: p, bytes: sizeOf(p), why: "Codex copy of a saved picture" });
    }
  } catch {}
  return out;
}

export function removeTargets(items: CleanItem[]): { removed: number; bytes: number; errors: string[] } {
  let removed = 0;
  let bytes = 0;
  const errors: string[] = [];
  for (const it of items) {
    try {
      rmSync(it.path, { recursive: true, force: true });
      removed++;
      bytes += it.bytes;
    } catch (e) {
      errors.push(`${it.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { removed, bytes, errors };
}

export { fmtGb, projectsDir };

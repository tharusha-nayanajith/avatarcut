import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import type { StepName } from "./types.js";
import { LAYOUT } from "./paths.js";
import type { ProjectStore } from "./store.js";

export const RUN_LOCK = `${LAYOUT.logsDir}/run.lock`;
export const RUN_LOG = `${LAYOUT.logsDir}/run.log`;

export interface RunLock {
  pid: number;
  startedAt: string;
  from: StepName;
  to: StepName | null;
  /** cli = `avatarcut run`, detached = `run --detach`, ui = the web app. */
  source: "cli" | "detached" | "ui";
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(store: ProjectStore): RunLock | null {
  const p = store.path(RUN_LOCK);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as RunLock;
  } catch {
    return null;
  }
}

/** The live lock of this project, or null. A lock left by a process that died is removed. */
export function activeLock(store: ProjectStore): RunLock | null {
  const lock = readLock(store);
  if (!lock) {
    if (existsSync(store.path(RUN_LOCK))) rmSync(store.path(RUN_LOCK), { force: true });
    return null;
  }
  if (pidAlive(lock.pid)) return lock;
  rmSync(store.path(RUN_LOCK), { force: true });
  return null;
}

export class ProjectBusyError extends Error {
  constructor(readonly lock: RunLock, id = "<id>") {
    const where = lock.source === "ui" ? "the web app" : lock.source === "detached" ? "a background run" : "the CLI";
    super(`this project is already running (pid ${lock.pid}, started ${lock.startedAt} from ${where}). Watch it with \`avatarcut wait ${id}\` or stop it with \`avatarcut stop ${id}\``);
  }
}

/**
 * Take the project's run lock for this process. Fails when another live process holds it; the CLI and the web app
 * both take it, so they never run one project at the same time. `pid` lets a detached parent claim it for its child.
 */
export function acquireLock(store: ProjectStore, info: Omit<RunLock, "pid" | "startedAt"> & { pid?: number }): () => void {
  const pid = info.pid ?? process.pid;
  const held = activeLock(store);
  if (held && held.pid !== pid) throw new ProjectBusyError(held, store.id);
  const p = store.path(RUN_LOCK);
  mkdirSync(dirname(p), { recursive: true });
  const lock: RunLock = { pid, startedAt: new Date().toISOString(), from: info.from, to: info.to, source: info.source };
  try {
    // wx: fail if a racing process created it between the check and here
    writeFileSync(p, JSON.stringify(lock), held ? { flag: "w" } : { flag: "wx" });
  } catch (e) {
    const other = (e as NodeJS.ErrnoException).code === "EEXIST" ? activeLock(store) : null;
    if (other && other.pid !== pid) throw new ProjectBusyError(other, store.id);
    writeFileSync(p, JSON.stringify(lock));
  }
  return () => releaseLock(store, pid);
}

export function releaseLock(store: ProjectStore, pid = process.pid): void {
  const lock = readLock(store);
  if (!lock || lock.pid === pid) rmSync(store.path(RUN_LOCK), { force: true });
}

/** Kill a process and everything it started (Codex, Muse, ffmpeg). On Windows `kill` leaves the children running. */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

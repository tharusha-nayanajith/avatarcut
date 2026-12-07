import type { StepName } from "../core/types.js";
import { ProjectStore } from "../core/store.js";
import { describeResult, firstUnfinished, runProject, stopProject } from "../core/control.js";
import { activeLock, ProjectBusyError } from "../core/lock.js";

export { firstUnfinished };

export interface LogLine {
  at: number;
  step: StepName | "ui";
  line: string;
}

interface Run {
  ctl: AbortController;
  startedAt: number;
}

type Listener = (e: { type: "log"; log: LogLine } | { type: "state"; running: boolean }) => void;

const MAX_LOG = 600;

/**
 * In-process runs started from the UI: one per project, with a log buffer and live listeners. Runs take the
 * project's run lock, so the UI and the CLI never run one project at the same time.
 */
class RunManager {
  private runs = new Map<string, Run>();
  private logs = new Map<string, LogLine[]>();
  private listeners = new Map<string, Set<Listener>>();

  /** Running here, or in another process (a CLI run holds the project lock). */
  isRunning(id: string): boolean {
    if (this.runs.has(id)) return true;
    try {
      return !!activeLock(new ProjectStore(id));
    } catch {
      return false;
    }
  }
  running(): string[] {
    return [...this.runs.keys()];
  }
  log(id: string): LogLine[] {
    return this.logs.get(id) ?? [];
  }

  subscribe(id: string, fn: Listener): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(fn);
    this.listeners.set(id, set);
    return () => set.delete(fn);
  }

  private emit(id: string, e: Parameters<Listener>[0]): void {
    for (const fn of this.listeners.get(id) ?? []) fn(e);
  }

  private push(id: string, step: LogLine["step"], line: string): void {
    const buf = this.logs.get(id) ?? [];
    const log = { at: Date.now(), step, line };
    buf.push(log);
    if (buf.length > MAX_LOG) buf.splice(0, buf.length - MAX_LOG);
    this.logs.set(id, buf);
    this.emit(id, { type: "log", log });
  }

  /** Start a run in the background. `approve` mirrors `avatarcut run --approve`. */
  start(id: string, opts: { from?: StepName; to?: StepName; approve?: boolean }): void {
    if (this.runs.has(id)) throw new Error("this project is already running");
    const store = new ProjectStore(id);
    store.project();
    const held = activeLock(store);
    if (held) throw new ProjectBusyError(held, store.id);
    const ctl = new AbortController();
    this.runs.set(id, { ctl, startedAt: Date.now() });
    this.logs.set(id, []);
    this.emit(id, { type: "state", running: true });
    const log = (step: StepName | "run", line: string) => this.push(id, step === "run" ? "ui" : step, line);

    runProject(id, { ...opts, signal: ctl.signal, log, source: "ui" })
      .then((r) => this.push(id, "ui", `run ${describeResult(r)}`))
      .catch((e) => this.push(id, "ui", `run could not start: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        this.runs.delete(id);
        this.emit(id, { type: "state", running: false });
      });
  }

  stop(id: string): boolean {
    const r = this.runs.get(id);
    if (!r) {
      // a CLI run of this project: stop that process and what it started
      return !!stopProject(new ProjectStore(id));
    }
    this.push(id, "ui", "stopping...");
    r.ctl.abort(new Error("cancelled"));
    return true;
  }

  stopAll(): void {
    for (const id of this.runs.keys()) this.stop(id);
  }
}

export const runs = new RunManager();

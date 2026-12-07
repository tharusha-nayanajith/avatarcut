// In-process job queue for sourcing (spec 3.3, 3.4): 6 beats at a time, watchdog, budget guard, retries.
import type { StepContext } from "../core/context.js";
import { checkBudget, type BudgetCheck } from "../core/budget.js";
import { pool, sleep } from "../core/pool.js";
import type { Beat } from "../core/types.js";
import { makeSourceContext, type SourceContext } from "./context.js";
import { CodexLimitError } from "./codex.js";
import { isCreditError, sourceBeatFootage } from "./route.js";
import { isAbort } from "./tools.js";

export const SOURCE_CONCURRENCY = Number(process.env.AVATARCUT_SOURCE_CONCURRENCY) || 6;
export const SOURCE_RETRIES = 2;
export const WATCHDOG_MS = 8 * 60_000;
export const WATCHDOG_MESSAGE = "This scene took longer than eight minutes and was stopped. Run it again.";

export interface QueueDeps {
  route?: (ctx: SourceContext, beatId: string) => Promise<void>;
  check?: typeof checkBudget;
  makeCtx?: (sc: StepContext, signal: AbortSignal) => SourceContext;
  /** Expected spend of one job, for the budget guard. */
  planned?: (sc: StepContext, beat: Beat) => number;
  watchdogMs?: number;
  retryDelayMs?: number;
  concurrency?: number;
}

export interface QueueResult {
  done: number;
  failed: number;
  /** Set when the budget guard or the Codex usage limit stopped the batch. */
  stopped: string | null;
}

const plannedUsd = (sc: StepContext, beat: Beat) => (beat.kind === "ai_image" ? sc.settings.prices.imageUsd : 0);

/** The guard used before every job and after the batch. */
export function guard(sc: StepContext, plannedUsdValue = 0, check: typeof checkBudget = checkBudget): BudgetCheck {
  return check(sc.store, sc.settings, plannedUsdValue);
}

/** Run one job per beat. Never throws for a single beat's failure; the beat carries the state. */
export async function runSourceQueue(sc: StepContext, beatIds: string[], deps: QueueDeps = {}): Promise<QueueResult> {
  const route = deps.route ?? ((c, id) => sourceBeatFootage(c, id));
  const check = deps.check ?? checkBudget;
  const makeCtx = deps.makeCtx ?? ((s, sig) => makeSourceContext(s, sig, shared));
  const planned = deps.planned ?? plannedUsd;
  const shared: { body?: Promise<string> } = {};

  const project = new AbortController();
  const onParent = () => project.abort();
  if (sc.signal.aborted) project.abort();
  else sc.signal.addEventListener("abort", onParent, { once: true });

  let done = 0;
  let failed = 0;
  let stopped: string | null = null;
  let finished = 0;

  for (const id of beatIds) {
    const b = sc.store.beat(id);
    if (b && b.status !== "done" && b.status !== "cancelled") sc.store.updateBeat(id, { status: "queued", error: null });
  }

  const job = async (id: string): Promise<void> => {
    try {
      for (let attempt = 0; attempt <= SOURCE_RETRIES; attempt++) {
        if (project.signal.aborted) return;
        const beat = sc.store.beat(id);
        if (!beat || beat.status === "cancelled" || beat.status === "done") return;

        const g = check(sc.store, sc.settings, planned(sc, beat));
        if (!g.ok) {
          sc.store.updateBeat(id, { status: "needs_attention", error: g.message });
          sc.note(g.message ?? "budget guard stopped sourcing");
          stopped ??= g.message;
          project.abort();
          return;
        }

        const watchdog = new AbortController();
        let timedOut = false;
        let left = deps.watchdogMs ?? WATCHDOG_MS;
        let since = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
          since = Date.now();
          timer = setTimeout(() => {
            timedOut = true;
            watchdog.abort();
          }, left);
        };
        arm();
        // Waiting in line for a shared slot (one Muse video at a time) is not the job hanging, so it does not count.
        let holds = 0;
        const holdWatchdog = () => {
          if (holds++ === 0 && !timedOut) {
            clearTimeout(timer);
            left = Math.max(0, left - (Date.now() - since));
          }
          let released = false;
          return () => {
            if (released) return;
            released = true;
            if (--holds === 0 && !timedOut) arm();
          };
        };
        const signal = AbortSignal.any([project.signal, watchdog.signal]);
        try {
          await route({ ...makeCtx(sc, signal), holdWatchdog }, id);
          return;
        } catch (e) {
          const cur = sc.store.beat(id);
          if (timedOut && !project.signal.aborted) {
            if (cur && cur.status !== "done") {
              sc.store.updateBeat(id, { status: "needs_attention", error: WATCHDOG_MESSAGE });
              sc.note(WATCHDOG_MESSAGE);
            }
            return;
          }
          if (isAbort(e, signal) || project.signal.aborted) return;
          if (e instanceof CodexLimitError) {
            // Every other picture would hit the same limit; stop the batch and say when it resets.
            if (!stopped) sc.note(e.message);
            stopped ??= e.message;
            project.abort();
            return;
          }
          if (isCreditError(e)) sc.note("The AI service is out of credits or at its limit. Top up, then run the failed scenes again.");
          if (attempt >= SOURCE_RETRIES) return;
          sc.store.updateBeat(id, { status: "queued" });
          await sleep(deps.retryDelayMs ?? 1500, project.signal).catch(() => undefined);
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      finished++;
      sc.progress(finished, beatIds.length);
    }
  };

  try {
    await pool(beatIds, deps.concurrency ?? SOURCE_CONCURRENCY, (id) => job(id));
  } finally {
    sc.signal.removeEventListener("abort", onParent);
  }

  for (const id of beatIds) {
    const b = sc.store.beat(id);
    if (b?.status === "done") done++;
    else if (b?.status === "needs_attention" || b?.status === "failed") failed++;
  }
  return { done, failed, stopped };
}

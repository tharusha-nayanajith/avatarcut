/** Run `fn` over items with at most `limit` in flight. Results keep input order; errors are returned, not thrown. */
export async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: "fulfilled", value: await fn(items[i], i) };
      } catch (reason) {
        out[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export class Semaphore {
  private waiting: (() => void)[] = [];
  private active = 0;
  /** `max` can be a function, read each time a slot is asked for or freed (for a limit that depends on free memory). */
  constructor(private readonly max: number | (() => number)) {}
  private limit(): number {
    return Math.max(1, typeof this.max === "function" ? this.max() : this.max);
  }
  /**
   * Run `fn` once a slot is free. Waiting stops with a rejection when `signal` aborts. `onWait` is called when the
   * caller has to wait; the function it returns is called when the wait ends.
   */
  async run<T>(fn: () => Promise<T>, opts: { signal?: AbortSignal; onWait?: () => (() => void) | void } = {}): Promise<T> {
    await this.acquire(opts.signal, opts.onWait);
    try {
      return await fn();
    } finally {
      // Hand the slot straight to the next waiter, so a new caller cannot slip in between. A limit that dropped
      // keeps the slot closed; one that rose lets more waiters in.
      const limit = this.limit();
      if (this.active > limit || !this.waiting.length) this.active--;
      else this.waiting.shift()!();
      while (this.waiting.length && this.active < limit) {
        this.active++;
        this.waiting.shift()!();
      }
    }
  }
  private acquire(signal?: AbortSignal, onWait?: () => (() => void) | void): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.limit() && !this.waiting.length) {
      this.active++;
      return Promise.resolve();
    }
    let ended: (() => void) | void;
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        ended?.();
        resolve();
      };
      const onAbort = () => {
        const i = this.waiting.indexOf(grant);
        if (i >= 0) this.waiting.splice(i, 1);
        signal?.removeEventListener("abort", onAbort);
        ended?.();
        reject(signal!.reason);
      };
      this.waiting.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
      ended = onWait?.();
      // onWait itself may have cancelled before it returned.
      if (signal?.aborted) onAbort();
    });
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("cancelled"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("cancelled"));
    }, { once: true });
  });

/** An AbortSignal that fires on the parent or after `ms`. */
export function withTimeout(parent: AbortSignal | undefined, ms: number): { signal: AbortSignal; timedOut: () => boolean; clear: () => void } {
  const ctl = new AbortController();
  let timed = false;
  const t = setTimeout(() => {
    timed = true;
    ctl.abort(new Error(`timed out after ${Math.round(ms / 1000)} s`));
  }, ms);
  const onAbort = () => ctl.abort(parent?.reason);
  if (parent?.aborted) onAbort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctl.signal,
    timedOut: () => timed,
    clear: () => {
      clearTimeout(t);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

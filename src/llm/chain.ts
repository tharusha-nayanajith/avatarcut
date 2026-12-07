import type { z } from "zod";
import type { Settings } from "../core/settings.js";
import type { ProjectStore } from "../core/store.js";
import { claudeLink } from "./claude.js";
import { codexLink } from "./codex.js";
import { openRouterLink } from "./openrouter.js";
import type { ProbedPlanLink } from "./plans.js";
import { UserAbortError, type Llm, type ObjectCall, type Role, type TextCall, type Usage } from "./types.js";

export interface ChainHooks {
  store?: ProjectStore;
  step?: string;
  beatId?: string | null;
  note?: (text: string) => void;
  signal?: AbortSignal;
  /** Test seam: replace the plan links that would be built from settings. */
  planLinks?: ProbedPlanLink[];
  /** Test seam: replace the OpenRouter link. */
  openRouter?: Llm;
}

const isAbort = (e: unknown, hooks: ChainHooks, call: { signal?: AbortSignal }) =>
  e instanceof UserAbortError || !!hooks.signal?.aborted || !!call.signal?.aborted;

const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

export function getLlm(settings: Settings, hooks: ChainHooks = {}): Llm {
  const linkHooks = { note: hooks.note, signal: hooks.signal };
  const orLink = hooks.openRouter ?? openRouterLink(settings, linkHooks);

  let plans: ProbedPlanLink[] | null = null;
  const planLinks = (): ProbedPlanLink[] => {
    if (plans) return plans;
    if (hooks.planLinks) return (plans = hooks.planLinks);
    const built: Record<"claude" | "codex", ProbedPlanLink | null> = {
      claude: settings.claude.enabled ? claudeLink(settings, linkHooks) : null,
      codex: settings.codex.enabled ? codexLink(settings, linkHooks) : null,
    };
    const order: ("claude" | "codex")[] = settings.planOrder === "codex" ? ["codex", "claude"] : ["claude", "codex"];
    return (plans = order.map((n) => built[n]).filter((l): l is ProbedPlanLink => !!l));
  };

  function record(role: Role, usage: Usage, seconds: number): void {
    if (hooks.store) {
      hooks.store.addCost({
        step: hooks.step ?? "llm",
        beatId: hooks.beatId ?? null,
        model: usage.model,
        usd: usage.usd,
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        estimated: usage.estimated,
        coveredBy: usage.coveredBy ?? null,
      });
    }
    if (role === "textPlanner") {
      hooks.note?.(`planner: ${usage.model}, ${usage.tokensIn} in / ${usage.tokensOut} out, ${seconds.toFixed(1)} s`);
    }
  }

  async function candidates(role: Role): Promise<{ name: string; link: Llm }[]> {
    const out: { name: string; link: Llm }[] = [];
    for (const l of planLinks()) {
      try {
        await l.ensureProbed?.();
      } catch {
        /* a failed probe leaves the plan unusable */
      }
      if (l.usableFor(role)) out.push({ name: l.name, link: l });
    }
    out.push({ name: "openrouter", link: orLink });
    return out;
  }

  async function chain<R extends { usage: Usage }>(role: Role, call: { signal?: AbortSignal }, fn: (l: Llm) => Promise<R>): Promise<R> {
    const list = await candidates(role);
    let last: unknown;
    for (let i = 0; i < list.length; i++) {
      const { name, link } = list[i];
      const t0 = Date.now();
      try {
        if (hooks.signal?.aborted || call.signal?.aborted) throw new UserAbortError();
        const res = await fn(link);
        record(role, res.usage, (Date.now() - t0) / 1000);
        return res;
      } catch (e) {
        if (isAbort(e, hooks, call)) throw e instanceof UserAbortError ? e : new UserAbortError();
        last = e;
        const next = list[i + 1];
        if (next) hooks.note?.(`${name} failed for ${role} (${oneLine(e)}), falling back to ${next.name}`);
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  return {
    object<S extends z.ZodType>(call: ObjectCall<S>) {
      return chain(call.role, call, (l) => l.object(call));
    },
    text(call: TextCall) {
      return chain(call.role, call, (l) => l.text(call));
    },
  };
}

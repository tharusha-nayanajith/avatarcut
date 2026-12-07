// OpenRouter chat link: plain fetch, strict JSON schema output, retry/timeout policy from spec 3.4.
import type { z } from "zod";
import { OPENROUTER_BASE, orHeaders } from "../core/openrouter.js";
import { sleep, withTimeout } from "../core/pool.js";
import type { Settings } from "../core/settings.js";
import { JSON_REMINDER, MalformedOutputError, parseObjectText, prepareSchema, toJsonSchema } from "./json.js";
import { UserAbortError, type CallOptions, type Llm, type ObjectCall, type Role, type TextCall, type Usage } from "./types.js";

/** Tunables, exported so tests can zero the back-off. */
export const RETRY = {
  attempts: 3,
  defaultTimeoutMs: 120_000,
  budgetFactor: 2,
  backoffUnitMs: 1500,
  firstTemperature: 0.4,
};

// USD per token, used only when the response carries no cost.
const PRICES: Record<string, { in: number; out: number }> = {
  "z-ai/glm-5.3-flash": { in: 1.5e-7, out: 5e-7 },
  "deepseek/deepseek-chat": { in: 3e-7, out: 1.2e-6 },
  "google/gemini-2.5-flash-lite": { in: 1e-7, out: 4e-7 },
};
const DEFAULT_PRICE = { in: 3e-7, out: 1.2e-6 };

export function estimateUsd(model: string, tokensIn: number, tokensOut: number): number {
  const p = PRICES[model] ?? DEFAULT_PRICE;
  return tokensIn * p.in + tokensOut * p.out;
}

export interface OrHooks {
  note?: (text: string) => void;
  signal?: AbortSignal;
}

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const TRANSIENT_RE = /timed? ?out|timeout|overloaded|rate.?limit|too many requests|econnreset|etimedout|econnrefused|socket|fetch failed|network|temporarily|try again|capacity|upstream|bad gateway|unavailable/i;

export function isRetryable(e: unknown): boolean {
  if (e instanceof MalformedOutputError) return true;
  const status = (e as { status?: number } | null)?.status;
  if (typeof status === "number") return status === 408 || status === 425 || status === 429 || status >= 500;
  const msg = e instanceof Error ? e.message : String(e);
  return TRANSIENT_RE.test(msg);
}

const brief = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 160);

function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const real = signals.filter((s): s is AbortSignal => !!s);
  if (!real.length) return undefined;
  return real.length === 1 ? real[0] : AbortSignal.any(real);
}

type Part = Record<string, unknown>;

function userContent(call: CallOptions, prompt: string): string | Part[] {
  const hasImages = !!call.images?.length;
  const hasExtra = !!call.extraParts?.length;
  if (!hasImages && !hasExtra) return prompt;
  const parts: Part[] = [{ type: "text", text: prompt }];
  for (const img of call.images ?? []) {
    parts.push({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.data.toString("base64")}` } });
  }
  for (const p of call.extraParts ?? []) parts.push(p as Part);
  return parts;
}

interface ChatResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  estimated: boolean;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && typeof p === "object" && typeof (p as Part).text === "string" ? ((p as Part).text as string) : ""))
      .join("");
  }
  return "";
}

export function openRouterLink(settings: Settings, hooks: OrHooks = {}): Llm {
  const userSignal = (call: CallOptions) => anySignal([call.signal, hooks.signal]);
  const userAborted = (call: CallOptions) => !!(call.signal?.aborted || hooks.signal?.aborted);

  async function chat(args: {
    role: Role;
    model: string;
    system: string;
    prompt: string;
    call: CallOptions;
    temperature: number;
    timeoutMs: number;
    responseFormat?: unknown;
  }): Promise<ChatResult> {
    const key = settings.keys.openRouter;
    if (!key) throw new Error("No OpenRouter key. Set OPENROUTER_API_KEY in .env or keys.openRouter in settings.");
    const body: Record<string, unknown> = {
      model: args.model,
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: userContent(args.call, args.prompt) },
      ],
      temperature: args.temperature,
      usage: { include: true },
      reasoning: { effort: args.call.reasoning ?? "low" },
    };
    if (args.responseFormat) body.response_format = args.responseFormat;

    const t = withTimeout(userSignal(args.call), args.timeoutMs);
    try {
      const res = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
        method: "POST",
        headers: orHeaders(key),
        body: JSON.stringify(body),
        signal: t.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new HttpError(`OpenRouter ${res.status}: ${raw.slice(0, 400)}`, res.status);
      let json: any;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new MalformedOutputError("OpenRouter returned a body that was not JSON");
      }
      if (json?.error) {
        const code = Number(json.error.code);
        throw new HttpError(`OpenRouter error: ${json.error.message ?? JSON.stringify(json.error).slice(0, 300)}`, Number.isFinite(code) && code >= 400 ? code : 502);
      }
      const choice = json?.choices?.[0];
      const text = contentToText(choice?.message?.content);
      const u = json?.usage ?? {};
      const tokensIn = Number(u.prompt_tokens ?? 0) || 0;
      const tokensOut = Number(u.completion_tokens ?? 0) || 0;
      const cost = typeof u.cost === "number" ? u.cost : typeof u.cost === "string" && u.cost.trim() !== "" ? Number(u.cost) : NaN;
      const hasCost = Number.isFinite(cost);
      return {
        text,
        tokensIn,
        tokensOut,
        usd: hasCost ? cost : estimateUsd(args.model, tokensIn, tokensOut),
        estimated: !hasCost,
      };
    } catch (e) {
      if (userAborted(args.call)) throw new UserAbortError();
      if (t.timedOut()) throw new Error(`timed out after ${Math.round(args.timeoutMs / 1000)} s`);
      throw e;
    } finally {
      t.clear();
    }
  }

  /** The retry loop shared by object() and text(). `attempt` gets the attempt number, the temperature and whether to remind. */
  async function withRetries<T>(
    label: string,
    call: CallOptions,
    attempt: (n: number, temperature: number, remind: boolean, timeoutMs: number) => Promise<T>,
    firstTemp: number,
  ): Promise<T> {
    const timeoutMs = call.timeoutMs ?? RETRY.defaultTimeoutMs;
    const budget = timeoutMs * RETRY.budgetFactor;
    const started = Date.now();
    let remind = false;
    let lastErr: unknown;
    let n = 0;
    for (n = 1; n <= RETRY.attempts; n++) {
      const remaining = budget - (Date.now() - started);
      if (n > 1 && remaining < timeoutMs / 2) {
        n--;
        break;
      }
      try {
        return await attempt(n, n === 1 ? firstTemp : 0, remind, Math.min(timeoutMs, Math.max(remaining, 1000)));
      } catch (e) {
        if (e instanceof UserAbortError || userAborted(call)) throw new UserAbortError();
        lastErr = e;
        if (!isRetryable(e)) throw e;
        remind = e instanceof MalformedOutputError;
        if (n >= RETRY.attempts) break;
        const wait = RETRY.backoffUnitMs * n;
        hooks.note?.(`${label}: attempt ${n} failed (${brief(e)}), retrying in ${(wait / 1000).toFixed(1)} s`);
        try {
          await sleep(wait, userSignal(call));
        } catch {
          throw new UserAbortError();
        }
      }
    }
    const attempts = Math.min(n, RETRY.attempts);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const err = lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    err.message = `${err.message} (after ${attempts} attempts in ${secs} s)`;
    throw err;
  }

  return {
    async object<S extends z.ZodType>(call: ObjectCall<S>) {
      const model = settings.models[call.role];
      const prep = prepareSchema(call.schema, true);
      const name = (call.name ?? "result").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || "result";
      const responseFormat = { type: "json_schema", json_schema: { name, strict: true, schema: prep.json } };
      const spent = { tokensIn: 0, tokensOut: 0, usd: 0, estimated: false };
      let useFormat = true;
      const object = await withRetries(
        `openrouter ${model}`,
        call,
        async (_n, temperature, remind, timeoutMs) => {
          const prompt = remind
            ? `${call.prompt}\n\n${JSON_REMINDER}\nSchema:\n${JSON.stringify(toJsonSchema(call.schema))}`
            : call.prompt;
          let r: ChatResult;
          try {
            r = await chat({ role: call.role, model, system: call.system, prompt, call, temperature, timeoutMs, responseFormat: useFormat ? responseFormat : undefined });
          } catch (e) {
            // some models reject response_format outright: drop it and rely on the prompt plus lenient extraction
            if (useFormat && e instanceof HttpError && e.status === 400 && /response_format|json_schema|structured|schema/i.test(e.message)) {
              useFormat = false;
              r = await chat({ role: call.role, model, system: call.system, prompt: `${prompt}\n\nAnswer with JSON matching this schema:\n${JSON.stringify(prep.json)}`, call, temperature, timeoutMs });
            } else throw e;
          }
          spent.tokensIn += r.tokensIn;
          spent.tokensOut += r.tokensOut;
          spent.usd += r.usd;
          spent.estimated ||= r.estimated;
          return parseObjectText(call.schema, prep, r.text) as z.infer<S>;
        },
        call.temperature ?? RETRY.firstTemperature,
      );
      const usage: Usage = { model, ...spent, provider: "openrouter", coveredBy: null };
      return { object, usage };
    },

    async text(call: TextCall) {
      const model = settings.models[call.role];
      const spent = { tokensIn: 0, tokensOut: 0, usd: 0, estimated: false };
      const text = await withRetries(
        `openrouter ${model}`,
        call,
        async (_n, temperature, _remind, timeoutMs) => {
          const r = await chat({ role: call.role, model, system: call.system, prompt: call.prompt, call, temperature, timeoutMs });
          spent.tokensIn += r.tokensIn;
          spent.tokensOut += r.tokensOut;
          spent.usd += r.usd;
          spent.estimated ||= r.estimated;
          if (!r.text.trim()) throw new HttpError("OpenRouter returned an empty answer", 502);
          return r.text;
        },
        call.temperature ?? RETRY.firstTemperature,
      );
      const usage: Usage = { model, ...spent, provider: "openrouter", coveredBy: null };
      return { text, usage };
    },
  };
}

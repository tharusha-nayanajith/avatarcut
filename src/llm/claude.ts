// Claude Code link: the user's logged-in Claude Code through the Agent SDK. No API key is used.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { z } from "zod";
import { Semaphore, withTimeout } from "../core/pool.js";
import type { Settings } from "../core/settings.js";
import { JSON_REMINDER, MalformedOutputError, extractJson, prepareSchema, toJsonSchema, validateStructured } from "./json.js";
import {
  ensureProbed,
  markLimited,
  markNotLoggedIn,
  planUsableFor,
  resolveCli,
  roleModel,
  runLadder,
  type ProbedPlanLink,
} from "./plans.js";
import { UserAbortError, type CallOptions, type ObjectCall, type Role, type TextCall, type Usage } from "./types.js";

const gate = new Semaphore(3);
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_SYSTEM = "Answer directly with no preamble.";
/** Env vars that make Claude Code bill an API account instead of the user's plan login. */
const BILLING_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const API_KEY_SOURCES = new Set(["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"]);

export interface ClaudeHooks {
  note?: (text: string) => void;
  signal?: AbortSignal;
}

interface RawRun {
  text: string;
  structured: unknown;
  usage: Usage;
}

function buildPrompt(call: CallOptions, prompt: string): string | AsyncIterable<SDKUserMessage> {
  if (!call.images?.length) return prompt;
  const content = [
    ...call.images.map((img) => ({
      type: "image" as const,
      source: { type: "base64" as const, media_type: img.mediaType as "image/png" | "image/jpeg" | "image/gif" | "image/webp", data: img.data.toString("base64") },
    })),
    { type: "text" as const, text: prompt },
  ];
  const msg: SDKUserMessage = { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
  return (async function* () {
    yield msg;
  })();
}

export function claudeLink(settings: Settings, hooks: ClaudeHooks = {}): ProbedPlanLink {
  const userAborted = (call: CallOptions) => !!(call.signal?.aborted || hooks.signal?.aborted);

  async function runOnce(args: {
    model: string;
    effort: string;
    system: string;
    prompt: string;
    call: CallOptions;
    schemaJson?: Record<string, unknown>;
  }): Promise<RawRun> {
    const { call } = args;
    const parent = call.signal && hooks.signal ? AbortSignal.any([call.signal, hooks.signal]) : (call.signal ?? hooks.signal);
    const timeoutMs = call.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return gate.run(async () => {
      if (parent?.aborted) throw new UserAbortError();
      const t = withTimeout(parent, timeoutMs);
      const ctl = new AbortController();
      t.signal.addEventListener("abort", () => ctl.abort(), { once: true });
      const cwd = await mkdtemp(join(tmpdir(), "avatarcut-claude-"));
      const cli = await resolveCli("claude", settings.claude.executablePath);
      let q: ReturnType<typeof query> | null = null;
      try {
        const options: Options = {
          model: args.model,
          systemPrompt: args.system || DEFAULT_SYSTEM,
          tools: [],
          maxTurns: 3,
          settingSources: [],
          cwd,
          abortController: ctl,
          persistSession: false,
          effort: args.effort as Options["effort"],
          env: Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !BILLING_ENV.includes(k))) as Record<string, string>,
        };
        if (settings.claude.executablePath) options.pathToClaudeCodeExecutable = cli ? (cli.prefix[0] ?? cli.bin) : settings.claude.executablePath;
        if (args.schemaJson) options.outputFormat = { type: "json_schema", schema: args.schemaJson };

        q = query({ prompt: buildPrompt(call, args.prompt), options });
        let onPlan = true;
        let rejected: { until: number | null; kind?: string } | null = null;
        let result: Extract<SDKMessage, { type: "result" }> | null = null;
        for await (const m of q) {
          if (m.type === "system" && m.subtype === "init") {
            onPlan = !API_KEY_SOURCES.has(m.apiKeySource);
            // Never spend API money from the plan link: stop before any model call is made.
            if (!onPlan) throw new Error(`Claude Code would bill an API key (${m.apiKeySource}) instead of the plan login`);
          } else if (m.type === "rate_limit_event") {
            const info = m.rate_limit_info;
            if (info.status === "rejected") {
              const raw = info.resetsAt;
              rejected = { until: raw == null ? null : raw < 1e12 ? raw * 1000 : raw, kind: info.rateLimitType };
            }
          } else if (m.type === "auth_status" && m.error) {
            markNotLoggedIn("claude", m.error.slice(0, 200));
            throw new Error(`Claude Code is not logged in: ${m.error}`);
          } else if (m.type === "result") {
            result = m;
          }
        }
        if (!result) {
          if (t.timedOut()) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`);
          if (parent?.aborted) throw new UserAbortError();
          throw new Error("Claude Code returned no result");
        }
        if (result.subtype !== "success" || result.is_error) {
          const detail = "result" in result && typeof result.result === "string" ? result.result : result.subtype;
          if (rejected) {
            const mins = rejected.until ? Math.max(1, Math.round((rejected.until - Date.now()) / 60_000)) : 10;
            throw new Error(`Claude Code usage limit reached (${rejected.kind ?? "plan"}), resets in ${mins} min`);
          }
          throw new Error(`Claude Code failed: ${String(detail).slice(0, 400)}`);
        }
        let tokensIn = 0;
        let tokensOut = 0;
        for (const u of Object.values(result.modelUsage ?? {})) {
          tokensIn += (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0);
          tokensOut += u.outputTokens ?? 0;
        }
        const usage: Usage = {
          model: args.model,
          tokensIn,
          tokensOut,
          usd: onPlan ? 0 : (result.total_cost_usd ?? 0),
          estimated: true,
          provider: "claude-code",
          coveredBy: onPlan ? "claude-plan" : null,
        };
        return { text: result.result ?? "", structured: result.structured_output, usage };
      } catch (e) {
        if (parent?.aborted) throw new UserAbortError();
        if (t.timedOut()) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`);
        throw e;
      } finally {
        t.clear();
        try {
          q?.close();
        } catch {
          /* already closed */
        }
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  const modelFor = (role: Role) => {
    const rm = roleModel(settings, "claude", role);
    if (!rm) throw new Error(`Claude Code is not set up for ${role}`);
    return rm;
  };

  const link: ProbedPlanLink = {
    name: "claude-code",
    ensureProbed: () => ensureProbed("claude", settings),
    usableFor: (role) => planUsableFor("claude", settings, role),

    async object<S extends z.ZodType>(call: ObjectCall<S>) {
      const rm = modelFor(call.role);
      const prep = prepareSchema(call.schema, false);
      const schemaJson = prep.json;
      return runLadder(
        "claude",
        rm.model,
        async (model) => {
          let lastShape: unknown;
          let spent: Usage | null = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            const prompt = attempt === 1 ? call.prompt : `${call.prompt}\n\n${JSON_REMINDER}\nSchema:\n${JSON.stringify(toJsonSchema(call.schema))}`;
            const raw = await runOnce({ model, effort: rm.effort, system: call.system, prompt, call, schemaJson });
            spent = spent ? { ...raw.usage, tokensIn: spent.tokensIn + raw.usage.tokensIn, tokensOut: spent.tokensOut + raw.usage.tokensOut, usd: spent.usd + raw.usage.usd } : raw.usage;
            try {
              let value = raw.structured;
              if (value === undefined || value === null) value = extractJson(raw.text);
              if (value === undefined) throw new MalformedOutputError("no JSON in the answer");
              return { object: validateStructured(call.schema, prep, value) as z.infer<S>, usage: spent };
            } catch (e) {
              if (!(e instanceof MalformedOutputError) && !(e instanceof SyntaxError)) throw e;
              lastShape = e;
              if (attempt === 1) hooks.note?.(`claude ${model}: the answer had the wrong shape, asking once more`);
            }
          }
          throw new Error(`Claude Code answered with the wrong shape twice: ${(lastShape as Error).message}`);
        },
        { note: hooks.note, isAbort: (e) => e instanceof UserAbortError },
      );
    },

    async text(call: TextCall) {
      const rm = modelFor(call.role);
      return runLadder(
        "claude",
        rm.model,
        async (model) => {
          const raw = await runOnce({ model, effort: rm.effort, system: call.system, prompt: call.prompt, call });
          if (!raw.text.trim()) throw new Error("Claude Code returned an empty answer");
          return { text: raw.text, usage: raw.usage };
        },
        { note: hooks.note, isAbort: (e) => e instanceof UserAbortError },
      );
    },
  };
  return link;
}

export { markLimited };

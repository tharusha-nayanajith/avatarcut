// Codex link: the user's logged-in Codex CLI as a subprocess (`codex exec`).
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { Semaphore, withTimeout } from "../core/pool.js";
import type { Settings } from "../core/settings.js";
import { extFromMediaType } from "../core/media.js";
import { JSON_REMINDER, MalformedOutputError, parseObjectText, prepareSchema, toJsonSchema } from "./json.js";
import {
  classifyPlanError,
  clampEffort,
  cliEnv,
  ensureProbed,
  markNotLoggedIn,
  planUsableFor,
  resolveCli,
  roleModel,
  runLadder,
  type ProbedPlanLink,
} from "./plans.js";
import { UserAbortError, type CallOptions, type ObjectCall, type Role, type TextCall, type Usage } from "./types.js";

const gate = new Semaphore(3);
const MIN_TIMEOUT_MS = 180_000;
const PLANNER_TIMEOUT_MS = 600_000;

export interface CodexHooks {
  note?: (text: string) => void;
  signal?: AbortSignal;
}

interface Events {
  lastAgentMessage: string;
  tokensIn: number;
  tokensOut: number;
  failure: string | null;
}

/** Pull a readable message out of an error that may itself be JSON, e.g. {"error":{"message":"..."}}. */
export function plainMessage(raw: string): string {
  const s = raw.trim();
  try {
    const j = JSON.parse(s);
    const m = j?.error?.message ?? j?.message ?? (typeof j?.error === "string" ? j.error : null) ?? j?.detail;
    if (typeof m === "string") return plainMessage(m);
  } catch {
    /* not JSON */
  }
  const i = s.indexOf("{");
  if (i > 0) {
    const inner = plainMessage(s.slice(i));
    if (inner !== s.slice(i)) return inner;
  }
  return s;
}

/** Read the JSONL event stream. Event names differ a little between versions, so match loosely. */
export function parseEvents(stdout: string): Events {
  const ev: Events = { lastAgentMessage: "", tokensIn: 0, tokensOut: 0, failure: null };
  for (const line of stdout.split(/\r?\n/)) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    let j: any;
    try {
      j = JSON.parse(l);
    } catch {
      continue;
    }
    const type = String(j.type ?? j.msg?.type ?? "");
    if (type === "item.completed" && j.item) {
      const it = j.item;
      if ((it.type === "agent_message" || it.item_type === "assistant_message") && typeof it.text === "string") ev.lastAgentMessage = it.text;
    } else if (type === "agent_message" && typeof (j.message ?? j.msg?.message) === "string") {
      ev.lastAgentMessage = j.message ?? j.msg.message;
    } else if (type === "turn.completed" || type === "task_complete") {
      const u = j.usage ?? j.msg?.usage ?? j.info?.total_token_usage;
      if (u) {
        ev.tokensIn = Number(u.input_tokens ?? 0) || ev.tokensIn;
        ev.tokensOut = Number(u.output_tokens ?? 0) || ev.tokensOut;
      }
    } else if (type === "turn.failed" || type === "error" || type === "stream_error") {
      const m = j.error?.message ?? j.message ?? j.msg?.message ?? (typeof j.error === "string" ? j.error : null);
      if (typeof m === "string") ev.failure = plainMessage(m);
    }
  }
  return ev;
}

function spawnCapture(
  bin: string,
  args: string[],
  opts: { input: string; env: NodeJS.ProcessEnv; cwd: string; signal: AbortSignal },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, signal: opts.signal });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input);
  });
}

export function codexLink(settings: Settings, hooks: CodexHooks = {}): ProbedPlanLink {
  const timeoutFor = (role: Role, call: CallOptions) => call.timeoutMs ?? (role === "textPlanner" ? PLANNER_TIMEOUT_MS : MIN_TIMEOUT_MS);

  async function runOnce(args: {
    role: Role;
    model: string;
    effort: string;
    system: string;
    prompt: string;
    call: CallOptions;
    schemaJson?: Record<string, unknown>;
  }): Promise<{ text: string; usage: Usage }> {
    const { call } = args;
    const parent = call.signal && hooks.signal ? AbortSignal.any([call.signal, hooks.signal]) : (call.signal ?? hooks.signal);
    const timeoutMs = timeoutFor(args.role, call);
    return gate.run(async () => {
      if (parent?.aborted) throw new UserAbortError();
      const cli = await resolveCli("codex");
      if (!cli) throw new Error("codex was not found on PATH");
      const t = withTimeout(parent, timeoutMs);
      const dir = await mkdtemp(join(tmpdir(), "avatarcut-codex-"));
      try {
        const answerFile = join(dir, "answer.txt");
        const flags = [
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--ignore-rules",
          "--sandbox",
          "read-only",
          "--json",
          "--color",
          "never",
          "-C",
          dir,
          "-m",
          args.model,
          "-c",
          `model_reasoning_effort="${clampEffort(args.model, args.effort)}"`,
          "-o",
          answerFile,
        ];
        let tail = "";
        if (args.schemaJson) {
          const schemaFile = join(dir, "schema.json");
          await writeFile(schemaFile, JSON.stringify(args.schemaJson));
          flags.push("--output-schema", schemaFile);
          tail = "\n\nAnswer with only a single JSON value that is valid for the output schema. No commentary, no code fences.";
        }
        let n = 0;
        for (const img of call.images ?? []) {
          const f = join(dir, `image-${++n}.${extFromMediaType(img.mediaType).replace(/^\./, "") || "png"}`);
          await writeFile(f, img.data);
          flags.push("-i", f);
        }
        flags.push("-"); // prompt on stdin
        const stdin = `${args.system}\n\n----\n\n${args.prompt}${tail}`;

        let r: { code: number; stdout: string; stderr: string };
        try {
          r = await spawnCapture(cli.bin, [...cli.prefix, ...flags], { input: stdin, env: cliEnv(settings, "codex"), cwd: dir, signal: t.signal });
        } catch (e) {
          if (parent?.aborted) throw new UserAbortError();
          if (t.timedOut()) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`);
          throw e;
        }
        const ev = parseEvents(r.stdout);
        let answer = "";
        try {
          answer = (await readFile(answerFile, "utf8")).trim();
        } catch {
          /* fall back to events */
        }
        if (!answer) answer = ev.lastAgentMessage.trim();
        if (ev.failure && !answer) throw new Error(`Codex failed: ${ev.failure}`);
        if (r.code !== 0 && !answer) {
          const msg = plainMessage(ev.failure ?? r.stderr.trim().split(/\r?\n/).slice(-4).join(" ")) || `codex exited with code ${r.code}`;
          throw new Error(`Codex failed: ${msg.slice(0, 400)}`);
        }
        if (!answer) throw new Error("Codex returned an empty answer");
        return {
          text: answer,
          usage: {
            model: args.model,
            tokensIn: ev.tokensIn,
            tokensOut: ev.tokensOut,
            usd: 0,
            estimated: true,
            provider: "codex",
            coveredBy: "chatgpt-plan",
          },
        };
      } finally {
        t.clear();
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  const modelFor = (role: Role) => {
    const rm = roleModel(settings, "codex", role);
    if (!rm) throw new Error(`Codex is not set up for ${role}`);
    return rm;
  };

  const classify = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    if (classifyPlanError(msg).kind === "auth") markNotLoggedIn("codex", msg.slice(0, 200));
  };

  return {
    name: "codex",
    ensureProbed: () => ensureProbed("codex", settings),
    usableFor: (role) => planUsableFor("codex", settings, role),

    async object<S extends z.ZodType>(call: ObjectCall<S>) {
      const rm = modelFor(call.role);
      const prep = prepareSchema(call.schema, true);
      return runLadder(
        "codex",
        rm.model,
        async (model) => {
          let lastShape: unknown;
          let spent: Usage | null = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            const prompt = attempt === 1 ? call.prompt : `${call.prompt}\n\n${JSON_REMINDER}\nSchema:\n${JSON.stringify(toJsonSchema(call.schema))}`;
            const raw = await runOnce({ role: call.role, model, effort: rm.effort, system: call.system, prompt, call, schemaJson: prep.json });
            spent = spent ? { ...raw.usage, tokensIn: spent.tokensIn + raw.usage.tokensIn, tokensOut: spent.tokensOut + raw.usage.tokensOut } : raw.usage;
            try {
              return { object: parseObjectText(call.schema, prep, raw.text) as z.infer<S>, usage: spent };
            } catch (e) {
              if (!(e instanceof MalformedOutputError)) throw e;
              lastShape = e;
              if (attempt === 1) hooks.note?.(`codex ${model}: the answer had the wrong shape, asking once more`);
            }
          }
          throw new Error(`Codex answered with the wrong shape twice: ${(lastShape as Error).message}`);
        },
        { note: hooks.note, isAbort: (e) => e instanceof UserAbortError },
      ).catch((e) => {
        classify(e);
        throw e;
      });
    },

    async text(call: TextCall) {
      const rm = modelFor(call.role);
      return runLadder(
        "codex",
        rm.model,
        (model) => runOnce({ role: call.role, model, effort: rm.effort, system: call.system, prompt: call.prompt, call }),
        { note: hooks.note, isAbort: (e) => e instanceof UserAbortError },
      ).catch((e) => {
        classify(e);
        throw e;
      });
    },
  };
}

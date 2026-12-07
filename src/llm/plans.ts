// Plan (subscription) link bookkeeping: CLI discovery, lazy status probe, model ladders, benching, error classification.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { run } from "../core/media.js";
import type { Settings } from "../core/settings.js";
import type { PlanLink, Role } from "./types.js";

export type PlanName = "claude" | "codex";
export type PlanState = "checking" | "off" | "not-installed" | "not-logged-in" | "ready" | "limited" | "error";

export interface PlanStatus {
  state: PlanState;
  /** Epoch ms when a `limited` plan becomes usable again. */
  until?: number;
  detail?: string;
}

/** A plan link that can check its own status lazily. The chain calls this before asking usableFor(). */
export interface ProbedPlanLink extends PlanLink {
  ensureProbed?(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// Status store (process-wide)

const statuses = new Map<PlanName, PlanStatus>();
const probes = new Map<PlanName, Promise<void>>();
const benched = new Map<string, { until: number | null; reason: string }>();
let codexOffered: string[] | null = null;
const codexEfforts = new Map<string, string[]>();
const cliCache = new Map<string, Cli | null>();

export function resetPlanState(): void {
  statuses.clear();
  probes.clear();
  benched.clear();
  cliCache.clear();
  codexOffered = null;
  codexEfforts.clear();
}

export function getPlanStatus(name: PlanName): PlanStatus {
  const s = statuses.get(name) ?? { state: "checking" };
  if (s.state === "limited" && s.until != null && s.until <= Date.now()) {
    const ready: PlanStatus = { state: "ready" };
    statuses.set(name, ready);
    return ready;
  }
  return s;
}

export function setPlanStatus(name: PlanName, status: PlanStatus): void {
  statuses.set(name, status);
}

export const markNotLoggedIn = (name: PlanName, detail?: string) => setPlanStatus(name, { state: "not-logged-in", detail });
export const markLimited = (name: PlanName, until: number, detail?: string) => setPlanStatus(name, { state: "limited", until, detail });

// ---------------------------------------------------------------------------------------------------------------
// CLI discovery. Windows npm installs only expose .cmd shims, which cannot be spawned without a shell, so the shim
// is read to find the real .exe or .js it launches.

export interface Cli {
  bin: string;
  prefix: string[];
}

function fromPath(path: string): Cli | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".exe")) return { bin: path, prefix: [] };
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return { bin: process.execPath, prefix: [path] };
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    try {
      const text = readFileSync(path, "utf8");
      // The shim also mentions node.exe for its own runtime check, so take the last target that exists.
      const targets = [...text.matchAll(/"%dp0%\\([^"]+\.(?:exe|js|mjs))"/gi)].map((x) => x[1]).filter((p) => !/^node\.exe$/i.test(p));
      for (const rel of targets.reverse()) {
        const target = join(dirname(path), ...rel.split(/[\\/]/));
        if (existsSync(target)) return fromPath(target);
      }
    } catch {
      /* unreadable shim */
    }
    return null;
  }
  if (process.platform !== "win32" && !/\.[a-z0-9]+$/i.test(path)) return { bin: path, prefix: [] };
  return null;
}

export async function resolveCli(name: string, override?: string | null): Promise<Cli | null> {
  if (override) return fromPath(override) ?? { bin: override, prefix: [] };
  if (cliCache.has(name)) return cliCache.get(name)!;
  let found: Cli | null = null;
  try {
    const r = await run(process.platform === "win32" ? "where.exe" : "which", [name]);
    if (r.code === 0) {
      for (const line of r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        found = fromPath(line);
        if (found) break;
      }
    }
  } catch {
    found = null;
  }
  cliCache.set(name, found);
  return found;
}

export function cliEnv(settings: Settings, plan: PlanName): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (plan === "codex" && settings.codex.codexHome) env.CODEX_HOME = settings.codex.codexHome;
  return env;
}

// ---------------------------------------------------------------------------------------------------------------
// Probes: cheap checks, never a model call.

async function probeClaude(settings: Settings): Promise<PlanStatus> {
  const cli = await resolveCli("claude", settings.claude.executablePath);
  if (!cli) return { state: "not-installed", detail: "claude was not found on PATH" };
  try {
    const v = await run(cli.bin, [...cli.prefix, "--version"], { env: cliEnv(settings, "claude") });
    if (v.code !== 0) return { state: "error", detail: v.stderr.trim().slice(0, 200) || "claude --version failed" };
    const a = await run(cli.bin, [...cli.prefix, "auth", "status"], { env: cliEnv(settings, "claude") });
    const out = `${a.stdout}\n${a.stderr}`;
    try {
      const j = JSON.parse(a.stdout);
      if (j && j.loggedIn === false) return { state: "not-logged-in", detail: "run `claude` and log in" };
      if (j && j.loggedIn === true) return { state: "ready" };
    } catch {
      /* not JSON */
    }
    if (/not logged in|no.*credentials/i.test(out)) return { state: "not-logged-in" };
    return { state: "ready" };
  } catch (e) {
    return { state: "error", detail: (e as Error).message };
  }
}

async function probeCodex(settings: Settings): Promise<PlanStatus> {
  const cli = await resolveCli("codex");
  if (!cli) return { state: "not-installed", detail: "codex was not found on PATH" };
  const env = cliEnv(settings, "codex");
  try {
    const r = await run(cli.bin, [...cli.prefix, "login", "status"], { env });
    const out = `${r.stdout}\n${r.stderr}`;
    if (r.code !== 0 || /not logged in/i.test(out)) return { state: "not-logged-in", detail: "run `codex login`" };
    try {
      const m = await run(cli.bin, [...cli.prefix, "debug", "models"], { env });
      const j = JSON.parse(m.stdout) as { models?: { slug: string; visibility?: string; supported_reasoning_levels?: { effort: string }[] }[] };
      if (j.models?.length) {
        codexOffered = j.models.filter((x) => x.visibility !== "hide").map((x) => x.slug);
        for (const x of j.models) codexEfforts.set(x.slug, (x.supported_reasoning_levels ?? []).map((l) => l.effort));
      }
    } catch {
      codexOffered = null; // catalog unavailable: do not filter the ladder
    }
    return { state: "ready" };
  } catch (e) {
    return { state: "error", detail: (e as Error).message };
  }
}

/** Probe once per process. Later calls return the same promise. */
export function ensureProbed(name: PlanName, settings: Settings): Promise<void> {
  let p = probes.get(name);
  if (!p) {
    if (!settings[name].enabled) {
      setPlanStatus(name, { state: "off" });
      p = Promise.resolve();
    } else {
      p = (name === "claude" ? probeClaude(settings) : probeCodex(settings)).then((s) => {
        // an event during a call (auth failure, limit) may already have written a newer status
        if (getPlanStatus(name).state === "checking") setPlanStatus(name, s);
      });
    }
    probes.set(name, p);
  }
  return p;
}

// ---------------------------------------------------------------------------------------------------------------
// Roles and ladders

const ROLE_MAP: Partial<Record<Role, { switch: "thinking" | "writing" | "vision"; model: "planner" | "writer" | "vision" }>> = {
  textPlanner: { switch: "thinking", model: "planner" },
  textCheap: { switch: "writing", model: "writer" },
  visionCheap: { switch: "vision", model: "vision" },
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export function roleModel(settings: Settings, plan: PlanName, role: Role): { model: string; effort: Effort } | null {
  const m = ROLE_MAP[role];
  if (!m) return null;
  const cfg = settings[plan];
  if (!cfg.enabled || !cfg[m.switch]) return null;
  const model = cfg.models[m.model];
  if (!model) return null;
  return { model, effort: cfg.effort[m.model] };
}

export const CLAUDE_LADDER = ["claude-fable-5-1", "claude-opus-5-5"];
export const CODEX_LADDER = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"];

const benchKey = (plan: PlanName, model: string) => `${plan}:${model}`;

export function isBenched(plan: PlanName, model: string): boolean {
  const b = benched.get(benchKey(plan, model));
  if (!b) return false;
  if (b.until != null && b.until <= Date.now()) {
    benched.delete(benchKey(plan, model));
    return false;
  }
  return true;
}

export function benchModel(plan: PlanName, model: string, until: number | null, reason: string): void {
  benched.set(benchKey(plan, model), { until, reason });
}

/** Models to try for a picked model: the picked one and those after it, minus benched ones (and, for Codex, minus models the account lacks). */
export function ladderFor(plan: PlanName, picked: string): string[] {
  const base = plan === "claude" ? CLAUDE_LADDER : CODEX_LADDER;
  const i = base.indexOf(picked);
  let list = i >= 0 ? base.slice(i) : [picked];
  if (plan === "codex" && codexOffered) list = list.filter((m) => codexOffered!.includes(m));
  return list.filter((m) => !isBenched(plan, m));
}

export function planUsableFor(plan: PlanName, settings: Settings, role: Role): boolean {
  if (!settings[plan].enabled) return false;
  if (getPlanStatus(plan).state !== "ready") return false;
  const rm = roleModel(settings, plan, role);
  return !!rm && ladderFor(plan, rm.model).length > 0;
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];

/** Clamp an effort to the nearest level the model supports (ties go to the lower level). */
export function clampEffort(model: string, wanted: string): string {
  const supported = codexEfforts.get(model);
  if (!supported || !supported.length || supported.includes(wanted)) return wanted;
  const w = EFFORT_ORDER.indexOf(wanted);
  let best = supported[0];
  let bestD = Infinity;
  for (const s of supported) {
    const d = Math.abs(EFFORT_ORDER.indexOf(s) - w);
    if (d < bestD) {
      best = s;
      bestD = d;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------------------
// Error classification

export type PlanErrorKind = "auth" | "limit" | "model" | "other";

const AUTH_RE = /not logged in|log ?in again|please (?:run )?\/?log ?in|run .{0,20}login|authentication (?:failed|required|error)|unauthori[sz]ed|invalid (?:api key|token|credentials)|oauth token|token (?:has )?expired|session expired|\b401\b|credentials/i;
const MODEL_RE = /model[^.\n]{0,80}(?:not (?:found|available|supported|enabled)|does not exist|doesn'?t exist|unknown|unavailable|refus|no access|not allowed)|(?:not have|no|without) access to[^.\n]{0,40}model|(?:unknown|unsupported|invalid|unavailable) model|not supported when using|selected model|model_not_found/i;
const LIMIT_RE = /rate.?limit|usage limit|limit (?:reached|exceeded)|hit your[^.\n]{0,40}limit|too many requests|\b429\b|quota|out of (?:usage|credits)|try again (?:in|at|after)|resets? (?:in|at)/i;

/** Parse "N min", "N sec", "N hours" style reset hints into an epoch ms. */
export function parseResetMs(message: string, now = Date.now()): number | null {
  const m = message.match(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = m[2].toLowerCase();
  const mult = u.startsWith("h") ? 3_600_000 : u.startsWith("m") ? 60_000 : 1000;
  return now + Math.round(n * mult);
}

export function classifyPlanError(message: string): { kind: PlanErrorKind; until?: number } {
  if (AUTH_RE.test(message) && !LIMIT_RE.test(message)) return { kind: "auth" };
  if (MODEL_RE.test(message) && !/usage limit|rate.?limit/i.test(message)) return { kind: "model" };
  if (LIMIT_RE.test(message)) return { kind: "limit", until: parseResetMs(message) ?? undefined };
  if (AUTH_RE.test(message)) return { kind: "auth" };
  return { kind: "other" };
}

export const DEFAULT_LIMIT_MS = 10 * 60_000;

/**
 * Try the picked model, stepping down the ladder when the account refuses a model or that model's usage window is
 * exhausted. Other errors go straight to the caller (the chain then falls back to the next link).
 */
export async function runLadder<T>(
  plan: PlanName,
  picked: string,
  fn: (model: string) => Promise<T>,
  opts: { note?: (t: string) => void; isAbort?: (e: unknown) => boolean } = {},
): Promise<T> {
  const tried = new Set<string>();
  let last: unknown;
  let earliestReset: number | null = null;
  let limitHit = false;
  for (;;) {
    const next = ladderFor(plan, picked).find((m) => !tried.has(m));
    if (!next) break;
    tried.add(next);
    try {
      return await fn(next);
    } catch (e) {
      if (opts.isAbort?.(e)) throw e;
      const message = e instanceof Error ? e.message : String(e);
      const c = classifyPlanError(message);
      if (c.kind === "auth") {
        markNotLoggedIn(plan, message.slice(0, 200));
        throw e;
      }
      if (c.kind === "model" || c.kind === "limit") {
        const until = c.kind === "limit" ? (c.until ?? Date.now() + DEFAULT_LIMIT_MS) : null;
        benchModel(plan, next, until, c.kind === "limit" ? "limit" : "refused");
        if (c.kind === "limit") {
          limitHit = true;
          earliestReset = earliestReset == null ? until : Math.min(earliestReset, until!);
        }
        const following = ladderFor(plan, picked).find((m) => !tried.has(m));
        opts.note?.(
          `${plan}: ${next} ${c.kind === "limit" ? "is rate limited" : "was refused by this account"}${following ? `, trying ${following}` : ""}`,
        );
        last = e;
        continue;
      }
      throw e;
    }
  }
  if (last) {
    if (limitHit && earliestReset != null) markLimited(plan, earliestReset, "model limits reached");
    throw last;
  }
  throw new Error(`${plan}: no usable model is left for ${picked}`);
}

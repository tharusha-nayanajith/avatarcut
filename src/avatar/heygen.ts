// HeyGen through its MCP server (https://mcp.heygen.com/mcp/v1/), signed in with OAuth.
// Layers, bottom up: result unwrapping and defensive field reading (pure), account/plan maths (pure),
// HeygenSession (the real MCP connection), HeygenEngine (uploads, create, poll, download).
import { statSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import open from "open";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { sleep } from "../core/pool.js";
import { mediaTypeFromExt } from "../core/media.js";
import { SettingsSchema, type Settings } from "../core/settings.js";
import {
  AvatarRefused,
  type AvatarEngine,
  type AvatarInput,
  type AvatarQuote,
  type AvatarResult,
  type CanTake,
} from "./engines.js";
import { AuthStore, FileOAuthProvider, HeygenNotConnectedError, LOGIN_TIMEOUT_MS, startLoopback } from "./oauth.js";

export { HeygenNotConnectedError } from "./oauth.js";

export const HEYGEN_MCP_URL = "https://mcp.heygen.com/mcp/v1/";
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const POLL_MS = 8_000;
export const RENDER_TIMEOUT_MS = 30 * 60_000;

// ---------------------------------------------------------------------------------------------------------------
// Result unwrapping and defensive reading

export interface RawToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: unknown;
}

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
        .filter(Boolean)
        .join("\n")
    : "";

/** structuredContent, else the JSON in the text parts, with a lone `data` wrapper removed. Error results throw. */
export function unwrapToolResult(res: RawToolResult): any {
  const text = textOf(res.content);
  if (res.isError) {
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = String(j?.message ?? j?.error?.message ?? j?.error ?? text);
    } catch {
      /* plain text */
    }
    throw new Error(msg.trim().slice(0, 400) || "HeyGen tool call failed");
  }
  let value: any = res.structuredContent;
  if (value == null || typeof value !== "object") {
    try {
      value = JSON.parse(text);
    } catch {
      value = text ? { text } : {};
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "data") return value.data;
  }
  return value;
}

const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Breadth-first search for the first non-null value under any of `names`, ignoring snake/camel case. */
export function deepFind(obj: unknown, names: string[]): unknown {
  const wanted = names.map(norm);
  const queue: unknown[] = [obj];
  const seen = new Set<unknown>();
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const entries = Array.isArray(cur) ? cur.map((v, i) => [String(i), v] as const) : Object.entries(cur as Record<string, unknown>);
    for (const w of wanted) {
      for (const [k, v] of entries) if (norm(k) === w && v != null) return v;
    }
    for (const [, v] of entries) if (v && typeof v === "object") queue.push(v);
  }
  return undefined;
}

export const deepString = (obj: unknown, names: string[]): string | undefined => {
  const v = deepFind(obj, names);
  return typeof v === "string" && v ? v : typeof v === "number" ? String(v) : undefined;
};

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** Case-insensitive tool lookup: exact name first, else a name that ends with a wanted one (a prefixed server). */
export function findTool<T extends { name: string }>(tools: T[], wanted: string | string[]): T | undefined {
  for (const w of Array.isArray(wanted) ? wanted : [wanted]) {
    const lw = w.toLowerCase();
    const hit = tools.find((t) => t.name.toLowerCase() === lw) ?? tools.find((t) => t.name.toLowerCase().endsWith(lw));
    if (hit) return hit;
  }
  return undefined;
}

/** Rename argument keys to the snake_case or camelCase spelling the tool's input schema actually uses. */
export function fitArgsToSchema(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (!props) return args;
  const byNorm = new Map(Object.keys(props).map((k) => [norm(k), k]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[byNorm.get(norm(k)) ?? k] = v;
  return out;
}

/** Whether the tool's schema mentions a field (true when the schema is unknown). */
const schemaHas = (schema: unknown, key: string): boolean => {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !props || Object.keys(props).some((k) => norm(k) === norm(key));
};

// ---------------------------------------------------------------------------------------------------------------
// Account and plan

export interface HeygenPlan {
  name: string;
  usdPerMonth: number;
  creditsPerMonth: number;
}
export const HEYGEN_PLANS: HeygenPlan[] = [
  { name: "free", usdPerMonth: 0, creditsPerMonth: 0 },
  { name: "creator", usdPerMonth: 29, creditsPerMonth: 600 },
  { name: "pro", usdPerMonth: 49, creditsPerMonth: 1000 },
  { name: "business", usdPerMonth: 149, creditsPerMonth: 1500 },
];

export function matchPlan(planName: string | null | undefined): HeygenPlan | null {
  const n = (planName ?? "").toLowerCase();
  if (!n) return null;
  // Check the longer names first so "professional" cannot be shadowed by anything shorter.
  for (const name of ["business", "creator", "pro", "free"]) if (n.includes(name)) return HEYGEN_PLANS.find((p) => p.name === name)!;
  return null;
}

export function usdPerCredit(planName: string | null | undefined): number {
  const p = matchPlan(planName);
  return p && p.creditsPerMonth > 0 ? p.usdPerMonth / p.creditsPerMonth : 0;
}

export interface AccountInfo {
  email: string | null;
  plan: string | null;
  creditsLeft: number | null;
  resetsAt: number | null;
}

function sumRemaining(x: unknown): number | null {
  if (Array.isArray(x)) {
    const parts = x.map(sumRemaining).filter((n): n is number => n != null);
    return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
  }
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const direct = num(o.remaining ?? o.remaining_credits ?? o.remainingCredits);
    if (direct != null) return direct;
    if (o.pots) return sumRemaining(o.pots);
    const parts = Object.values(o).map((v) => (v && typeof v === "object" ? sumRemaining(v) : null)).filter((n): n is number => n != null);
    return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
  }
  return null;
}

/** Epoch seconds, epoch milliseconds or an ISO string become epoch milliseconds. */
export function normaliseTimestamp(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === "string" && v.trim()) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return normaliseTimestamp(Number(v));
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function parseAccount(raw: unknown): AccountInfo {
  const sub = deepFind(raw, ["subscription"]);
  let credits = sub && typeof sub === "object" ? sumRemaining((sub as Record<string, unknown>).credits ?? deepFind(sub, ["credits", "pots"])) : null;
  if (credits == null) {
    const v = deepFind(raw, ["remainingCredits", "creditsRemaining", "creditsLeft", "credits", "balance"]);
    credits = num(v) ?? sumRemaining(v);
  }
  let plan: unknown = deepFind(sub ?? raw, ["planName", "plan", "tier", "planType"]);
  if (plan && typeof plan === "object") plan = deepFind(plan, ["name", "title", "id"]);
  return {
    email: deepString(raw, ["email"]) ?? null,
    plan: typeof plan === "string" && plan ? plan : null,
    creditsLeft: credits,
    resetsAt: normaliseTimestamp(deepFind(sub ?? raw, ["resetsAt", "resetAt", "renewsAt"])),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// MCP session

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** What the engine needs from a connection. Tests supply a fake. */
export interface ToolCaller {
  tools(): Promise<ToolInfo[]>;
  /** Call a tool by (tolerant) name, returning the unwrapped result. */
  call(wanted: string | string[], args: Record<string, unknown>, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<any>;
  close(): Promise<void>;
}

export class HeygenSession implements ToolCaller {
  private toolList: ToolInfo[] | null = null;
  private constructor(private readonly client: Client) {}

  /** Connect with saved tokens only. Throws HeygenNotConnectedError when there is no login or it no longer works. */
  static async connect(store: AuthStore = new AuthStore()): Promise<HeygenSession> {
    if (!store.hasLogin()) throw new HeygenNotConnectedError();
    const provider = new FileOAuthProvider({ store }); // no onRedirect: never opens a browser
    const client = new Client({ name: "avatarcut", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(HEYGEN_MCP_URL), { authProvider: provider });
    try {
      await client.connect(transport);
    } catch (e) {
      await client.close().catch(() => undefined);
      if (e instanceof UnauthorizedError || e instanceof HeygenNotConnectedError || /unauthori[sz]ed|401|invalid_token/i.test(String((e as Error)?.message))) {
        throw new HeygenNotConnectedError("HeyGen login expired. Run `avatarcut heygen-login` to sign in again.");
      }
      throw e;
    }
    return new HeygenSession(client);
  }

  async tools(): Promise<ToolInfo[]> {
    if (!this.toolList) {
      const out: ToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await this.client.listTools(cursor ? { cursor } : undefined, { timeout: 30_000 });
        out.push(...page.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
        cursor = page.nextCursor;
      } while (cursor);
      this.toolList = out;
    }
    return this.toolList;
  }

  async call(wanted: string | string[], args: Record<string, unknown>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<any> {
    const tools = await this.tools();
    const tool = findTool(tools, wanted);
    if (!tool) throw new Error(`HeyGen has no tool named ${[wanted].flat().join(" / ")} (it offers: ${tools.map((t) => t.name).join(", ") || "none"})`);
    const res = await this.client.callTool(
      { name: tool.name, arguments: fitArgsToSchema(args, tool.inputSchema) },
      undefined,
      { timeout: opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, signal: opts.signal },
    );
    return unwrapToolResult(res as RawToolResult);
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }
}

/** Names and schemas of the tools HeyGen offers; needs a saved login. For a future `avatarcut heygen-tools`. */
export async function listHeygenTools(): Promise<ToolInfo[]> {
  const s = await HeygenSession.connect();
  try {
    return await s.tools();
  } finally {
    await s.close();
  }
}

async function readAccount(caller: ToolCaller, signal?: AbortSignal): Promise<AccountInfo> {
  return parseAccount(await caller.call("get_current_user", {}, { timeoutMs: 30_000, signal }));
}

/** Plan and credits of the connected account. Null when not connected (or unreachable); never opens a browser. */
export async function getHeygenAccount(): Promise<{ plan: string; creditsLeft: number } | null> {
  let session: HeygenSession | null = null;
  try {
    session = await HeygenSession.connect();
    const a = await readAccount(session);
    return { plan: a.plan ?? "unknown", creditsLeft: a.creditsLeft ?? 0 };
  } catch {
    return null;
  } finally {
    await session?.close();
  }
}

export interface LoginOptions {
  signal?: AbortSignal;
  log?: (line: string) => void;
  openBrowser?: (url: string) => Promise<unknown>;
  timeoutMs?: number;
}

/** Interactive sign-in: opens the browser, waits for the loopback callback, saves tokens, returns the account. */
export async function heygenLogin(opts: LoginOptions = {}): Promise<AccountInfo & { connected: true }> {
  const log = opts.log ?? ((l) => console.log(l));
  const store = new AuthStore();
  const loop = await startLoopback();
  try {
    const provider = new FileOAuthProvider({
      store,
      redirectUrl: loop.redirectUrl,
      onRedirect: async (url) => {
        loop.expectState(url.searchParams.get("state"));
        log(`Opening your browser to sign in to HeyGen. If nothing opens, visit:\n${url.toString()}`);
        await (opts.openBrowser ?? ((u: string) => open(u)))(url.toString()).catch(() => undefined);
      },
    });
    const first = await auth(provider, { serverUrl: HEYGEN_MCP_URL });
    if (first === "REDIRECT") {
      const code = await loop.waitForCode(opts.timeoutMs ?? LOGIN_TIMEOUT_MS, opts.signal);
      const second = await auth(provider, { serverUrl: HEYGEN_MCP_URL, authorizationCode: code });
      if (second !== "AUTHORIZED") throw new Error("HeyGen sign-in did not complete");
    }
  } finally {
    loop.close();
  }
  const session = await HeygenSession.connect(store);
  try {
    const account = await readAccount(session, opts.signal);
    log(`Connected to HeyGen${account.email ? ` as ${account.email}` : ""}${account.plan ? ` (${account.plan} plan)` : ""}.`);
    return { ...account, connected: true };
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Engine

export const GENERIC_MOTION = "Natural, relaxed body movement while talking: small head turns, light hand gestures, an occasional nod.";

export const heygenModelId = (model: string): "avatar_iii" | "avatar_iv" | "avatar_v" => {
  const m = model.toLowerCase();
  if (m === "heygen/avatar-iii") return "avatar_iii";
  if (m === "heygen/avatar-v") return "avatar_v";
  return "avatar_iv";
};

export const DONE_STATUSES = ["completed", "complete", "done", "success", "succeeded"];
export const FAILED_STATUSES = ["error", "failed", "fail", "cancelled", "canceled", "expired", "rejected"];

export type MotionMode = Settings["heygen"]["motionPrompt"];
export const motionWanted = (mode: MotionMode, gesture?: string | null): boolean =>
  mode === "always" ? true : mode === "never" ? false : !!gesture?.trim();

export function creditEstimate(seconds: number, perMinute: number): number {
  return Math.ceil((seconds / 60) * perMinute * 10 - 1e-9) / 10;
}

function headersFrom(h: unknown): Record<string, string> {
  if (Array.isArray(h)) {
    return Object.fromEntries(h.flatMap((x) => (x && typeof x === "object" && (x as any).name != null ? [[String((x as any).name), String((x as any).value ?? "")]] : [])));
  }
  if (h && typeof h === "object") return Object.fromEntries(Object.entries(h as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  return {};
}

const isTimeout = (e: unknown) => /timed out|timeout/i.test(String((e as Error)?.message)) || (e as { code?: number })?.code === -32001;
const isAbort = (e: unknown, signal?: AbortSignal) => !!signal?.aborted || (e as Error)?.name === "AbortError" || String((e as Error)?.message) === "cancelled";

export interface HeygenEngineOptions {
  settings: Settings;
  /** Provides the connection. Defaults to a saved-login MCP session. */
  connect?: () => Promise<ToolCaller>;
  pollMs?: number;
  renderTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

export class HeygenEngine implements AvatarEngine {
  readonly name = "heygen";
  private session: Promise<ToolCaller> | null = null;
  private account: AccountInfo | null = null;
  private readonly portraitAssets = new Map<string, Promise<string>>();
  private readonly active = new Set<{ contaminated: boolean }>();
  private readonly connectFn: () => Promise<ToolCaller>;
  private readonly pollMs: number;
  private readonly renderTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly store = new AuthStore();

  /** Settings with every default filled in (a section missing from the saved file arrives as a bare `{}`). */
  private readonly settings: Settings;

  constructor(private readonly opts: HeygenEngineOptions) {
    const parsed = SettingsSchema.safeParse(opts.settings);
    this.settings = parsed.success ? parsed.data : opts.settings;
    this.connectFn = opts.connect ?? (() => HeygenSession.connect(this.store));
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.renderTimeoutMs = opts.renderTimeoutMs ?? RENDER_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private get cfg() {
    return this.settings.heygen;
  }

  private conn(): Promise<ToolCaller> {
    if (!this.session) {
      this.session = this.connectFn();
      this.session.catch(() => (this.session = null));
    }
    return this.session;
  }

  private async refreshAccount(signal?: AbortSignal): Promise<AccountInfo | null> {
    try {
      this.account = await readAccount(await this.conn(), signal);
    } catch (e) {
      if (e instanceof HeygenNotConnectedError) throw e;
      if (isAbort(e, signal)) throw e;
      this.account = null;
    }
    return this.account;
  }

  private ratePerMinute(input: AvatarInput): { rate: number; motion: boolean } {
    const motion = motionWanted(this.cfg.motionPrompt, input.gesture);
    return { rate: this.cfg.creditsPerMinute + (motion ? this.cfg.motionCreditsPerMinute : 0), motion };
  }

  async canTake(input: AvatarInput): Promise<CanTake> {
    if (!this.cfg.enabled) return { ok: false, reason: "HeyGen is turned off in settings" };
    if (!input.model.toLowerCase().startsWith("heygen/")) return { ok: false, reason: "the chosen avatar model is not a HeyGen one" };
    if (input.seconds < this.cfg.minSceneSeconds) return { ok: false, reason: `scene is shorter than ${this.cfg.minSceneSeconds} s` };
    if (!this.store.hasLogin() && !this.opts.connect) return { ok: false, reason: "plan not connected" };
    let account = this.account;
    if (!account) {
      try {
        account = await this.refreshAccount(input.signal);
      } catch (e) {
        if (e instanceof HeygenNotConnectedError) return { ok: false, reason: "plan not connected" };
        throw e;
      }
    }
    if (account?.plan && matchPlan(account.plan)?.name === "free") return { ok: false, reason: "HeyGen free plan has no avatar credits" };
    if (account?.creditsLeft != null) {
      const need = creditEstimate(input.seconds, this.ratePerMinute(input).rate);
      if (account.creditsLeft < need) return { ok: false, reason: `HeyGen has ${account.creditsLeft} credits left, this take needs about ${need}` };
    }
    return { ok: true };
  }

  async quote(input: AvatarInput): Promise<AvatarQuote> {
    const { rate } = this.ratePerMinute(input);
    const credits = creditEstimate(input.seconds, rate);
    const perCredit = usdPerCredit(this.account?.plan);
    const usd = perCredit > 0 ? credits * perCredit : input.seconds * this.settings.prices.avatarUsdPerSec;
    return { usd: Math.round(usd * 10000) / 10000, credits, coveredBy: perCredit > 0 ? "heygen plan" : null, estimated: true };
  }

  private async upload(caller: ToolCaller, path: string, signal?: AbortSignal): Promise<string> {
    const body = readFileSync(path);
    const meta = await caller.call(
      "create_asset_upload",
      { filename: basename(path), contentType: mediaTypeFromExt(path), sizeBytes: statSync(path).size },
      { signal },
    );
    const assetId = deepString(meta, ["assetId", "id"]);
    const url = deepString(meta, ["uploadUrl"]);
    if (!assetId || !url) throw new Error("HeyGen did not return an upload address");
    const res = await this.fetchFn(url, { method: "PUT", headers: headersFrom(deepFind(meta, ["uploadHeaders"])), body, signal });
    if (!res.ok) throw new Error(`HeyGen upload of ${basename(path)} failed (${res.status})`);
    await caller.call("complete_asset_upload", { assetId }, { timeoutMs: 60_000, signal });
    return assetId;
  }

  private portraitAsset(caller: ToolCaller, path: string, signal?: AbortSignal): Promise<string> {
    let p = this.portraitAssets.get(path);
    if (!p) {
      p = this.upload(caller, path, signal);
      this.portraitAssets.set(path, p);
      p.catch(() => this.portraitAssets.delete(path));
    }
    return p;
  }

  async run(input: AvatarInput): Promise<AvatarResult> {
    const { signal } = input;
    const token = { contaminated: this.active.size > 0 };
    for (const a of this.active) a.contaminated = true;
    this.active.add(token);
    try {
      let caller: ToolCaller;
      try {
        caller = await this.conn();
      } catch (e) {
        if (e instanceof HeygenNotConnectedError) throw new AvatarRefused("plan not connected");
        throw e;
      }
      const before = this.account?.creditsLeft ?? (await this.refreshAccount(signal))?.creditsLeft ?? null;
      const quote = await this.quote(input);

      let videoId: string;
      try {
        const [imageAsset, audioAsset] = await Promise.all([this.portraitAsset(caller, input.imagePath, signal), this.upload(caller, input.audioPath, signal)]);
        const { motion } = this.ratePerMinute(input);
        const now = new Date();
        const args: Record<string, unknown> = {
          image: { type: "asset_id", asset_id: imageAsset },
          audioAssetId: audioAsset,
          expressiveness: "high",
          resolution: input.resolution === "1080p" ? "1080p" : "720p",
          aspectRatio: input.aspectRatio === "9:16" ? "9:16" : "16:9",
          fit: "cover",
          title: `avatarcut ${now.toISOString().slice(0, 16).replace("T", " ")}`,
        };
        if (motion) args.motionPrompt = input.gesture?.trim() || GENERIC_MOTION;
        const tools = await caller.tools();
        const tool = findTool(tools, ["create_video_from_image", "create_video"]);
        if (tool && !schemaHas(tool.inputSchema, "fit")) delete args.fit;
        if (tool && /create_video$/.test(tool.name) && !/from_image/.test(tool.name)) {
          args.type = "image";
          if (schemaHas(tool.inputSchema, "engine")) args.engine = heygenModelId(input.model);
        }
        const created = await caller.call(["create_video_from_image", "create_video"], args, { signal });
        const id = deepString(created, ["videoId", "id"]);
        if (!id) throw new Error("HeyGen did not return a video id");
        videoId = id;
      } catch (e) {
        if (isAbort(e, signal) || isTimeout(e)) throw e;
        if (e instanceof HeygenNotConnectedError) throw new AvatarRefused("plan not connected");
        throw new AvatarRefused(`HeyGen refused the job: ${(e as Error).message}`);
      }

      const url = await this.waitForVideo(caller, videoId, signal, input.onStatus);
      const dl = await this.fetchFn(url, { signal });
      if (!dl.ok) throw new Error(`HeyGen video download failed (${dl.status})`);
      const bytes = Buffer.from(await dl.arrayBuffer());

      // Actual credits: before/after readings, only trustworthy when no other take ran in the meantime.
      let credits = quote.credits ?? null;
      let estimated = true;
      if (!token.contaminated && before != null) {
        const after = (await this.refreshAccount(signal))?.creditsLeft ?? null;
        if (after != null && before - after >= 0) {
          credits = Math.round((before - after) * 10) / 10;
          estimated = false;
        }
      } else {
        await this.refreshAccount(signal).catch(() => undefined);
      }
      const perCredit = usdPerCredit(this.account?.plan);
      const usd = perCredit > 0 && credits != null ? credits * perCredit : quote.usd;
      return {
        bytes,
        jobId: videoId,
        usd: Math.round(usd * 10000) / 10000,
        estimated,
        model: input.model,
        engine: this.name,
        credits,
        coveredBy: perCredit > 0 ? "heygen plan" : null,
      };
    } finally {
      this.active.delete(token);
    }
  }

  private async waitForVideo(caller: ToolCaller, videoId: string, signal?: AbortSignal, onStatus?: (s: string) => void): Promise<string> {
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > this.renderTimeoutMs) throw new Error("HeyGen render timed out");
      await sleep(this.pollMs, signal);
      let v: any;
      try {
        v = await caller.call("get_video", { videoId }, { timeoutMs: 60_000, signal });
      } catch (e) {
        if (isAbort(e, signal)) throw e;
        continue; // a failed poll is not a failed render
      }
      const status = (deepString(v, ["status"]) ?? "").toLowerCase();
      onStatus?.(status);
      if (DONE_STATUSES.includes(status)) {
        const url = deepString(v, ["videoUrl", "url"]);
        if (!url) throw new AvatarRefused("HeyGen finished the render but returned no video address");
        return url;
      }
      if (FAILED_STATUSES.includes(status)) {
        const msg = deepString(v, ["failureMessage", "errorMessage", "failureReason", "message", "error", "detail"]);
        throw new AvatarRefused(`HeyGen render ${status}${msg ? `: ${msg}` : ""}`);
      }
    }
  }

  async close(): Promise<void> {
    const s = this.session;
    this.session = null;
    if (s) await (await s.catch(() => null))?.close();
  }
}

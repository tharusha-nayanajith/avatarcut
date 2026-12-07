// Picture generation through the logged-in Codex CLI (ChatGPT plan, no per-image charge).
// `codex exec` can call its built-in image tool non-interactively: the model makes the picture and copies it to a
// path we name inside a throwaway working directory. The first engine tried when settings.codex.images is on.
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { freemem, homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { extFromMediaType, imageProblem, mediaTypeFromExt } from "../core/media.js";
import { SafetyRejection } from "../core/openrouter.js";
import { Semaphore } from "../core/pool.js";
import { withTempDir } from "./tools.js";

/** The command and leading args that start the Codex CLI without a shell (the npm shim is a .cmd on Windows). */
export function resolveCodexCommand(env: NodeJS.ProcessEnv = process.env): { bin: string; args: string[] } {
  if (process.platform === "win32") {
    for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)) {
      if (!existsSync(join(dir, "codex.cmd"))) continue;
      const js = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      if (existsSync(js)) return { bin: process.execPath, args: [js] };
    }
  }
  return { bin: "codex", args: [] };
}

export function codexImagePrompt(prompt: string, outName: string, aspectRatio?: string, refCount = 0): string {
  return [
    "Use your built-in image generation tool to create exactly one picture from the brief below.",
    refCount ? `The ${refCount} attached image(s) are references: keep the people, product and look consistent with them.` : "",
    aspectRatio ? `Aspect ratio: ${aspectRatio}.` : "",
    `When the picture exists, copy that file to ./${outName} in the current directory. Do not write any other files and do not change anything else. Reply with just the word done.`,
    "",
    "Brief:",
    prompt,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/**
 * The user's own config.toml loads plugins, MCP servers and a notify hook into every session, which slows each
 * picture down. `--ignore-user-config` skips it (sign-in still comes from CODEX_HOME), so the model is passed here.
 */
export function codexExecArgs(opts: { referencePaths?: string[]; model?: string; effort?: string }): string[] {
  const args = ["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--json", "-s", "workspace-write"];
  if (opts.model) args.push("-m", opts.model);
  if (opts.effort) args.push("-c", `model_reasoning_effort="${opts.effort}"`);
  for (const r of opts.referencePaths ?? []) args.push("-i", r);
  args.push("-"); // prompt on stdin
  return args;
}

/**
 * Run the CLI. When the image tool refuses, Codex's model tends to reword and retry until the timeout, so the run is
 * stopped at the first refusal and reported with `refused`.
 */
/** Stop the CLI and everything it started. On Windows child.kill() ends only the node process, leaving its helpers running. */
export function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    tk.on("error", () => child.kill());
    return;
  }
  child.kill();
}

function runCodex(bin: string, args: string[], input: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal, onThread?: (id: string) => void): Promise<{ code: number; stdout: string; stderr: string; refused: boolean; limited: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let killed = false;
    const kill = () => {
      if (killed) return;
      killed = true;
      killTree(child);
    };
    const timer = setTimeout(() => {
      kill();
      reject(new Error(`codex image generation timed out after ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    const onAbort = () => {
      kill();
      reject(new Error("cancelled"));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    let refused = false;
    let limited: string | null = null;
    let thread = false;
    const watch = (buf: Buffer[]) => (d: Buffer) => {
      buf.push(d);
      const text = d.toString("utf8");
      if (!thread && onThread) {
        const id = text.match(/"thread_id":"([^"]+)"/)?.[1];
        if (id) {
          thread = true;
          onThread(id);
        }
      }
      if (!refused && isCodexRefusal(text)) {
        refused = true;
        kill();
      }
      // At the plan's limit the CLI keeps retrying until the timeout; stop at once and report the reset time.
      if (!limited) {
        limited = codexUsageLimit(text);
        if (limited) kill();
      }
    };
    child.stdout.on("data", watch(out));
    child.stderr.on("data", watch(err));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      resolve({ code: code ?? -1, stdout, stderr, refused: refused || isCodexRefusal(stderr + stdout), limited: limited ?? codexUsageLimit(stderr + stdout) });
    });
    child.stdin.end(input);
  });
}

/** The last two meaningful lines of CLI output, without the MCP worker's shutdown noise that hid the real error. */
export function lastLines(text: string): string {
  const lines = text.trim().split("\n").filter((l) => l.trim() && !/rmcp::transport::worker|worker quit/i.test(l));
  return lines.slice(-2).join(" ").slice(0, 300);
}

/** Newest picture the CLI stored for a thread, used when the model did not copy it where we asked. */
function newestGenerated(threadId: string | null, home: string): string | null {
  if (!threadId) return null;
  const dir = join(home, "generated_images", threadId);
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
    .map((f) => ({ p: join(dir, f), t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return files[0]?.p ?? null;
}

/** The image tool's safety refusal, as Codex logs it, or the model's own "refused" reply. */
const CODEX_REFUSAL_RE = /moderation_blocked|safety_violations|rejected by the safety system|"text":"refused\.?"/i;
export const isCodexRefusal = (output: string) => CODEX_REFUSAL_RE.test(output);

/** The ChatGPT plan's usage limit, as the CLI logs it. Returns a plain message (with the reset time) or null. */
export function codexUsageLimit(output: string): string | null {
  const m = output.match(/you(?:'|’|\\u0027)ve hit your usage limit[^"\n]*/i) ?? output.match(/usage_limit_reached[^"\n]*/i);
  if (!m) return null;
  const at = m[0].match(/try again (?:at|in) (.+?)\.?\s*$/i)?.[1]?.trim();
  return `Codex has hit its ChatGPT plan usage limit${at ? ` (it resets at ${at})` : ""}. Run the failed scenes again after that.`;
}

/** Thrown when the ChatGPT plan is at its limit: every other picture would fail the same way, so the batch stops. */
export class CodexLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexLimitError";
  }
}

/**
 * Codex image runs at once. Each is a full CLI session using a few hundred MB, so a third run only starts while
 * the machine has at least LOW_MEMORY_BYTES free; below that the limit is two. AVATARCUT_CODEX_IMAGE_CONCURRENCY
 * sets a fixed limit instead.
 */
export const CODEX_IMAGE_CONCURRENCY = Number(process.env.AVATARCUT_CODEX_IMAGE_CONCURRENCY) || 3;
export const LOW_MEMORY_BYTES = 3 * 1024 ** 3;
export function codexImageLimit(free = freemem(), fixed = Number(process.env.AVATARCUT_CODEX_IMAGE_CONCURRENCY) || 0): number {
  if (fixed > 0) return fixed;
  return free < LOW_MEMORY_BYTES ? Math.min(2, CODEX_IMAGE_CONCURRENCY) : CODEX_IMAGE_CONCURRENCY;
}
const slots = new Semaphore(() => codexImageLimit());

export interface CodexImage {
  bytes: Buffer;
  mediaType: string;
  ext: string;
}

export async function generateImageCodex(
  prompt: string,
  opts: {
    referencePaths?: string[]; aspectRatio?: string; signal?: AbortSignal; codexHome?: string | null; timeoutMs?: number;
    model?: string; effort?: string; onWait?: () => (() => void) | void;
  } = {},
): Promise<CodexImage> {
  const { bin, args } = resolveCodexCommand();
  const env = { ...process.env };
  if (opts.codexHome) env.CODEX_HOME = opts.codexHome;
  const home = env.CODEX_HOME || join(homedir(), ".codex");
  return slots.run(() => withTempDir(async (dir) => {
    const outName = "picture.png";
    const input = codexImagePrompt(prompt, outName, opts.aspectRatio, opts.referencePaths?.length ?? 0);
    let threadId: string | null = null;
    try {
      const r = await runCodex(bin, [...args, ...codexExecArgs(opts)], input, dir, env, opts.timeoutMs ?? 3.5 * 60_000, opts.signal, (id) => (threadId = id));
      threadId ??= r.stdout.match(/"thread_id":"([^"]+)"/)?.[1] ?? null; // the id can straddle two output chunks
      if (r.limited) throw new CodexLimitError(r.limited);
      let file: string | null = join(dir, outName);
      if (!existsSync(file)) file = newestGenerated(threadId, home);
      const bytes = file && existsSync(file) ? readFileSync(file) : null;
      // A refusal leaves no file or a 0-byte placeholder; only a real picture wins over it.
      if (r.refused && (!bytes || bytes.length < 2000)) throw new SafetyRejection("the Codex image tool refused this scene as unsafe");
      if (r.code !== 0) throw new Error(`codex exited with ${r.code}: ${lastLines(r.stderr || r.stdout)}`);
      if (!file || !bytes) throw new Error("codex did not produce a picture");
      if (bytes.length < 2000) throw new Error("codex produced an empty picture");
      const broken = imageProblem(bytes);
      if (broken) throw new Error(`codex produced a broken picture: ${broken}`);
      const mediaType = mediaTypeFromExt(file);
      return { bytes, mediaType, ext: extFromMediaType(mediaType) };
    } finally {
      // The CLI keeps its own copy of every picture; this run is ephemeral, so drop it, also after a timeout.
      if (threadId) rmSync(join(home, "generated_images", threadId), { recursive: true, force: true });
    }
  }), { signal: opts.signal, onWait: opts.onWait });
}


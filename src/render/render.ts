import { createServer, type Server } from "node:http";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, freemem, tmpdir, totalmem } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { APP_ROOT } from "../core/paths.js";
import { ffmpeg } from "../core/media.js";
import type { Timeline } from "./timeline.js";
import { webpackOverride } from "./webpack.js";

// Rendering (spec 4, B9): bundle the composition, serve project files over a tiny local http server
// (mode "url"), and drive renderMedia with the retry paths.
//
// Asset serving choice: a plain node `http` server rooted at the project directory, started for the render and
// closed after. `/_assets/<file>` maps to the repo `assets/` folder (room tone). It answers Range requests and
// sends CORS headers, which the headless browser needs for video seeking and for media loaded from another origin.
// This avoids copying large media into a Remotion public dir and works the same on Windows.

export type RenderQuality = "1080p" | "720p" | "360p";
export const JPEG_QUALITY = 92;
export const X264_PRESET = "fast";

/** H.264 constant rate factor per output quality. */
export function crfFor(q: RenderQuality): number {
  return q === "1080p" ? 20 : q === "720p" ? 22 : 28;
}

/** Render scale factor against the 1080-short-side composition. */
export function scaleFor(q: RenderQuality): number {
  return q === "1080p" ? 1 : q === "720p" ? 2 / 3 : 1 / 3;
}

const GB = 1024 ** 3;
/** Browser tabs: min(cores / 2, max(free memory, half of total) / 1.5 GB), at least 1. */
export function concurrencyFor(cores = cpus().length, freeBytes = freemem(), totalBytes = totalmem()): number {
  const byCpu = cores / 2;
  const byMem = Math.max(freeBytes, totalBytes / 2) / (1.5 * GB);
  return Math.max(1, Math.floor(Math.min(byCpu, byMem)));
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".m4v": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

export interface AssetServer {
  baseUrl: string;
  close(): Promise<void>;
}

/** Start the static file server. Never serves outside `root` or the assets folder. */
export function startAssetServer(root: string, assetsDir = join(APP_ROOT, "assets")): Promise<AssetServer> {
  const rootAbs = resolve(root);
  const assetsAbs = resolve(assetsDir);
  const server: Server = createServer((req, res) => {
    const headers: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers).end();
      return;
    }
    try {
      let rel = decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/^\/+/, "");
      let base = rootAbs;
      if (rel.startsWith("_assets/")) {
        base = assetsAbs;
        rel = rel.slice("_assets/".length);
      }
      const file = resolve(base, normalize(rel));
      if (file !== base && !file.startsWith(base + sep)) {
        res.writeHead(403, headers).end();
        return;
      }
      if (!existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404, headers).end();
        return;
      }
      const size = statSync(file).size;
      const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      if (range && (range[1] || range[2])) {
        let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        let end = range[1] && range[2] ? Number(range[2]) : size - 1;
        end = Math.min(end, size - 1);
        if (start > end || start >= size) {
          res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
          return;
        }
        start = Math.max(0, start);
        res.writeHead(206, { ...headers, "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
        if (req.method === "HEAD") res.end();
        else createReadStream(file, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { ...headers, "Content-Type": type, "Content-Length": String(size) });
      if (req.method === "HEAD") res.end();
      else createReadStream(file).pipe(res);
    } catch {
      res.writeHead(400, headers).end();
    }
  });
  return new Promise((resolveP, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolveP({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

export interface RenderOptions {
  timeline: Timeline;
  /** Project directory served as the asset root. */
  projectDir: string;
  outFile: string;
  quality: RenderQuality;
  onProgress?: (done: number, total: number) => void;
  onNote?: (text: string) => void;
  signal?: AbortSignal;
  /** Override the bundle entry (tests). */
  entryPoint?: string;
}

export interface RenderResult {
  outFile: string;
  frames: number;
  seconds: number;
  attempts: string[];
}

const isFrameError = (m: string) => /no frame found at position/i.test(m);
// Several tabs fetching the same asset at once can corrupt the cached download; one tab does not.
const isDownloadError = (m: string) => /error while downloading/i.test(m);
// A busy machine can take longer than Remotion's default 30 s to load a frame's pictures.
const isTimeoutError = (m: string) => /timeout \d+ms exceeded/i.test(m);
const FRAME_TIMEOUT_MS = 120_000;
/** Videos longer than this render in pieces of this length. */
const CHUNK_SECONDS = 60;
const isMemoryError = (m: string) => /ran out of memory|out of memory|disk space/i.test(m);
const isGpuError = (m: string) => /(gpu|webgl|angle|egl|gles|swiftshader|context lost)/i.test(m);

export async function renderVideo(opts: RenderOptions): Promise<RenderResult> {
  const started = Date.now();
  const note = opts.onNote ?? (() => {});
  const { bundle } = await import("@remotion/bundler");
  const { ensureBrowser, makeCancelSignal, renderMedia, selectComposition } = await import("@remotion/renderer");

  await ensureBrowser();

  const server = await startAssetServer(opts.projectDir);
  const bundleDir = mkdtempSync(join(tmpdir(), "avatarcut-bundle-"));
  const attempts: string[] = [];
  try {
    const timeline: Timeline = { ...opts.timeline, mode: "url", baseUrl: server.baseUrl };
    note("bundling the composition");
    const serveUrl = await bundle({
      entryPoint: opts.entryPoint ?? join(APP_ROOT, "src", "remotion", "index.ts"),
      outDir: bundleDir,
      webpackOverride,
    });

    const inputProps = { timeline };
    const { cancelSignal, cancel } = makeCancelSignal();
    const onAbort = () => cancel();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    mkdirSync(join(opts.outFile, ".."), { recursive: true });

    let concurrency = Number(process.env.AVATARCUT_RENDER_CONCURRENCY) || concurrencyFor();
    let gl: "angle" | null = "angle";
    let frames = 0;

    /** One renderMedia call with the retry paths (fewer tabs, no GL). */
    const renderPart = async (part: { outputLocation: string; frameRange?: [number, number]; muted?: boolean; audioOnly?: boolean; offset?: number }) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const chromiumOptions = gl ? { gl } : {};
        if (!part.audioOnly) note(`rendering${part.frameRange ? ` frames ${part.frameRange[0]}-${part.frameRange[1]}` : ""} (${concurrency} tab${concurrency === 1 ? "" : "s"}${gl ? ", gl " + gl : ", no gl"})`);
        try {
          const composition = await selectComposition({ serveUrl, id: "video", inputProps, chromiumOptions, timeoutInMilliseconds: FRAME_TIMEOUT_MS, logLevel: "error" });
          frames = composition.durationInFrames;
          await renderMedia({
            composition,
            serveUrl,
            codec: part.audioOnly ? "aac" : "h264",
            outputLocation: part.outputLocation,
            inputProps,
            chromiumOptions,
            ...(part.audioOnly ? {} : { crf: crfFor(opts.quality), jpegQuality: JPEG_QUALITY, x264Preset: X264_PRESET, encodingMaxRate: "20M", encodingBufferSize: "40M", scale: scaleFor(opts.quality) }),
            audioBitrate: "128k",
            frameRange: part.frameRange,
            muted: part.muted,
            concurrency,
            timeoutInMilliseconds: FRAME_TIMEOUT_MS,
            cancelSignal,
            logLevel: "error",
            onProgress: part.audioOnly ? undefined : (p) => opts.onProgress?.((part.offset ?? 0) + p.renderedFrames, frames),
          });
          attempts.push(`ok (${concurrency} tabs, gl ${gl ?? "off"})`);
          return;
        } catch (e) {
          if (opts.signal?.aborted) throw e;
          const msg = (e as Error).message ?? String(e);
          attempts.push(`failed (${concurrency} tabs, gl ${gl ?? "off"}): ${msg.split("\n")[0].slice(0, 160)}`);
          if ((isFrameError(msg) || isDownloadError(msg)) && concurrency > 1) {
            concurrency = 1;
            note(isFrameError(msg) ? "a frame was missing; retrying with a single browser tab" : "an asset download failed; retrying with a single browser tab");
            continue;
          }
          if (isTimeoutError(msg) && concurrency > 1) {
            concurrency = 1;
            note("a frame took too long to load; retrying with a single browser tab");
            continue;
          }
          if (isMemoryError(msg) && concurrency > 1) {
            concurrency = Math.max(1, Math.floor(concurrency / 2));
            note(`the browser ran out of memory; retrying with ${concurrency} tab${concurrency === 1 ? "" : "s"}`);
            continue;
          }
          if (gl && isGpuError(msg)) {
            gl = null;
            note("graphics backend failed; retrying without GL");
            continue;
          }
          throw e;
        }
      }
      throw new Error(`render failed after retries: ${attempts.join(" | ")}`);
    };

    try {
      const fps = opts.timeline.fps;
      const total = Math.ceil((opts.timeline.durationMs / 1000) * fps);
      const chunk = Math.round((Number(process.env.AVATARCUT_RENDER_CHUNK_SECONDS) || CHUNK_SECONDS) * fps);
      if (total <= chunk) {
        await renderPart({ outputLocation: opts.outFile });
        return { outFile: opts.outFile, frames, seconds: (Date.now() - started) / 1000, attempts };
      }

      // Long videos: render silent pieces, each with a fresh browser so memory does not build up, then the
      // sound once, and join them. Finished pieces are kept, so a re-run picks up where a failed one stopped.
      const partsDir = `${opts.outFile}.parts`;
      mkdirSync(partsDir, { recursive: true });
      const pieces: string[] = [];
      for (let from = 0, i = 0; from < total; from += chunk, i++) {
        const piece = join(partsDir, `part-${String(i).padStart(3, "0")}.mp4`);
        pieces.push(piece);
        if (existsSync(`${piece}.done`)) {
          opts.onProgress?.(Math.min(total, from + chunk), total);
          continue;
        }
        await renderPart({ outputLocation: piece, frameRange: [from, Math.min(total, from + chunk) - 1], muted: true, offset: from });
        writeFileSync(`${piece}.done`, "");
      }
      note("mixing the sound");
      const audio = join(partsDir, "audio.aac");
      await renderPart({ outputLocation: audio, audioOnly: true });
      note("joining the pieces");
      const list = join(partsDir, "list.txt");
      // ffmpeg concat list: forward slashes, single quotes escaped as '\''
      writeFileSync(list, pieces.map((p) => `file '${p.split("\\").join("/").replace(/'/g, "'\\''")}'`).join("\n"));
      await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-i", audio, "-map", "0:v", "-map", "1:a", "-c", "copy", "-movflags", "+faststart", opts.outFile], opts.signal);
      rmSync(partsDir, { recursive: true, force: true });
      return { outFile: opts.outFile, frames: total, seconds: (Date.now() - started) / 1000, attempts };
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    await server.close();
    try {
      rmSync(bundleDir, { recursive: true, force: true });
    } catch {
      /* temp folder, ignore */
    }
  }
}

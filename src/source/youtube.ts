// YouTube: yt-dlp search and section download, moment watching, the yt_clip attempt (spec 7).
import { existsSync, readdirSync, statSync, unlinkSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FFMPEG, YTDLP, ffmpeg, probeDurationMs, probeSize, run } from "../core/media.js";
import { Semaphore, withTimeout } from "../core/pool.js";
import { LAYOUT } from "../core/paths.js";
import { readJson } from "../core/store.js";
import type { Assigned, Beat, Catalog } from "../core/types.js";
import type { Llm } from "../llm/types.js";
import { beatFile, commit, copyInto, defaultQuery, isVideoFile, secondsOf, type Attempt, type SourceContext } from "./context.js";
import { extractFrames, isMostlyStill, withTempDir } from "./tools.js";
import { clip, isAbort } from "./tools.js";
import { errText, fileImage, findWatermark, jpeg, tallFocus, verdictAccepts, verifyVisual } from "./vision.js";

export const MAX_WATCH_SECONDS = 720;
export const MIN_WATCH_SECONDS = 15;

export interface YtVideo {
  id: string;
  title: string;
  channel: string;
  duration: number;
  views?: number;
}

/* ---------- yt-dlp arguments ---------- */

export interface YtOpts {
  cookiesPath?: string | null;
  jsRuntime?: string | null;
}

/** Flags every yt-dlp call gets: quiet, no warnings, UTF-8, optional cookies, optional JS runtime, player clients. */
export function ytCommonArgs(o: YtOpts = {}): string[] {
  const a = ["--quiet", "--no-warnings", "--encoding", "utf-8"];
  if (o.cookiesPath) a.push("--cookies", o.cookiesPath);
  if (o.jsRuntime) a.push("--js-runtimes", o.jsRuntime);
  a.push("--extractor-args", "youtube:player_client=default,web_safari");
  return a;
}

export function searchArgs(query: string, n: number, o: YtOpts = {}): string[] {
  return [...ytCommonArgs(o), "--dump-json", "--flat-playlist", `ytsearch${n}:${query}`];
}

/** Mp4 only, at most 1080p. Portrait projects also cap the width (they crop a tall strip from the frame). */
export function formatSelector(portrait: boolean): string {
  const lim = portrait ? "[height<=1080][width<=1920]" : "[height<=1080]";
  return `bv*${lim}[ext=mp4]+ba[ext=m4a]/b${lim}[ext=mp4]/b${lim}`;
}

export const sectionSpec = (startS: number, endS: number) => `*${startS.toFixed(1)}-${endS.toFixed(1)}`;

export function sectionArgs(a: { videoId: string; startS: number; endS: number; outTemplate: string; portrait: boolean } & YtOpts): string[] {
  const args = [
    ...ytCommonArgs(a),
    "--no-playlist",
    "--download-sections", sectionSpec(a.startS, a.endS),
    "--force-keyframes-at-cuts",
    "-f", formatSelector(a.portrait),
    "--merge-output-format", "mp4",
    "-o", a.outTemplate,
  ];
  if (process.env.FFMPEG_PATH) args.push("--ffmpeg-location", process.env.FFMPEG_PATH);
  args.push(`https://www.youtube.com/watch?v=${a.videoId}`);
  return args;
}

export function fullArgs(a: { videoId: string; outTemplate: string; portrait: boolean } & YtOpts): string[] {
  const args = [...ytCommonArgs(a), "--no-playlist", "-f", formatSelector(a.portrait), "--merge-output-format", "mp4", "-o", a.outTemplate];
  if (process.env.FFMPEG_PATH) args.push("--ffmpeg-location", process.env.FFMPEG_PATH);
  args.push(`https://www.youtube.com/watch?v=${a.videoId}`);
  return args;
}

/* ---------- errors and the cookie fallback ---------- */

export class YoutubeAccessError extends Error {
  constructor(message: string, readonly usedCookies: boolean) {
    super(message);
    this.name = "YoutubeAccessError";
  }
}

const ACCESS_RE = /HTTP Error 403|HTTP Error 429|sign in to confirm|not a bot|confirm your age|cookies are no longer valid|login required|page needs to be reloaded/i;
export const isAccessError = (e: unknown) => e instanceof YoutubeAccessError || ACCESS_RE.test(e instanceof Error ? e.message : String(e));

/** Try with the cookies file first, then without. Access failures become a YoutubeAccessError. */
export async function withCookies<T>(cookiesPath: string | null | undefined, signal: AbortSignal | undefined, fn: (cookies: string | null) => Promise<T>): Promise<T> {
  const bail = (e: unknown) => {
    if (signal?.aborted) throw e;
  };
  if (!cookiesPath) {
    try {
      return await fn(null);
    } catch (e) {
      bail(e);
      if (isAccessError(e)) throw new YoutubeAccessError(errText(e), false);
      throw e;
    }
  }
  try {
    return await fn(cookiesPath);
  } catch (e1) {
    bail(e1);
    try {
      return await fn(null);
    } catch (e2) {
      bail(e2);
      if (isAccessError(e1) || isAccessError(e2)) throw new YoutubeAccessError(errText(e2), true);
      throw e2;
    }
  }
}

async function ytRun(args: string[], timeoutMs: number, signal?: AbortSignal) {
  const t = withTimeout(signal, timeoutMs);
  try {
    const r = await run(YTDLP, args, { signal: t.signal });
    if (r.code !== 0) throw new Error((r.stderr.trim().split("\n").filter(Boolean).slice(-2).join(" ") || `yt-dlp exited with ${r.code}`).slice(0, 300));
    return r;
  } catch (e) {
    if (t.timedOut()) throw new Error(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)} s`);
    throw e;
  } finally {
    t.clear();
  }
}

/* ---------- search ---------- */

/** One JSON object per line, as printed by `--dump-json --flat-playlist`. Entries without an id are dropped. */
export function parseSearchOutput(stdout: string): YtVideo[] {
  const out: YtVideo[] = [];
  for (const line of stdout.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    let j: any;
    try {
      j = JSON.parse(s);
    } catch {
      continue;
    }
    if (typeof j?.id !== "string" || !/^[\w-]{11}$/.test(j.id)) continue;
    out.push({
      id: j.id,
      title: String(j.title ?? ""),
      channel: String(j.channel ?? j.uploader ?? ""),
      duration: typeof j.duration === "number" ? j.duration : 0,
      views: typeof j.view_count === "number" ? j.view_count : undefined,
    });
  }
  return out;
}

export async function searchYouTube(query: string, n: number, o: { cookiesPath?: string | null; signal?: AbortSignal } = {}): Promise<YtVideo[]> {
  return withCookies(o.cookiesPath, o.signal, async (cookies) => {
    const r = await ytRun(searchArgs(query, n, { cookiesPath: cookies }), 60_000, o.signal);
    return parseSearchOutput(r.stdout);
  });
}

/** Videos with a known length inside the watch window, de-duplicated by id. */
export function watchable(list: YtVideo[], minS = MIN_WATCH_SECONDS): YtVideo[] {
  const seen = new Set<string>();
  return list.filter((v) => {
    if (seen.has(v.id) || !(v.duration >= minS && v.duration <= MAX_WATCH_SECONDS)) return false;
    seen.add(v.id);
    return true;
  });
}

/* ---------- section download ---------- */

function findOutput(dir: string, stem: string): string | null {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(stem + ".") && /\.(mp4|mkv|webm|mov)$/i.test(f))
    .map((f) => join(dir, f));
  files.sort((a, b) => statSync(b).size - statSync(a).size);
  return files[0] ?? null;
}

/** Cut `[startS, endS]` out of a local video to an mp4. */
export async function cutClip(src: string, dst: string, startS: number, endS: number, signal?: AbortSignal): Promise<void> {
  await ffmpeg(
    ["-ss", startS.toFixed(2), "-i", src, "-t", Math.max(0.5, endS - startS).toFixed(2), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", dst],
    signal,
  );
}

/** The yt_download queue: at most two downloads at a time across all beats. */
export const YT_DOWNLOAD_CONCURRENCY = 2;
const ytSlots = new Semaphore(YT_DOWNLOAD_CONCURRENCY);

/** Download a section of a YouTube video to `target`, two at a time. Attempt 1 fetches the section; attempt 2 (the one retry) fetches all and cuts. */
export function downloadSection(
  videoId: string,
  startS: number,
  endS: number,
  target: string,
  o: { portrait: boolean; cookiesPath?: string | null; signal?: AbortSignal },
): Promise<void> {
  return ytSlots.run(() => downloadSectionNow(videoId, startS, endS, target, o));
}

async function downloadSectionNow(
  videoId: string,
  startS: number,
  endS: number,
  target: string,
  o: { portrait: boolean; cookiesPath?: string | null; signal?: AbortSignal },
): Promise<void> {
  await withCookies(o.cookiesPath, o.signal, (cookies) =>
    withTempDir(async (dir) => {
      try {
        await ytRun(sectionArgs({ videoId, startS, endS, outTemplate: join(dir, "part.%(ext)s"), portrait: o.portrait, cookiesPath: cookies }), 5 * 60_000, o.signal);
        const f = findOutput(dir, "part");
        if (!f) throw new Error("yt-dlp produced no file");
        if (f.toLowerCase().endsWith(".mp4")) copyFileSync(f, target);
        else await ffmpeg(["-i", f, "-c", "copy", "-movflags", "+faststart", target], o.signal);
        return;
      } catch (e) {
        if (o.signal?.aborted || isAccessError(e)) throw e;
      }
      await ytRun(fullArgs({ videoId, outTemplate: join(dir, "full.%(ext)s"), portrait: o.portrait, cookiesPath: cookies }), 10 * 60_000, o.signal);
      const full = findOutput(dir, "full");
      if (!full) throw new Error("yt-dlp produced no file");
      await cutClip(full, target, startS, endS, o.signal);
    }),
  );
}

/* ---------- moments ---------- */

export const MomentSchema = z.object({
  startS: z.number(),
  endS: z.number(),
  onScreen: z.string(),
  confidence: z.number(),
  clean: z.boolean().default(true),
  moving: z.boolean().default(true),
});
export type Moment = z.infer<typeof MomentSchema>;
const MomentsSchema = z.object({ moments: z.array(MomentSchema) });

/** Confidences above 1 mean percentages: divide them all by 100 and cap at 1. */
export function normalizeConfidence(list: Moment[]): Moment[] {
  if (!list.some((m) => m.confidence > 1)) return list;
  return list.map((m) => ({ ...m, confidence: Math.min(1, m.confidence / 100) }));
}

/** Ask the transcript model to watch a video and list moments. Throws when the model never received the video. */
export async function watchVideo(
  llm: Llm,
  signal: AbortSignal | undefined,
  videoId: string,
  task: string,
  take = 3,
): Promise<Moment[]> {
  const { object, usage } = await llm.object({
    role: "transcriptCheap",
    schema: MomentsSchema,
    system: "You watch a video and report timestamps of what is on screen. Answer only with the requested fields.",
    prompt: task,
    extraParts: [{ type: "video_url", video_url: { url: `https://www.youtube.com/watch?v=${videoId}` } }],
    signal,
    temperature: 0.2,
    timeoutMs: 240_000,
    name: "moments",
  });
  if (usage.tokensIn < 2000) throw new Error("the model did not receive the video");
  return normalizeConfidence(object.moments.slice(0, take));
}

export function momentTask(intent: string, seconds: number): string {
  const n = Math.max(4, Math.min(12, Math.round(seconds)));
  return [
    "Watch the whole video. Find up to 2 moments (best first) where the footage itself shows the scene described below.",
    `Scene: ${intent}`,
    `Each moment should be about ${n} seconds long. startS and endS are seconds from the start of the video, at the point where the thing is really on screen.`,
    "The moment must agree with every specific detail of the scene (colour, count, brand, material, place). Footage of the right kind of thing with a wrong detail is wrong.",
    "No presenters talking to the camera, no title cards, no logos or overlays, no still photographs, slides or frozen frames.",
    "clean is false for logos, watermarks, captions, lower thirds, subscribe graphics or any other overlay. moving is false for photos, cards, slides and frozen frames.",
    "confidence is how clearly the moment shows the scene, from 0 to 1. If the video never shows it, return startS = -1 for one moment.",
  ].join("\n");
}

export function catalogTask(subjects: string[]): string {
  return [
    "Watch the whole video. List up to 20 distinct moments, each 4 to 12 seconds long, that show any of these subjects:",
    ...subjects.map((s) => `- ${s}`),
    "startS and endS are seconds from the start of the video. onScreen must describe concretely what is visible.",
    "Skip talking heads, intros, title cards, sponsor segments, and the first 10 seconds. A person performing the activity is fine; a presenter addressing the camera is not.",
    "Only genuinely moving footage counts: still images, slides, charts and frozen frames get moving = false.",
    "The footage must be clean: no logos, watermarks, captions, lower thirds, subscribe graphics, picture-in-picture or other branding. Even a faint corner mark makes clean = false.",
    "confidence is how clearly the moment shows the subject, from 0 to 1.",
  ].join("\n");
}

/**
 * Keep sane, clean, moving, non-overlapping moments. Sane = starts at 0 or later, lasts 3 s or more, starts after the
 * 8 s intro. When at least 3 came back and more than half are not sane the timestamps cannot be trusted: nothing is kept.
 */
export function usable(list: Moment[], note?: (t: string) => void): Moment[] {
  const sane = (m: Moment) => m.startS >= 0 && m.endS - m.startS >= 3 && m.startS >= 8;
  const good = list.filter(sane);
  const dropped = list.length - good.length;
  if (list.length >= 3 && dropped > list.length / 2) {
    note?.("the timestamps for this video look unusable; skipping it");
    return [];
  }
  if (dropped) note?.(`dropped ${dropped} moment(s) that were too short or in the intro`);
  const clean = good.filter((m) => m.clean && m.moving).sort((a, b) => a.startS - b.startS);
  const kept: Moment[] = [];
  for (const m of clean) if (!kept.length || m.startS >= kept[kept.length - 1].endS) kept.push(m);
  if (clean.length < good.length) note?.(`dropped ${good.length - clean.length} moment(s) that were still or branded`);
  if (kept.length < clean.length) note?.(`dropped ${clean.length - kept.length} overlapping moment(s)`);
  return kept;
}

/** Download window: start, then 4 to 12 s (at least the beat length), clipped to the video length when known. */
export function downloadWindow(m: { startS: number; endS: number }, beatSecs: number, videoDuration?: number): { startS: number; endS: number } {
  const startS = Math.max(0, m.startS);
  const length = Math.max(4, Math.min(12, Math.max(beatSecs, m.endS - startS)));
  let endS = startS + length;
  if (videoDuration && videoDuration > 0) endS = Math.min(videoDuration, endS);
  return { startS, endS };
}

/* ---------- taking a moment ---------- */

export interface PickedMoment {
  videoId: string;
  title: string;
  channel?: string;
  startS: number;
  endS: number;
  onScreen?: string;
  path?: string;
  duration?: number;
}
export type TakeResult = "ok" | "download-failed" | "rejected";

export interface YtDeps {
  search?: typeof searchYouTube;
  watch?: typeof watchVideo;
  download?: typeof downloadSection;
  trim?: (path: string) => Promise<number>;
}

const drop = (p: string) => {
  try {
    unlinkSync(p);
  } catch {
    /* ignore */
  }
};

/** A user's own file ("own:" or "product:" moments): cut or copy, no checks. */
async function takeOwn(ctx: SourceContext, beat: Beat, m: PickedMoment): Promise<TakeResult> {
  const src = m.path ? ctx.store.path(m.path) : "";
  if (!src || !existsSync(src)) {
    ctx.note(`the file for "${m.title}" is missing`);
    return "download-failed";
  }
  if (!isVideoFile(src)) {
    const ext = (src.split(".").pop() ?? "jpg").toLowerCase();
    const file = copyInto(ctx, beat.id, src, ext);
    const size = await probeSize(file);
    const f = await tallFocus(ctx, [fileImage(file)], beat.intent, size ? size.width / size.height : 1.78);
    if (!f.fits) {
      // The user's own picture is trusted; keep it centred rather than rejecting.
      f.focusX = null;
    }
    commit(ctx, beat, file, "own", { videoId: m.videoId, title: m.title, own: true, startS: 0, endS: 0, focusX: f.focusX });
    return "ok";
  }
  const total = (await probeDurationMs(src)) / 1000;
  const startS = Math.max(0, m.startS);
  const length = Math.max(3, Math.min(12, Math.max(secondsOf(beat), m.endS - m.startS)));
  const endS = Math.min(total || startS + 12, startS + length);
  const file = beatFile(ctx, beat.id, "mp4");
  await cutClip(src, file, startS, endS, ctx.signal);
  const clipMs = await probeDurationMs(file);
  const size = await probeSize(file);
  const frames = await extractFrames(file, clipMs, 3, 1280, ctx.signal);
  const f = await tallFocus(ctx, frames.map(jpeg), beat.intent, size ? size.width / size.height : 1.78);
  commit(ctx, beat, file, "own", { videoId: m.videoId, title: m.title, own: true, startS, endS, clipMs, focusX: f.fits ? f.focusX : null });
  return "ok";
}

/** Download one moment from YouTube and run every check. */
export async function takeMoment(ctx: SourceContext, beat: Beat, m: PickedMoment, deps: YtDeps = {}): Promise<TakeResult> {
  if (m.videoId.startsWith("own:") || m.videoId.startsWith("product:")) return takeOwn(ctx, beat, m);
  const download = deps.download ?? downloadSection;
  const trimFn =
    deps.trim ??
    (async (p: string) => {
      const { trimFlashFrames } = await import("../core/media.js");
      return trimFlashFrames(p, { head: true, tail: true });
    });
  const { startS, endS } = downloadWindow(m, secondsOf(beat), m.duration);
  const file = beatFile(ctx, beat.id, "mp4");
  try {
    await download(m.videoId, startS, endS, file, { portrait: ctx.portrait, cookiesPath: ctx.cookiesPath, signal: ctx.signal });
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`download failed for "${clip(m.title, 50)}" (${errText(e)})`);
    if (isAccessError(e)) {
      const used = e instanceof YoutubeAccessError ? e.usedCookies : !!ctx.cookiesPath;
      ctx.notice(
        used
          ? "YouTube is blocking clip downloads even with your cookies file. Export fresh cookies and set youtubeCookiesPath again."
          : "YouTube is blocking clip downloads. Export your YouTube cookies to a file and set youtubeCookiesPath in the settings.",
      );
    }
    drop(file);
    return "download-failed";
  }
  try {
    const cut = await trimFn(file);
    if (cut > 0.05) ctx.note(`trimmed ${cut.toFixed(2)} s of flash frames`);
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`could not trim flash frames (${errText(e)})`);
  }
  const clipMs = await probeDurationMs(file).catch(() => 0);
  const size = await probeSize(file).catch(() => null);
  if (clipMs < 500 || !size) {
    drop(file);
    return "download-failed";
  }
  let frames: Buffer[];
  try {
    frames = await extractFrames(file, clipMs, 3, 1280, ctx.signal);
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    drop(file);
    return "download-failed";
  }
  if (await isMostlyStill(file, clipMs)) {
    ctx.note("the clip is mostly a still image; skipping it");
    drop(file);
    return "rejected";
  }
  const images = frames.map(jpeg);
  const verdict = await verifyVisual(ctx, images, beat.intent, beat.text);
  if (!verdictAccepts(verdict)) {
    ctx.note(`clip rejected (${clip(verdict.reason, 80)})`);
    drop(file);
    return "rejected";
  }
  const wm = await findWatermark(ctx, images);
  if (wm.watermark) {
    ctx.note(`clip rejected, watermark (${clip(wm.what, 60)})`);
    drop(file);
    return "rejected";
  }
  const focus = await tallFocus(ctx, images, beat.intent, size.width / size.height);
  if (!focus.fits) {
    drop(file);
    return "rejected";
  }
  commit(ctx, beat, file, "youtube", {
    videoId: m.videoId,
    title: m.title,
    channel: m.channel ?? "",
    startS,
    endS,
    onScreen: m.onScreen ?? "",
    verdict: { relevance: verdict.relevance, quality: verdict.quality, reason: verdict.reason },
    clipMs,
    focusX: focus.focusX,
  });
  return "ok";
}

/* ---------- the yt_clip attempt ---------- */

const roundS = (s: number) => Math.round(s);

/** Moments in the catalogue that no other beat uses. */
export function spareMoments(catalog: Catalog | null, beats: Beat[], selfId: string): (PickedMoment & { duration: number })[] {
  const used = new Set<string>();
  for (const b of beats) {
    if (b.id === selfId) continue;
    const a = b.sourceRef.assigned;
    if (a) used.add(`${a.videoId}@${roundS(a.startS)}`);
    const v = b.sourceRef.videoId;
    const s = b.sourceRef.startS;
    if (typeof v === "string" && typeof s === "number") used.add(`${v}@${roundS(s)}`);
  }
  const out: (PickedMoment & { duration: number })[] = [];
  for (const v of catalog?.videos ?? [])
    for (const m of v.moments)
      if (!used.has(`${v.id}@${roundS(m.startS)}`))
        out.push({ videoId: v.id, title: v.title, channel: v.channel, startS: m.startS, endS: m.endS, onScreen: m.onScreen, duration: v.duration });
  return out;
}

const PickSchema = z.object({ index: z.number().int(), reason: z.string().default("") });
const RankSchema = z.object({ indexes: z.array(z.number().int()), reason: z.string().default("") });

async function pickSpare(ctx: SourceContext, beat: Beat, spare: PickedMoment[]): Promise<number> {
  const list = spare.slice(0, 40).map((m, i) => `${i}: ${m.onScreen ?? m.title} (${m.title})`).join("\n");
  const { object } = await ctx.llm.object({
    role: "textCheap",
    schema: PickSchema,
    system: "You choose one piece of footage for one scene of a video.",
    prompt:
      `Scene: ${beat.intent}\nSpoken: "${clip(beat.text, 300)}"\n\nAvailable moments:\n${list}\n\n` +
      "Reply with index = the moment that best shows the scene, or -1 if none does. A moment must not contradict a specific detail of the scene or words (colour, count, brand, place).",
    temperature: 0.2,
    signal: ctx.signal,
    name: "spare-pick",
  });
  return object.index >= 0 && object.index < Math.min(40, spare.length) ? object.index : -1;
}

async function rankVideos(ctx: SourceContext, beat: Beat, videos: YtVideo[], query: string): Promise<YtVideo[]> {
  try {
    const list = videos.map((v, i) => `${i}: "${v.title}" by ${v.channel}, ${Math.round(v.duration)} s`).join("\n");
    const { object } = await ctx.llm.object({
      role: "textCheap",
      schema: RankSchema,
      system: "You rank YouTube search results as sources of cutaway footage.",
      prompt:
        `Scene: ${beat.intent}\nSearch: ${query}\n\nResults:\n${list}\n\n` +
        "Judge by title, channel and length only. Prefer demonstrations and b-roll over talking heads, news desks and reaction videos. Reply with at most 2 indexes, best first.",
      temperature: 0,
      signal: ctx.signal,
      name: "rank",
    });
    const picked = [...new Set(object.indexes)].filter((i) => i >= 0 && i < videos.length).slice(0, 2);
    if (picked.length) return picked.map((i) => videos[i]);
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`could not rank the videos (${errText(e)}); taking the first two`);
  }
  return videos.slice(0, 2);
}

export async function tryYouTube(ctx: SourceContext, beat: Beat, deps: YtDeps = {}): Promise<Attempt> {
  const search = deps.search ?? searchYouTube;
  const watch = deps.watch ?? watchVideo;

  // 1. Assigned moment: no further search when it fails.
  const assigned: Assigned | undefined = beat.sourceRef.assigned;
  if (assigned) {
    const r = await takeMoment(ctx, beat, assigned, deps);
    return r === "ok" ? { ok: true } : { ok: false, reason: "the assigned moment could not be used" };
  }

  // 2. A spare moment from the research catalogue.
  const catalog = readJson<Catalog | null>(ctx.store.path(LAYOUT.catalog), null);
  const spare = spareMoments(catalog, ctx.store.beats(), beat.id);
  if (spare.length) {
    try {
      const i = await pickSpare(ctx, beat, spare);
      if (i >= 0 && (await takeMoment(ctx, beat, spare[i], deps)) === "ok") return { ok: true };
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      ctx.note(`could not use the catalogue (${errText(e)})`);
    }
  }

  // 3. Fresh search.
  const query = defaultQuery(beat);
  if (!query) return { ok: false, reason: "no search words" };
  ctx.note(`searching YouTube for "${query}"`);
  let found: YtVideo[];
  try {
    found = await search(query, 8, { cookiesPath: ctx.cookiesPath, signal: ctx.signal });
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    if (isAccessError(e)) ctx.notice("YouTube is blocking searches. Export your YouTube cookies to a file and set youtubeCookiesPath in the settings.");
    return { ok: false, reason: `YouTube search failed (${errText(e)})` };
  }
  const videos = watchable(found);
  if (!videos.length) return { ok: false, reason: "no videos of a suitable length" };
  for (const v of await rankVideos(ctx, beat, videos, query)) {
    let moments: Moment[];
    try {
      moments = usable(await watch(ctx.llm, ctx.signal, v.id, momentTask(beat.intent, secondsOf(beat))), (t) => ctx.note(t));
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      ctx.note(`could not watch "${clip(v.title, 40)}" (${errText(e)})`);
      continue;
    }
    moments = moments.filter((m) => m.confidence >= 0.5);
    if (!moments.length) {
      ctx.note(`nothing confident in "${clip(v.title, 40)}"`);
      continue;
    }
    for (const m of moments.slice(0, 4)) {
      const r = await takeMoment(ctx, beat, { videoId: v.id, title: v.title, channel: v.channel, startS: m.startS, endS: m.endS, onScreen: m.onScreen, duration: v.duration }, deps);
      if (r === "ok") return { ok: true };
      if (r === "download-failed") break;
    }
  }
  return { ok: false, reason: "no usable clip was found" };
}

export { FFMPEG };

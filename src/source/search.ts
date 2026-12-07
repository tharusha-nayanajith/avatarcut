// Image search: Serper (with a key), DuckDuckGo images and Wikimedia Commons (free), then pick and verify.
import { sleep } from "../core/pool.js";
import type { Beat } from "../core/types.js";
import type { LlmImage } from "../llm/types.js";
import { commit, defaultQuery, saveBytes, type Attempt, type SourceContext } from "./context.js";
import { normalizeImage } from "./tools.js";
import { errText, findWatermark, jpeg, pickBest, tallFocus } from "./vision.js";

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 avatarcut";
export const MIN_CANDIDATES = 12;
export const MIN_WIDTH = 1000;

export interface Candidate {
  url: string;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
  title: string;
  source: "serper" | "ddg" | "wikimedia";
  pageUrl?: string;
}

const BLOCKED_HOSTS = [
  "alamy.com", "alamyimages.fr", "shutterstock.com", "gettyimages.com", "gettyimages.co.uk", "istockphoto.com", "dreamstime.com",
  "123rf.com", "depositphotos.com", "stock.adobe.com", "adobestock.com", "ftcdn.net", "fotolia.com", "bigstockphoto.com",
  "canstockphoto.com", "pond5.com", "storyblocks.com", "agefotostock.com", "superstock.com", "masterfile.com", "vectorstock.com",
  "fotosearch.com", "stockfresh.com", "colourbox.com", "crushpixel.com", "stockphoto.com", "bridgemanimages.com", "alamy.de",
];

export function hostOf(u: string | undefined): string {
  try {
    return u ? new URL(u).hostname.toLowerCase() : "";
  } catch {
    return "";
  }
}

export function isStockHost(u: string | undefined): boolean {
  const h = hostOf(u);
  return !!h && BLOCKED_HOSTS.some((b) => h === b || h.endsWith("." + b));
}

/** Drop small pictures (unknown width passes) and stock-library hosts. Returns what was kept and the stock count. */
export function filterCandidates(list: Candidate[], minWidth = MIN_WIDTH): { kept: Candidate[]; stockDropped: number } {
  let stockDropped = 0;
  const kept: Candidate[] = [];
  for (const c of list) {
    if (isStockHost(c.url) || isStockHost(c.thumbnailUrl) || isStockHost(c.pageUrl)) {
      stockDropped++;
      continue;
    }
    if (c.width != null && c.width > 0 && c.width < minWidth) continue;
    kept.push(c);
  }
  return { kept, stockDropped };
}

const httpsOnly = (u: unknown): u is string => typeof u === "string" && u.startsWith("https://");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function parseSerper(json: any): Candidate[] {
  const out: Candidate[] = [];
  for (const r of json?.images ?? []) {
    if (!httpsOnly(r?.imageUrl)) continue;
    out.push({ url: r.imageUrl, thumbnailUrl: httpsOnly(r.thumbnailUrl) ? r.thumbnailUrl : undefined, width: num(r.imageWidth), height: num(r.imageHeight), title: String(r.title ?? ""), source: "serper", pageUrl: typeof r.link === "string" ? r.link : undefined });
  }
  return out;
}

export function parseDuckDuckGo(json: any): Candidate[] {
  const out: Candidate[] = [];
  for (const r of json?.results ?? []) {
    if (!httpsOnly(r?.image)) continue;
    out.push({ url: r.image, thumbnailUrl: httpsOnly(r.thumbnail) ? r.thumbnail : undefined, width: num(r.width), height: num(r.height), title: String(r.title ?? ""), source: "ddg", pageUrl: typeof r.url === "string" ? r.url : undefined });
    if (out.length >= 12) break;
  }
  return out;
}

export function parseWikimedia(json: any): Candidate[] {
  const out: Candidate[] = [];
  const pages = Object.values(json?.query?.pages ?? {}) as any[];
  pages.sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
  for (const p of pages) {
    const info = p?.imageinfo?.[0];
    if (!info) continue;
    if (!/^image\/(jpeg|png|webp)$/i.test(String(info.mime ?? ""))) continue;
    const url = info.thumburl || info.url;
    if (!httpsOnly(url)) continue;
    out.push({
      url,
      thumbnailUrl: undefined,
      width: num(info.thumburl ? info.thumbwidth : info.width),
      height: num(info.thumburl ? info.thumbheight : info.height),
      title: String(p.title ?? "").replace(/^File:/, ""),
      source: "wikimedia",
      pageUrl: typeof info.descriptionurl === "string" ? info.descriptionurl : undefined,
    });
  }
  return out;
}

async function fetchJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<any> {
  const ctl = AbortSignal.timeout(15_000);
  const res = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, ctl]) : ctl });
  return { res, text: await res.text() };
}

export async function searchSerper(query: string, key: string, signal?: AbortSignal): Promise<Candidate[]> {
  const { res, text } = await fetchJson("https://google.serper.dev/images", {
    method: "POST",
    headers: { "X-API-KEY": key, "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ q: query, num: 20 }),
  }, signal);
  if (res.status === 401 || res.status === 403) throw new Error("Serper key refused");
  if (res.status === 429) throw new Error("Serper: out of searches or too many at once");
  if (!res.ok) throw new Error(`Serper answered ${res.status}`);
  return parseSerper(JSON.parse(text));
}

// DuckDuckGo is polite-limited: calls are spaced 1.5 s apart, and a 403/429 makes it rest for 90 s.
const ddg = { nextSlot: 0, restUntil: 0 };
export const DDG_SPACING_MS = 1500;
export const DDG_REST_MS = 90_000;
export function resetDdgState() {
  ddg.nextSlot = 0;
  ddg.restUntil = 0;
}

async function ddgSlot(signal?: AbortSignal) {
  const now = Date.now();
  if (now < ddg.restUntil) throw new Error("DuckDuckGo is resting after a rate limit");
  const at = Math.max(now, ddg.nextSlot);
  ddg.nextSlot = at + DDG_SPACING_MS;
  if (at > now) await sleep(at - now, signal);
}

export function extractVqd(html: string): string | null {
  const m = html.match(/vqd=["']?([\d-]+)["']?/) ?? html.match(/"vqd":"([\d-]+)"/);
  return m ? m[1] : null;
}

export async function searchDuckDuckGo(query: string, signal?: AbortSignal): Promise<Candidate[]> {
  const q = encodeURIComponent(query);
  await ddgSlot(signal);
  const page = await fetchJson(`https://duckduckgo.com/?q=${q}&iax=images&ia=images`, { headers: { "User-Agent": UA } }, signal);
  if (page.res.status === 403 || page.res.status === 429) {
    ddg.restUntil = Date.now() + DDG_REST_MS;
    throw new Error(`DuckDuckGo answered ${page.res.status}`);
  }
  const vqd = extractVqd(page.text);
  if (!vqd) throw new Error("DuckDuckGo gave no search token");
  await ddgSlot(signal);
  const r = await fetchJson(
    `https://duckduckgo.com/i.js?l=us-en&o=json&q=${q}&vqd=${encodeURIComponent(vqd)}&f=,,,,,&p=1`,
    { headers: { "User-Agent": UA, Referer: "https://duckduckgo.com/", Accept: "application/json, text/javascript, */*; q=0.01" } },
    signal,
  );
  if (r.res.status === 403 || r.res.status === 429) {
    ddg.restUntil = Date.now() + DDG_REST_MS;
    throw new Error(`DuckDuckGo answered ${r.res.status}`);
  }
  if (!r.res.ok) throw new Error(`DuckDuckGo answered ${r.res.status}`);
  return parseDuckDuckGo(JSON.parse(r.text));
}

export function wikimediaUrl(query: string): string {
  const p = new URLSearchParams({
    action: "query", generator: "search", gsrsearch: query, gsrnamespace: "6", gsrlimit: "12",
    prop: "imageinfo", iiprop: "url|size|mime", iiurlwidth: "1600", format: "json", origin: "*",
  });
  return `https://commons.wikimedia.org/w/api.php?${p.toString()}`;
}

export async function searchWikimedia(query: string, signal?: AbortSignal): Promise<Candidate[]> {
  const { res, text } = await fetchJson(wikimediaUrl(query), { headers: { "User-Agent": UA, Accept: "application/json" } }, signal);
  if (!res.ok) throw new Error(`Wikimedia answered ${res.status}`);
  return parseWikimedia(JSON.parse(text));
}

/** Providers in order until MIN_CANDIDATES are collected. Throws the joined errors only when every provider failed. */
export async function searchImages(ctx: Pick<SourceContext, "settings" | "signal" | "note">, query: string): Promise<Candidate[]> {
  const providers: { name: string; run: () => Promise<Candidate[]> }[] = [];
  if (ctx.settings.keys.serper) providers.push({ name: "Serper", run: () => searchSerper(query, ctx.settings.keys.serper!, ctx.signal) });
  providers.push({ name: "DuckDuckGo", run: () => searchDuckDuckGo(query, ctx.signal) });
  providers.push({ name: "Wikimedia", run: () => searchWikimedia(query, ctx.signal) });
  const all: Candidate[] = [];
  const errors: string[] = [];
  let answered = 0;
  for (const p of providers) {
    try {
      const { kept, stockDropped } = filterCandidates(await p.run());
      answered++;
      if (stockDropped) ctx.note(`${p.name}: skipped ${stockDropped} stock-library picture(s)`);
      for (const c of kept) if (!all.some((x) => x.url === c.url)) all.push(c);
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      errors.push(`${p.name}: ${errText(e)}`);
    }
    if (all.length >= MIN_CANDIDATES) break;
  }
  if (!all.length && !answered) throw new Error(`image search failed (${errors.join("; ")})`);
  return all;
}

/** Download a picture: 25 s timeout, redirects followed, image/* only, 8 KB to 25 MB. */
export async function downloadImage(url: string, signal?: AbortSignal): Promise<Buffer> {
  const t = AbortSignal.timeout(25_000);
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "image/*,*/*;q=0.5" }, redirect: "follow", signal: signal ? AbortSignal.any([signal, t]) : t });
  if (!res.ok) throw new Error(`download answered ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) throw new Error("not a picture");
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 25 * 1024 * 1024) throw new Error("picture is too large");
  if (bytes.length < 8 * 1024) throw new Error("picture is too small");
  return bytes;
}

/** Portrait projects try upright candidates first. */
export function orderForAspect(list: Candidate[], portrait: boolean): Candidate[] {
  if (!portrait) return list;
  const upright = (c: Candidate) => (c.height != null && c.width != null ? c.height >= c.width : false);
  return [...list.filter(upright), ...list.filter((c) => !upright(c))];
}

/** Pick the best picture with the vision model, check it, and save it. Fails (not throws) when nothing fits. */
export async function trySearch(ctx: SourceContext, beat: Beat, deps: { search?: typeof searchImages; download?: typeof downloadImage } = {}): Promise<Attempt> {
  const search = deps.search ?? searchImages;
  const download = deps.download ?? downloadImage;
  const query = defaultQuery(beat);
  if (!query) return { ok: false, reason: "no search words" };
  ctx.note(`searching pictures for "${query}"`);
  const cands = orderForAspect(await search(ctx, query), ctx.portrait).slice(0, 10);
  if (!cands.length) return { ok: false, reason: "no pictures found" };

  const pool: { cand: Candidate; thumb: LlmImage }[] = [];
  for (const c of cands) {
    if (pool.length >= 6) break;
    try {
      const raw = await download(c.thumbnailUrl ?? c.url, ctx.signal);
      pool.push({ cand: c, thumb: jpeg((await normalizeImage(raw, 640, ctx.signal)).bytes) });
    } catch (e) {
      if (ctx.signal.aborted) throw e;
    }
  }
  for (let round = 0; round < 5 && pool.length; round++) {
    const idx = await pickBest(ctx, pool.map((p) => p.thumb), beat.intent);
    if (idx < 0) return { ok: false, reason: "no candidate fits the scene" };
    const [{ cand }] = pool.splice(idx, 1);
    let full: Buffer;
    try {
      try {
        full = await download(cand.url, ctx.signal);
      } catch (e) {
        if (ctx.signal.aborted || !cand.thumbnailUrl) throw e;
        full = await download(cand.thumbnailUrl, ctx.signal);
      }
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      continue;
    }
    let img;
    try {
      img = await normalizeImage(full, 1920, ctx.signal);
    } catch {
      continue;
    }
    if (img.width < 800) continue;
    if (ctx.portrait && img.height < 900) continue;
    const check = await normalizeImage(img.bytes, 1280, ctx.signal);
    const wm = await findWatermark(ctx, [jpeg(check.bytes)]);
    if (wm.watermark) {
      ctx.note(`skipped a picture with a watermark (${wm.what.slice(0, 60)})`);
      continue;
    }
    let focusX: number | null = null;
    if (ctx.portrait) {
      const f = await tallFocus(ctx, [jpeg(check.bytes)], beat.intent, img.width / img.height);
      if (!f.fits) continue;
      focusX = f.focusX;
    }
    const file = saveBytes(ctx, beat.id, "jpg", img.bytes);
    commit(ctx, beat, file, cand.source, { url: cand.url, pageUrl: cand.pageUrl, title: cand.title, mediaType: "image/jpeg", focusX });
    return { ok: true };
  }
  return { ok: false, reason: "no candidate passed the checks" };
}

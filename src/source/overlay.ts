// Overlays / split view (spec 9): footage or pictures shown beside the speaker on an avatar beat.
import { existsSync, unlinkSync } from "node:fs";
import { trimFlashFrames, probeDurationMs } from "../core/media.js";
import type { Beat } from "../core/types.js";
import { makeImage, phoneSnapshotPrompt } from "./aiImage.js";
import { CodexLimitError } from "./codex.js";
import { beatFile, copyInto, isVideoFile, queryFromIntent, saveBytes, secondsOf, searchAllowed, type SourceContext } from "./context.js";
import { downloadImage, orderForAspect, searchImages } from "./search.js";
import { clip, compactPicture, extractFrames, isAbort, normalizeImage } from "./tools.js";
import { cutClip, downloadSection } from "./youtube.js";
import { errText, findWatermark, jpeg, verdictAccepts, verifyVisual } from "./vision.js";

export const MAX_SIDE_PICTURES = 3;
export const MAX_SIDE_CANDIDATES = 4;
export const NOTHING_TO_SHOW = "the editor named nothing to show beside the speaker";

export type OverlayItem = { path: string; isVideo: boolean; clipMs?: number; focusX?: number | null };
export type OverlayResult = { ok: true; skipped?: "plug" } | { ok: false; reason: string };

export interface OverlayDeps {
  search?: typeof searchImages;
  download?: typeof downloadImage;
  make?: typeof makeImage;
  downloadSection?: typeof downloadSection;
}

/** True when the beat is covered by the product call-to-action slot (the speaker keeps the whole frame). */
export function isProductPlug(ctx: Pick<SourceContext, "store">, beat: Beat): boolean {
  let slots;
  try {
    slots = ctx.store.ctaSlots();
  } catch {
    return false;
  }
  const from = beat.sourceRef.fromIdx;
  const to = beat.sourceRef.toIdx ?? from;
  return slots.some((s) => {
    if (s.slot !== "product") return false;
    if (s.beatId === beat.id) return true;
    if (from == null || s.fromSentenceIdx == null) return false;
    const sTo = s.toSentenceIdx ?? s.fromSentenceIdx;
    return s.fromSentenceIdx <= (to ?? from) && from <= sTo;
  });
}

/** The pictures to show: `intents` when listed, else the single `intent`, at most three. */
export function overlayIntents(o: NonNullable<Beat["sourceRef"]["overlay"]>): string[] {
  const list = (o.intents?.length ? o.intents : o.intent ? [o.intent] : []).map((s) => s.trim()).filter(Boolean);
  return list.slice(0, MAX_SIDE_PICTURES);
}

const overlaySuffix = (i: number) => (i === 0 ? ".overlay" : `.overlay.${i}`);
const tryUnlink = (p: string) => {
  try {
    unlinkSync(p);
  } catch {
    /* ignore */
  }
};

/** Length of an overlay clip: 4 to 12 s, at least the beat length and at least the named range. */
export function overlayLength(beatSecs: number, startS: number, endS: number): number {
  return Math.max(4, Math.min(12, Math.max(beatSecs, endS - startS)));
}

async function footageOverlay(ctx: SourceContext, beat: Beat, deps: OverlayDeps): Promise<OverlayItem | null> {
  const f = beat.sourceRef.overlay?.footage;
  if (!f) return null;
  const length = overlayLength(secondsOf(beat), f.startS, f.endS);
  try {
    if (f.videoId.startsWith("own:") || f.videoId.startsWith("product:")) {
      const src = f.path ? ctx.store.path(f.path) : "";
      if (!src || !existsSync(src)) throw new Error("the file is missing");
      if (!isVideoFile(src)) {
        const ext = (src.split(".").pop() ?? "jpg").toLowerCase();
        return { path: copyInto(ctx, beat.id, src, ext, overlaySuffix(0)), isVideo: false };
      }
      const startS = Math.max(0, f.startS);
      const total = (await probeDurationMs(src)) / 1000;
      const endS = Math.min(total || startS + length, startS + length);
      const file = beatFile(ctx, beat.id, "mp4", overlaySuffix(0));
      await cutClip(src, file, startS, endS, ctx.signal);
      return { path: file, isVideo: true, clipMs: await probeDurationMs(file) };
    }
    const startS = Math.max(0, f.startS);
    const file = beatFile(ctx, beat.id, "mp4", overlaySuffix(0));
    await (deps.downloadSection ?? downloadSection)(f.videoId, startS, startS + length, file, { portrait: ctx.portrait, cookiesPath: ctx.cookiesPath, signal: ctx.signal });
    try {
      await trimFlashFrames(file, { head: true, tail: true });
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
    }
    const clipMs = await probeDurationMs(file);
    if (clipMs < 500) {
      tryUnlink(file);
      throw new Error("the clip came out empty");
    }
    const frames = await extractFrames(file, clipMs, 3, 1280, ctx.signal);
    const wm = await findWatermark(ctx, frames.map(jpeg));
    if (wm.watermark) {
      tryUnlink(file);
      throw new Error(`watermark (${clip(wm.what, 50)})`);
    }
    return { path: file, isVideo: true, clipMs };
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`side footage could not be used (${errText(e)}); using pictures`);
    return null;
  }
}

/**
 * Shape of a side picture, from the panel it fills: the whole frame in presenter view, half of it in a split. A
 * landscape split's half is 960x1080, so the picture is upright (4:5) instead of a 16:9 that loses 40% of its width.
 */
export function sideFrame(portrait: boolean, presenter: boolean): "16:9" | "9:16" | "4:5" | "1:1" {
  if (presenter) return portrait ? "9:16" : "16:9";
  return portrait ? "1:1" : "4:5";
}

/** One side picture: searched and verified when the overlay kind is image_search, otherwise generated. */
export async function sourceSidePicture(ctx: SourceContext, beat: Beat, intent: string, index: number, deps: OverlayDeps = {}): Promise<OverlayItem | null> {
  const o = beat.sourceRef.overlay!;
  const suffix = overlaySuffix(index);
  const frame = sideFrame(ctx.portrait, beat.sourceRef.presenter === true);
  const upright = frame === "4:5" || frame === "9:16";
  if (o.kind === "image_search" && searchAllowed(ctx, beat)) {
    const query = (index === 0 && o.searchQuery?.trim()) || queryFromIntent(intent);
    try {
      const cands = orderForAspect(await (deps.search ?? searchImages)(ctx, query), ctx.portrait || upright).slice(0, MAX_SIDE_CANDIDATES);
      for (const c of cands) {
        try {
          const raw = await (deps.download ?? downloadImage)(c.url, ctx.signal);
          const img = await normalizeImage(raw, 1920, ctx.signal);
          const check = await normalizeImage(img.bytes, 1280, ctx.signal);
          const v = await verifyVisual(ctx, [jpeg(check.bytes)], intent);
          if (!verdictAccepts(v)) continue;
          const wm = await findWatermark(ctx, [jpeg(check.bytes)]);
          if (wm.watermark) continue;
          return { path: saveBytes(ctx, beat.id, "jpg", img.bytes, suffix), isVideo: false };
        } catch (e) {
          if (isAbort(e, ctx.signal)) throw e;
        }
      }
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      ctx.note(`side picture search failed (${errText(e)}); generating one`);
    }
  }
  const scene = `${intent}. No human face anywhere in the picture, and nobody looks at the camera.`;
  const prompt = phoneSnapshotPrompt({ pov: "self", scene, portrait: upright, niche: ctx.niche, spoken: beat.text });
  try {
    const img = await compactPicture(await (deps.make ?? makeImage)(ctx, prompt, { aspectRatio: frame, beatId: beat.id }), ctx.signal);
    return { path: saveBytes(ctx, beat.id, img.ext, img.bytes, suffix), isVideo: false };
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    // At the plan limit every other picture fails too; the queue stops the batch on this error.
    if (e instanceof CodexLimitError) throw e;
    ctx.note(`side picture failed (${errText(e)})`);
    return null;
  }
}

/** Source the footage or pictures shown beside the speaker. Stores overlayPath and sourceRef.overlays. */
export async function sourceOverlay(ctx: SourceContext, beat: Beat, deps: OverlayDeps = {}): Promise<OverlayResult> {
  const o = beat.sourceRef.overlay;
  if (!o) return { ok: false, reason: NOTHING_TO_SHOW };
  if (isProductPlug(ctx, beat)) return { ok: true, skipped: "plug" };

  const items: OverlayItem[] = [];
  const footage = await footageOverlay(ctx, beat, deps);
  if (footage) items.push(footage);
  else {
    const intents = overlayIntents(o);
    if (!intents.length && !o.footage) return { ok: false, reason: NOTHING_TO_SHOW };
    for (let i = 0; i < intents.length; i++) {
      const item = await sourceSidePicture(ctx, beat, intents[i], i, deps);
      if (item) items.push(item);
    }
  }
  if (!items.length) return { ok: false, reason: "no side picture could be made" };
  if (ctx.signal.aborted) return { ok: false, reason: "cancelled" };
  ctx.store.updateBeat(beat.id, {
    overlayPath: ctx.store.rel(items[0].path),
    sourceRef: {
      overlays: items.map((x) => ({ path: ctx.store.rel(x.path), isVideo: x.isVideo, ...(x.clipMs ? { clipMs: x.clipMs } : {}) })),
      sideError: undefined,
    },
  });
  return { ok: true };
}

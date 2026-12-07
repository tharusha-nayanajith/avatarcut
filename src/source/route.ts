// Per-beat routing (spec 4): one beat in, one finished (or flagged) beat out.
import { existsSync } from "node:fs";
import type { Beat } from "../core/types.js";
import { generatePicture, mentionsProduct } from "./aiImage.js";
import { searchAllowed, isVideoFile, type Attempt, type SourceContext } from "./context.js";
import { animatePicture } from "./motion.js";
import { sourceOverlay } from "./overlay.js";
import { trySearch } from "./search.js";
import { standIn } from "./standin.js";
import { clip, isAbort, whiteMidShare } from "./tools.js";
import { errText } from "./vision.js";
import { tryYouTube } from "./youtube.js";
import { probeDurationMs } from "../core/media.js";

export type Route = "avatar" | "hold" | "animate" | "product" | "yt_clip" | "image_search" | "search_off" | "ai_image";

export interface RouteDeps {
  generate?: (ctx: SourceContext, beat: Beat) => Promise<Attempt>;
  youtube?: (ctx: SourceContext, beat: Beat) => Promise<Attempt>;
  images?: (ctx: SourceContext, beat: Beat) => Promise<Attempt>;
  standIn?: typeof standIn;
  overlay?: typeof sourceOverlay;
  animate?: typeof animatePicture;
}

/** Which branch a beat takes. Pure given the inputs; the router uses it and the tests check it. */
export function chooseRoute(ctx: Pick<SourceContext, "project" | "store">, beat: Beat, stillOnDisk = false): Route {
  if (beat.kind === "avatar") return "avatar";
  if (beat.sourceRef.holdOf) return "hold";
  if (beat.sourceRef.animateOnly === true && stillOnDisk) return "animate";
  const product = ctx.project.product;
  if (product?.imagePath && beat.kind !== "ai_image" && mentionsProduct(`${beat.intent} ${beat.text}`, product.title)) return "product";
  if (beat.kind === "yt_clip" || beat.kind === "image_search") {
    const a = beat.sourceRef.assigned;
    const own = !!a && (a.videoId.startsWith("own:") || a.videoId.startsWith("product:"));
    const allowed = ctx.project.footageSearch !== false || beat.sourceRef.searchAsked === true || own;
    if (!allowed) return "search_off";
    return beat.kind;
  }
  return "ai_image";
}

/** Plain-language text for any error that ends a beat. */
export function plainError(e: unknown): string {
  const m = errText(e);
  if (/credit|402|insufficient|limit exceeded|quota/i.test(m)) return `The AI service refused the request: ${m}. Check your OpenRouter credits and run the failed scenes again.`;
  return m;
}

export const isCreditError = (e: unknown) => /credit|\b402\b|insufficient|key limit|quota/i.test(e instanceof Error ? e.message : String(e));

/** Measure the near-white share of the middle band for a finished picture beat. Failures are ignored. */
export async function measureWhiteMid(ctx: SourceContext, beatId: string): Promise<void> {
  try {
    const b = ctx.store.beat(beatId);
    if (!b || b.kind === "avatar" || b.status !== "done" || !b.assetPath) return;
    const abs = ctx.store.path(b.assetPath);
    if (!existsSync(abs)) return;
    const video = isVideoFile(abs);
    const ms = video ? await probeDurationMs(abs) : 0;
    const share = await whiteMidShare(abs, video, ms);
    ctx.store.updateBeat(beatId, { sourceRef: { whiteMid: share } });
  } catch {
    /* ignore */
  }
}

async function animateOnly(ctx: SourceContext, beat: Beat, deps: RouteDeps): Promise<boolean> {
  const abs = beat.assetPath ? ctx.store.path(beat.assetPath) : "";
  return !!abs && existsSync(abs) && !isVideoFile(abs);
}

/** Source one beat. Throws after flagging the beat when something unexpected fails, so the queue's retry applies. */
export async function sourceBeatFootage(ctx: SourceContext, beatId: string, deps: RouteDeps = {}): Promise<void> {
  const beat0 = ctx.store.beat(beatId);
  if (!beat0 || beat0.status === "cancelled" || beat0.status === "done") return;
  const generate = deps.generate ?? generatePicture;
  const youtube = deps.youtube ?? ((c, b) => tryYouTube(c, b));
  const images = deps.images ?? ((c, b) => trySearch(c, b));
  const stand = deps.standIn ?? standIn;
  const overlay = deps.overlay ?? sourceOverlay;
  const animate = deps.animate ?? animatePicture;

  try {
    let beat = beat0;
    if (beat.kind === "avatar") {
      if (beat.sourceRef.overlay && !beat.overlayPath) {
        const r = await overlay(ctx, beat);
        if (!r.ok) {
          ctx.note(`no side picture: ${r.reason}`);
          ctx.store.updateBeat(beat.id, { sourceRef: { sideError: clip(r.reason, 200) } });
        }
      }
      if (!ctx.signal.aborted) ctx.store.updateBeat(beat.id, { status: "done", error: null });
      return;
    }
    if (beat.sourceRef.holdOf) {
      ctx.store.updateBeat(beat.id, { status: "done", error: null });
      return;
    }
    ctx.store.updateBeat(beat.id, { status: "running", error: null });
    beat = ctx.store.beat(beatId) ?? beat;

    if (beat.sourceRef.animateOnly === true) {
      ctx.store.updateBeat(beat.id, { sourceRef: { animateOnly: false, animate: true } });
      beat = ctx.store.beat(beatId) ?? beat;
      if (await animateOnly(ctx, beat, deps)) {
        await animate(ctx, beat, ctx.store.path(beat.assetPath!));
        if (ctx.signal.aborted) throw new Error("cancelled");
        ctx.store.updateBeat(beat.id, { status: "done", error: null });
        return;
      }
      ctx.note("there is no picture on disk to animate; sourcing the scene again");
    }

    const route = chooseRoute(ctx, beat);
    if (route === "product") {
      ctx.note("the scene is about the product; drawing it from the product picture");
      await generate(ctx, beat);
    } else if (route === "yt_clip" || route === "image_search") {
      const r = await (route === "yt_clip" ? youtube : images)(ctx, beat).catch((e) => {
        if (isAbort(e, ctx.signal)) throw e;
        return { ok: false, reason: errText(e) } as Attempt;
      });
      if (!r.ok) await stand(ctx, ctx.store.beat(beatId) ?? beat, route === "yt_clip" ? "no usable clip was found" : "no good image was found");
    } else if (route === "search_off") {
      ctx.note("footage search is off for this video; generating a picture");
      await generate(ctx, beat);
    } else {
      await generate(ctx, beat);
    }
    if (ctx.signal.aborted) throw new Error("cancelled");
    const done = ctx.store.beat(beatId);
    if (done && done.status !== "done") ctx.store.updateBeat(beatId, { status: "done", error: null });
  } catch (e) {
    if (isAbort(e, ctx.signal) || /^cancelled$/i.test(errText(e))) {
      const cur = ctx.store.beat(beatId);
      if (cur && cur.status !== "done") ctx.store.updateBeat(beatId, { status: "cancelled" });
      throw e;
    }
    const msg = plainError(e);
    ctx.store.updateBeat(beatId, { status: "needs_attention", error: msg });
    ctx.note(`scene needs attention: ${msg}`);
    throw e;
  } finally {
    await measureWhiteMid(ctx, beatId);
  }
}

export { searchAllowed };

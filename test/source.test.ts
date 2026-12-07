import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SafetyRejection } from "../src/core/openrouter.js";
import { SettingsSchema, type Settings } from "../src/core/settings.js";
import { ProjectStore } from "../src/core/store.js";
import type { StepContext } from "../src/core/context.js";
import type { Beat } from "../src/core/types.js";
import type { Llm } from "../src/llm/types.js";
import type { SourceContext } from "../src/source/context.js";
import { findRepeats, footageKey, redoRepeats } from "../src/source/dedupe.js";
import { animatePicture, phoneVideoPrompt } from "../src/source/motion.js";
import { UNSAFE_MESSAGE, makeImage, planPicture, type PictureInputs } from "../src/source/aiImage.js";
import { runSourceQueue, WATCHDOG_MESSAGE } from "../src/source/queue.js";
import { chooseRoute, sourceBeatFootage } from "../src/source/route.js";
import {
  extractVqd,
  filterCandidates,
  isStockHost,
  orderForAspect,
  parseDuckDuckGo,
  parseSerper,
  parseWikimedia,
  wikimediaUrl,
  type Candidate,
} from "../src/source/search.js";
import { adjustChoice, canHold, ladderFrom, standIn, type Choice } from "../src/source/standin.js";
import {
  downloadWindow,
  formatSelector,
  fullArgs,
  isAccessError,
  normalizeConfidence,
  parseSearchOutput,
  searchArgs,
  sectionArgs,
  sectionSpec,
  spareMoments,
  usable,
  watchVideo,
  withCookies,
  YoutubeAccessError,
  type Moment,
} from "../src/source/youtube.js";
import { collectCandidates, maxVideosFor, selectVideos, transcriptText } from "../src/steps/research.js";
import { runSourcing, todoBeats } from "../src/steps/sourcing.js";
import { sideFrame, sourceSidePicture } from "../src/source/overlay.js";
import { CodexLimitError } from "../src/source/codex.js";

/* ---------- helpers ---------- */

let home: string;
const oldHome = process.env.AVATARCUT_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "avatarcut-source-test-"));
  process.env.AVATARCUT_HOME = home;
});
afterAll(() => {
  if (oldHome === undefined) delete process.env.AVATARCUT_HOME;
  else process.env.AVATARCUT_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

let n = 0;
function beat(o: Partial<Beat> & { ref?: Beat["sourceRef"] } = {}): Beat {
  const { ref, ...rest } = o;
  const idx = n++;
  return {
    id: `b${idx}`,
    idx,
    startMs: idx * 4000,
    endMs: idx * 4000 + 4000,
    text: "some words",
    intent: "a loaf of bread cooling on a rack",
    kind: "ai_image",
    needsFace: 0,
    avatarLocked: false,
    styleId: null,
    settingId: null,
    shotPath: null,
    overlayPath: null,
    sourceType: null,
    sourceRef: ref ?? {},
    assetPath: null,
    status: "queued",
    error: null,
    createdAt: "",
    updatedAt: "",
    ...rest,
  };
}

function makeStore(beats: Beat[], project: Partial<Parameters<typeof ProjectStore.create>[0]> = {}) {
  const store = ProjectStore.create({
    title: "Bread",
    titleImplicit: false,
    script: "Bread is made from flour.",
    characterId: "none",
    aspect: "16:9",
    footageSearch: true,
    textOnScreen: false,
    approved: false,
    ...project,
  });
  store.saveBeats(beats);
  return store;
}

const settings = (patch: unknown = {}): Settings => SettingsSchema.parse(patch);

function fakeLlm(handler: (call: any) => unknown): Llm & { calls: any[] } {
  const calls: any[] = [];
  const usage = { model: "m", tokensIn: 3000, tokensOut: 10, usd: 0, estimated: false };
  return {
    calls,
    async object(call: any) {
      calls.push(call);
      const out = await handler(call);
      return { object: call.schema.parse(out), usage };
    },
    async text(call: any) {
      calls.push(call);
      return { text: String(await handler(call)), usage };
    },
  } as any;
}

function fakeCtx(store: ProjectStore, o: Partial<SourceContext> & { llm?: Llm } = {}) {
  const notes: string[] = [];
  const costs: any[] = [];
  const ctl = new AbortController();
  const ctx: SourceContext = {
    store,
    settings: settings(),
    llm: fakeLlm(() => ({})),
    signal: ctl.signal,
    project: store.project(),
    character: null,
    aspect: store.project().aspect,
    portrait: store.project().aspect === "9:16",
    niche: "baking",
    host: null,
    cookiesPath: null,
    note: (t) => void notes.push(t),
    notice: (t) => void notes.push("NOTICE " + t),
    cost: (r) => void costs.push(r),
    bodyDescription: async () => "",
    ...o,
  } as SourceContext;
  return { ctx, notes, costs, abort: () => ctl.abort() };
}

function fakeStep(store: ProjectStore, signal = new AbortController().signal): StepContext & { notes: string[] } {
  const notes: string[] = [];
  return {
    step: "sourcing",
    store,
    settings: settings(),
    llm: fakeLlm(() => ({})),
    signal,
    note: (t: string) => void notes.push(t),
    progress: () => {},
    cost: () => {},
    skip: () => {},
    notes,
  } as any;
}

/* ---------- routing per kind ---------- */

describe("chooseRoute", () => {
  const store = makeStore([]);
  const base = { project: store.project(), store };

  it("sends each kind to its branch", () => {
    expect(chooseRoute(base, beat({ kind: "avatar" }))).toBe("avatar");
    expect(chooseRoute(base, beat({ kind: "ai_image" }))).toBe("ai_image");
    expect(chooseRoute(base, beat({ kind: "yt_clip" }))).toBe("yt_clip");
    expect(chooseRoute(base, beat({ kind: "image_search" }))).toBe("image_search");
  });

  it("holds beats that point at a previous picture", () => {
    expect(chooseRoute(base, beat({ kind: "yt_clip", ref: { holdOf: "b1" } }))).toBe("hold");
  });

  it("animateOnly needs a still on disk", () => {
    expect(chooseRoute(base, beat({ ref: { animateOnly: true } }), true)).toBe("animate");
    expect(chooseRoute(base, beat({ ref: { animateOnly: true } }), false)).toBe("ai_image");
  });

  it("uses the product picture when the scene is about the product", () => {
    const pStore = makeStore([], { product: { title: "Sourdough Starter Handbook", imagePath: "media/p.png" } });
    const c = { project: pStore.project(), store: pStore };
    expect(chooseRoute(c, beat({ kind: "yt_clip", intent: "someone opening the Sourdough Starter Handbook" }))).toBe("product");
    expect(chooseRoute(c, beat({ kind: "ai_image", intent: "the Sourdough Starter Handbook on a table" }))).toBe("ai_image");
    expect(chooseRoute(c, beat({ kind: "yt_clip", intent: "bread baking" }))).toBe("yt_clip");
  });

  it("generates a picture when footage search is off, unless asked or the moment is the user's own", () => {
    const off = makeStore([], { footageSearch: false });
    const c = { project: off.project(), store: off };
    expect(chooseRoute(c, beat({ kind: "yt_clip" }))).toBe("search_off");
    expect(chooseRoute(c, beat({ kind: "image_search", ref: { searchAsked: true } }))).toBe("image_search");
    expect(chooseRoute(c, beat({ kind: "yt_clip", ref: { assigned: { videoId: "own:1", title: "your clip", startS: 0, endS: 5 } } }))).toBe("yt_clip");
  });
});

describe("sourceBeatFootage", () => {
  it("calls only the attempt for the kind and marks the beat done", async () => {
    const b = beat({ kind: "ai_image" });
    const store = makeStore([b]);
    const { ctx } = fakeCtx(store);
    const generate = vi.fn(async (c: SourceContext, bt: Beat) => {
      c.store.updateBeat(bt.id, { status: "done", assetPath: "media/x.png", sourceType: "ai_image" });
      return { ok: true } as const;
    });
    const youtube = vi.fn();
    await sourceBeatFootage(ctx, b.id, { generate, youtube });
    expect(generate).toHaveBeenCalledOnce();
    expect(youtube).not.toHaveBeenCalled();
    expect(store.beat(b.id)!.status).toBe("done");
  });

  it("runs the stand-in ladder when the clip attempt fails", async () => {
    const b = beat({ kind: "yt_clip" });
    const store = makeStore([b]);
    const { ctx } = fakeCtx(store);
    const standIn = vi.fn(async () => "ai_image" as const);
    await sourceBeatFootage(ctx, b.id, {
      youtube: async () => ({ ok: false, reason: "nothing" }),
      standIn,
    });
    expect(standIn).toHaveBeenCalledWith(ctx, expect.anything(), "no usable clip was found");
  });

  it("flags needs_attention and rethrows on an unexpected error", async () => {
    const b = beat({ kind: "ai_image" });
    const store = makeStore([b]);
    const { ctx, notes } = fakeCtx(store);
    await expect(sourceBeatFootage(ctx, b.id, { generate: async () => { throw new Error("boom"); } })).rejects.toThrow("boom");
    const after = store.beat(b.id)!;
    expect(after.status).toBe("needs_attention");
    expect(after.error).toBe("boom");
    expect(notes.some((t) => t.includes("needs attention"))).toBe(true);
  });

  it("marks the beat cancelled when aborted", async () => {
    const b = beat({ kind: "ai_image" });
    const store = makeStore([b]);
    const { ctx, abort } = fakeCtx(store);
    await expect(
      sourceBeatFootage(ctx, b.id, {
        generate: async () => {
          abort();
          throw new Error("cancelled");
        },
      }),
    ).rejects.toThrow();
    expect(store.beat(b.id)!.status).toBe("cancelled");
  });

  it("marks a hold beat done without any work", async () => {
    const b = beat({ kind: "yt_clip", ref: { holdOf: "b0" } });
    const store = makeStore([b]);
    const { ctx } = fakeCtx(store);
    const generate = vi.fn();
    await sourceBeatFootage(ctx, b.id, { generate });
    expect(generate).not.toHaveBeenCalled();
    expect(store.beat(b.id)!.status).toBe("done");
  });

  it("stores a short sideError when the overlay fails and still finishes the avatar beat", async () => {
    const b = beat({ kind: "avatar", status: "queued", ref: { overlay: { kind: "ai_image", intent: "x" } } });
    const store = makeStore([b]);
    const { ctx } = fakeCtx(store);
    await sourceBeatFootage(ctx, b.id, { overlay: async () => ({ ok: false, reason: "r".repeat(300) }) });
    const after = store.beat(b.id)!;
    expect(after.status).toBe("done");
    expect(after.sourceRef.sideError).toHaveLength(200);
  });
});

/* ---------- stand-in ladder ---------- */

describe("stand-in ladder", () => {
  function setup(prevHasAsset = true, seconds = 4) {
    const prev = beat({ kind: "ai_image", status: "done", assetPath: prevHasAsset ? "media/p.png" : null, sourceType: "ai_image" });
    const cur = beat({ kind: "yt_clip", startMs: 0, endMs: seconds * 1000 });
    const store = makeStore([prev, cur]);
    return { prev, cur, store, ...fakeCtx(store) };
  }
  const order: string[] = [];
  const deps = (choice: Choice, results: { yt?: boolean; img?: boolean } = {}) => {
    order.length = 0;
    return {
      choose: async () => choice,
      youtube: async () => (order.push("search"), results.yt ? ({ ok: true } as const) : ({ ok: false, reason: "no" } as const)),
      images: async () => (order.push("image_search"), results.img ? ({ ok: true } as const) : ({ ok: false, reason: "no" } as const)),
      generate: async () => (order.push("ai_image"), { ok: true } as const),
    };
  };

  it("walks search, image_search, ai_image in order from a search choice", async () => {
    const s = setup();
    const step = await standIn(s.ctx, s.cur, "no usable clip was found", deps({ action: "search", reason: "", searchQuery: "bread dough" }));
    expect(order).toEqual(["search", "image_search", "ai_image"]);
    expect(step).toBe("ai_image");
    expect(s.store.beat(s.cur.id)!.sourceRef.searchQuery).toBe("bread dough");
  });

  it("stops at the first step that works", async () => {
    const s = setup();
    expect(await standIn(s.ctx, s.cur, "x", deps({ action: "search", reason: "" }, { img: true }))).toBe("image_search");
    expect(order).toEqual(["search", "image_search"]);
  });

  it("starts at image_search when chosen and never goes back up", async () => {
    const s = setup();
    await standIn(s.ctx, s.cur, "x", deps({ action: "image_search", reason: "", searchQuery: "eiffel tower" }));
    expect(order).toEqual(["image_search", "ai_image"]);
  });

  it("holds the previous picture for a short scene", async () => {
    const s = setup();
    expect(await standIn(s.ctx, s.cur, "x", deps({ action: "hold", reason: "" }))).toBe("hold");
    expect(order).toEqual([]);
    const after = s.store.beat(s.cur.id)!;
    expect(after.sourceRef.holdOf).toBe(s.prev.id);
    expect(after.status).toBe("done");
    expect(after.assetPath).toBeNull();
  });

  it("will not hold a scene longer than 8 s and falls through the ladder", async () => {
    const s = setup(true, 9);
    expect(await standIn(s.ctx, s.cur, "x", deps({ action: "hold", reason: "" }, { yt: true }))).toBe("search");
    expect(order).toEqual(["search"]);
  });

  it("will not hold when the previous scene has no picture", async () => {
    const s = setup(false);
    await standIn(s.ctx, s.cur, "x", deps({ action: "hold", reason: "" }));
    expect(order[0]).toBe("search");
  });

  it("defaults to ai_image when the model fails", async () => {
    const s = setup();
    const d = deps({ action: "search", reason: "" });
    const step = await standIn(s.ctx, s.cur, "x", { ...d, choose: async () => { throw new Error("llm down"); } });
    expect(step).toBe("ai_image");
    expect(order).toEqual(["ai_image"]);
    expect(s.notes.some((t) => t.includes("llm down"))).toBe(true);
  });

  it("turns search choices into ai_image when searching is off", async () => {
    const b0 = beat({ kind: "ai_image", status: "done", assetPath: "media/p.png" });
    const b1 = beat({ kind: "yt_clip" });
    const store = makeStore([b0, b1], { footageSearch: false });
    const { ctx } = fakeCtx(store);
    const d = deps({ action: "search", reason: "" });
    await standIn(ctx, b1, "x", d);
    expect(order).toEqual(["ai_image"]);
  });

  it("overwrites the intent when ai_image comes with a new one", async () => {
    const s = setup();
    await standIn(s.ctx, s.cur, "x", deps({ action: "ai_image", reason: "", intent: "a cracked egg in a bowl" }));
    expect(s.store.beat(s.cur.id)!.intent).toBe("a cracked egg in a bowl");
  });

  it("pure helpers", () => {
    expect(ladderFrom("hold", true)).toEqual(["hold", "search", "image_search", "ai_image"]);
    expect(ladderFrom("hold", false)).toEqual(["hold", "ai_image"]);
    expect(ladderFrom("image_search", true)).toEqual(["image_search", "ai_image"]);
    expect(adjustChoice({ action: "image_search", reason: "" }, false).action).toBe("ai_image");
    expect(adjustChoice({ action: "hold", reason: "" }, false).action).toBe("hold");
    const prev = beat({ status: "done", assetPath: "a.png" });
    expect(canHold(prev, beat({ startMs: 0, endMs: 8000 }))).toBe(true);
    expect(canHold(prev, beat({ startMs: 0, endMs: 8100 }))).toBe(false);
    expect(canHold({ ...prev, sourceRef: { holdOf: "x" } }, beat())).toBe(false);
    expect(canHold({ ...prev, kind: "avatar" }, beat())).toBe(false);
  });
});

/* ---------- dedupe ---------- */

describe("dedupe", () => {
  const done = (o: Partial<Beat> & { ref?: Beat["sourceRef"] }) => beat({ status: "done", assetPath: "media/a.png", ...o });

  it("builds the keys", () => {
    expect(footageKey(done({ sourceType: "youtube", ref: { videoId: "abc", startS: 12.4 } }))).toBe("yt:abc@12");
    expect(footageKey(done({ sourceType: "ddg", ref: { url: "https://x/y.jpg" } }))).toBe("img:https://x/y.jpg");
    expect(footageKey(done({ sourceType: "ai_image", intent: "A Red  Door, at night!" }))).toBe("ai:a red door at night");
    expect(footageKey(done({ sourceType: "own", ref: { videoId: "own:1" } }))).toBeNull();
    expect(footageKey(done({ sourceType: null }))).toBeNull();
    expect(footageKey(done({ kind: "avatar", sourceType: "ai_image" }))).toBeNull();
    expect(footageKey(beat({ sourceType: "ai_image", status: "needs_attention", assetPath: "x" }))).toBeNull();
  });

  it("keeps the first holder and flags later ones", () => {
    const a = done({ sourceType: "youtube", ref: { videoId: "v", startS: 10 } });
    const b = done({ sourceType: "youtube", ref: { videoId: "v", startS: 10.2 } });
    const c = done({ sourceType: "youtube", ref: { videoId: "v", startS: 30 } });
    const d = done({ sourceType: "youtube", ref: { videoId: "v", startS: 10 } });
    expect(findRepeats([a, b, c, d]).map((r) => r.beatId)).toEqual([b.id, d.id]);
  });

  it("resets repeats in the store; ai pictures get a new angle and assigned moments are dropped", () => {
    const a = done({ sourceType: "ai_image", intent: "a red door" });
    const b = done({ sourceType: "ai_image", intent: "A red door", ref: { assigned: { videoId: "v", title: "t", startS: 1, endS: 5 }, focusX: 0.4 } });
    const c = done({ sourceType: "youtube", ref: { videoId: "v", startS: 1 } });
    const d = done({ sourceType: "youtube", ref: { videoId: "v", startS: 1, assigned: { videoId: "v", title: "t", startS: 1, endS: 5 } } });
    const store = makeStore([a, b, c, d]);
    const ids = redoRepeats(store);
    expect(ids).toEqual([b.id, d.id]);
    const rb = store.beat(b.id)!;
    expect(rb.status).toBe("queued");
    expect(rb.assetPath).toBeNull();
    expect(rb.sourceType).toBeNull();
    expect(rb.intent).toBe("A red door, from another angle, a different moment");
    expect(rb.sourceRef.assigned).toBeUndefined();
    expect(rb.sourceRef.focusX).toBe(0.4);
    const rd = store.beat(d.id)!;
    expect(rd.intent).toBe(d.intent);
    expect(rd.sourceRef.assigned).toBeUndefined();
    expect(store.beat(a.id)!.status).toBe("done");
  });

  it("drops the old clip's motion fields, so the new still is animated again", () => {
    const a = done({ sourceType: "ai_image", intent: "a red door" });
    const b = done({ sourceType: "ai_image", intent: "a red door", assetPath: "media/b.mp4",
      ref: { animate: true, animated: true, motionModel: "muse", motionError: "x", stillPath: "media/b.png", clipMs: 4000, jobId: "j" } });
    const store = makeStore([a, b]);
    redoRepeats(store);
    const ref = store.beat(b.id)!.sourceRef;
    expect(ref.animate).toBe(true);
    for (const k of ["animated", "motionModel", "motionError", "stillPath", "clipMs", "jobId"] as const) expect(ref[k]).toBeUndefined();
  });
});

/* ---------- safety softening ---------- */

describe("planPicture", () => {
  const inp = (o: Partial<PictureInputs> = {}): PictureInputs => ({
    intent: "a night market street in Pattaya",
    spoken: "most of your money goes here",
    showsSpeaker: false,
    character: null,
    people: [],
    productTitle: null,
    productPictures: [],
    userReference: null,
    body: "a man in his sixties",
    niche: "retiring in Thailand",
    aspect: "16:9",
    ...o,
  });

  it("puts the picture in the scene's own place and frames it by its shot", () => {
    const wide = planPicture(inp({ shot: "wide" })).prompt;
    expect(wide).not.toMatch(/home or workplace/);
    expect(wide).toMatch(/The place is the one the scene names/);
    expect(wide).toMatch(/wide view of the place/);
    expect(wide).not.toMatch(/hand or arm of the photographer/);
    const close = planPicture(inp({ shot: "object", intent: "a bank card on a café table" })).prompt;
    expect(close).toMatch(/one thing up close/);
    expect(close).toMatch(/hand or arm of the photographer/);
    expect(planPicture(inp()).prompt).not.toMatch(/^Shot:/m);
  });
});

describe("makeImage", () => {
  const png = Buffer.from("png");
  const ok = (model: string) => ({ bytes: png, mediaType: "image/png", ext: "png", usd: 0.04, estimated: false, model });
  const cfg = () => settings({ models: { image: "a/img", imageFallback: "b/img" } });

  it("falls back to the second model on an ordinary failure", async () => {
    const { ctx, costs } = fakeCtx(makeStore([]), { settings: cfg() });
    const gen = vi.fn(async (_k: any, o: any) => {
      if (o.model === "a/img") throw new Error("503");
      return ok(o.model);
    });
    const r = await makeImage(ctx, "p", { generate: gen as any, beatId: "b1" });
    expect(r.model).toBe("b/img");
    expect(gen).toHaveBeenCalledTimes(2);
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ model: "b/img", beatId: "b1" });
  });

  it("retries both models with a softened prompt after safety rejections, writing it once", async () => {
    const llm = fakeLlm(() => ({ prompt: "a gentle rewrite of the original prompt text" }));
    const { ctx } = fakeCtx(makeStore([]), { settings: cfg(), llm });
    const prompts: string[] = [];
    const gen = vi.fn(async (_k: any, o: any) => {
      prompts.push(`${o.model}:${o.prompt}`);
      if (o.prompt === "original") throw new SafetyRejection("blocked");
      return ok(o.model);
    });
    const r = await makeImage(ctx, "original", { generate: gen as any });
    expect(prompts).toEqual(["a/img:original", "b/img:original", "a/img:a gentle rewrite of the original prompt text"]);
    expect(r.model).toBe("a/img");
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].role).toBe("textCheap");
  });

  it("gives the plain unsafe message when the softened prompt is refused too", async () => {
    const llm = fakeLlm(() => ({ prompt: "still a long enough rewritten prompt" }));
    const { ctx } = fakeCtx(makeStore([]), { settings: cfg(), llm });
    const gen = vi.fn(async () => {
      throw new SafetyRejection("blocked");
    });
    await expect(makeImage(ctx, "original", { generate: gen as any })).rejects.toThrow(UNSAFE_MESSAGE);
    expect(gen).toHaveBeenCalledTimes(4);
    expect(llm.calls).toHaveLength(1);
  });

  it("does not soften when the failure was not a safety rejection", async () => {
    const llm = fakeLlm(() => ({ prompt: "unused rewritten prompt for this test" }));
    const { ctx } = fakeCtx(makeStore([]), { settings: cfg(), llm });
    const gen = vi.fn(async () => {
      throw new Error("timeout");
    });
    await expect(makeImage(ctx, "original", { generate: gen as any })).rejects.toThrow("timeout");
    expect(llm.calls).toHaveLength(0);
  });

  it("uses Codex first when enabled, at no charge, and falls back when it fails", async () => {
    const s = settings({ keys: { openRouter: "k" }, models: { image: "a/img", imageFallback: "b/img" }, codex: { images: true } });
    const { ctx, costs } = fakeCtx(makeStore([]), { settings: s });
    const codex = vi.fn(async () => ({ bytes: png, mediaType: "image/png", ext: "png" }));
    const gen = vi.fn();
    const r = await makeImage(ctx, "p", { generate: gen as any, codex });
    expect(r.engine).toBe("codex");
    expect(gen).not.toHaveBeenCalled();
    expect(costs[0]).toMatchObject({ usd: 0, coveredBy: "codex plan" });

    const bad = vi.fn(async () => {
      throw new Error("not logged in");
    });
    const gen2 = vi.fn(async (_k: any, o: any) => ok(o.model));
    const r2 = await makeImage(ctx, "p", { generate: gen2 as any, codex: bad });
    expect(r2.engine).toBe("openrouter");
    expect(bad).toHaveBeenCalledOnce();
    expect(gen2).toHaveBeenCalledOnce();
  });

  it("does not try Codex a second time after a crash; the scene fails and the queue retries it", async () => {
    const s = settings({ models: { image: "a/img", imageFallback: "b/img" }, codex: { images: true } });
    const { ctx, notes } = fakeCtx(makeStore([]), { settings: s });
    const codex = vi.fn(async () => {
      throw new Error("codex image generation timed out after 210 s");
    });
    const gen = vi.fn();
    await expect(makeImage(ctx, "p", { generate: gen as any, codex })).rejects.toThrow("timed out");
    expect(codex).toHaveBeenCalledOnce();
    expect(gen).not.toHaveBeenCalled();
    expect(notes.join(" ")).not.toMatch(/trying Codex again/);
  });

  it("retries Codex with the softened prompt after a refusal and reuses it for the fallback models", async () => {
    const s = settings({ keys: { openRouter: "k" }, models: { image: "a/img", imageFallback: "b/img" }, codex: { images: true } });
    const llm = fakeLlm(() => ({ prompt: "a gentle rewrite of the original prompt text" }));
    const { ctx } = fakeCtx(makeStore([]), { settings: s, llm });
    const codexPrompts: string[] = [];
    const codex = vi.fn(async (p: string) => {
      codexPrompts.push(p);
      throw new SafetyRejection("refused");
    });
    const prompts: string[] = [];
    const gen = vi.fn(async (_k: any, o: any) => {
      prompts.push(o.prompt);
      if (o.prompt === "original") throw new SafetyRejection("blocked");
      return ok(o.model);
    });
    const r = await makeImage(ctx, "original", { generate: gen as any, codex });
    expect(codexPrompts).toEqual(["original", "a gentle rewrite of the original prompt text"]);
    expect(prompts).toEqual(["original", "original", "a gentle rewrite of the original prompt text"]);
    expect(r.engine).toBe("openrouter");
    expect(llm.calls).toHaveLength(1);
  });

  it("uses only Codex when there is no OpenRouter key and reports its error", async () => {
    const s = settings({ models: { image: "a/img", imageFallback: "b/img" }, codex: { images: true } });
    const { ctx, notes } = fakeCtx(makeStore([]), { settings: s });
    const codex = vi.fn(async () => {
      throw new Error("codex exited with 1: stream disconnected");
    });
    const gen = vi.fn();
    await expect(makeImage(ctx, "p", { generate: gen as any, codex })).rejects.toThrow("stream disconnected");
    expect(codex).toHaveBeenCalledOnce();
    expect(gen).not.toHaveBeenCalled();
    expect(notes.join("\n")).not.toMatch(/OpenRouter|a\/img/);
  });

  it("stops at once on the Codex usage limit, without a retry or a fallback", async () => {
    const { CodexLimitError } = await import("../src/source/codex.js");
    const s = settings({ keys: { openRouter: "k" }, models: { image: "a/img" }, codex: { images: true } });
    const { ctx } = fakeCtx(makeStore([]), { settings: s });
    const codex = vi.fn(async () => {
      throw new CodexLimitError("Codex has hit its ChatGPT plan usage limit");
    });
    const gen = vi.fn();
    await expect(makeImage(ctx, "p", { generate: gen as any, codex })).rejects.toBeInstanceOf(CodexLimitError);
    expect(codex).toHaveBeenCalledOnce();
    expect(gen).not.toHaveBeenCalled();
  });
});

/* ---------- search providers ---------- */

describe("image search parsing", () => {
  it("parses DuckDuckGo i.js results, keeping https only", () => {
    const sample = {
      query: "bread",
      results: [
        { image: "https://upload.example.org/bread.jpg", thumbnail: "https://tse1.mm.bing.net/th?id=1", title: "Fresh bread", width: 2000, height: 1333, url: "https://example.org/page", source: "Bing" },
        { image: "http://insecure.example.org/a.jpg", thumbnail: "https://t/1", title: "no", width: 1, height: 1, url: "http://x" },
        { image: "https://img.example.org/two.png", thumbnail: "http://t/2", title: "Two", width: 900, height: 1200, url: "https://example.org/2" },
      ],
    };
    const c = parseDuckDuckGo(sample);
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({ url: "https://upload.example.org/bread.jpg", thumbnailUrl: "https://tse1.mm.bing.net/th?id=1", width: 2000, height: 1333, source: "ddg", pageUrl: "https://example.org/page" });
    expect(c[1].thumbnailUrl).toBeUndefined();
    expect(parseDuckDuckGo({})).toEqual([]);
  });

  it("extracts the vqd token", () => {
    expect(extractVqd(`<script>nrj('/d.js?q=bread&vqd=4-123456789012345678&kl=wt-wt')</script>`)).toBe("4-123456789012345678");
    expect(extractVqd(`{"vqd":"4-99887766"}`)).toBe("4-99887766");
    expect(extractVqd("<html></html>")).toBeNull();
  });

  it("parses a Wikimedia Commons imageinfo response in search order", () => {
    const sample = {
      batchcomplete: "",
      query: {
        pages: {
          "222": {
            pageid: 222, ns: 6, title: "File:Second.png", index: 2,
            imageinfo: [{ thumburl: "https://upload.wikimedia.org/thumb/second.png", thumbwidth: 1600, thumbheight: 900, url: "https://upload.wikimedia.org/second.png", width: 3000, height: 1700, mime: "image/png", descriptionurl: "https://commons.wikimedia.org/wiki/File:Second.png" }],
          },
          "111": {
            pageid: 111, ns: 6, title: "File:Sourdough loaf.jpg", index: 1,
            imageinfo: [{ url: "https://upload.wikimedia.org/loaf.jpg", width: 1200, height: 800, mime: "image/jpeg", descriptionurl: "https://commons.wikimedia.org/wiki/File:Sourdough_loaf.jpg" }],
          },
          "333": { pageid: 333, ns: 6, title: "File:Clip.ogv", index: 3, imageinfo: [{ url: "https://upload.wikimedia.org/clip.ogv", mime: "video/ogg", width: 640, height: 480 }] },
          "444": { pageid: 444, ns: 6, title: "File:Missing.jpg", index: 4 },
        },
      },
    };
    const c = parseWikimedia(sample);
    expect(c.map((x) => x.title)).toEqual(["Sourdough loaf.jpg", "Second.png"]);
    expect(c[0]).toMatchObject({ url: "https://upload.wikimedia.org/loaf.jpg", width: 1200, height: 800, source: "wikimedia" });
    expect(c[1]).toMatchObject({ url: "https://upload.wikimedia.org/thumb/second.png", width: 1600, height: 900 });
  });

  it("builds the Wikimedia query URL", () => {
    const u = new URL(wikimediaUrl("sourdough bread"));
    expect(u.hostname).toBe("commons.wikimedia.org");
    expect(u.searchParams.get("generator")).toBe("search");
    expect(u.searchParams.get("gsrsearch")).toBe("sourdough bread");
    expect(u.searchParams.get("gsrnamespace")).toBe("6");
    expect(u.searchParams.get("iiurlwidth")).toBe("1600");
  });

  it("parses Serper results", () => {
    const c = parseSerper({ images: [{ title: "t", imageUrl: "https://a/b.jpg", thumbnailUrl: "https://a/t.jpg", imageWidth: 1500, imageHeight: 1000, link: "https://page" }, { imageUrl: "http://no" }] });
    expect(c).toEqual([{ url: "https://a/b.jpg", thumbnailUrl: "https://a/t.jpg", width: 1500, height: 1000, title: "t", source: "serper", pageUrl: "https://page" }]);
  });

  it("filters stock hosts and small pictures", () => {
    expect(isStockHost("https://www.shutterstock.com/x.jpg")).toBe(true);
    expect(isStockHost("https://media.gettyimages.com/x.jpg")).toBe(true);
    expect(isStockHost("https://notshutterstock.com/x.jpg")).toBe(false);
    const list: Candidate[] = [
      { url: "https://a.com/1.jpg", width: 1200, title: "", source: "ddg" },
      { url: "https://a.com/2.jpg", width: 400, title: "", source: "ddg" },
      { url: "https://a.com/3.jpg", title: "", source: "ddg" },
      { url: "https://a.com/4.jpg", width: 2000, title: "", source: "ddg", pageUrl: "https://www.alamy.com/p" },
    ];
    const { kept, stockDropped } = filterCandidates(list);
    expect(kept.map((c) => c.url)).toEqual(["https://a.com/1.jpg", "https://a.com/3.jpg"]);
    expect(stockDropped).toBe(1);
  });

  it("puts upright candidates first for portrait projects", () => {
    const list: Candidate[] = [
      { url: "https://a/w.jpg", width: 1600, height: 900, title: "", source: "ddg" },
      { url: "https://a/t.jpg", width: 900, height: 1600, title: "", source: "ddg" },
    ];
    expect(orderForAspect(list, true).map((c) => c.url)).toEqual(["https://a/t.jpg", "https://a/w.jpg"]);
    expect(orderForAspect(list, false)).toBe(list);
  });
});

/* ---------- yt-dlp ---------- */

describe("yt-dlp arguments", () => {
  it("builds a search call without a shell string", () => {
    const a = searchArgs("how bread is made", 8);
    expect(a).toContain("--dump-json");
    expect(a).toContain("--flat-playlist");
    expect(a[a.length - 1]).toBe("ytsearch8:how bread is made");
    expect(a).toContain("youtube:player_client=default,web_safari");
    expect(a).not.toContain("--cookies");
    expect(searchArgs("x", 3, { cookiesPath: "C:/c.txt" })).toEqual(expect.arrayContaining(["--cookies", "C:/c.txt"]));
  });

  it("formats the section spec with one decimal", () => {
    expect(sectionSpec(12, 20.25)).toBe("*12.0-20.3");
  });

  it("limits the format to mp4 at 1080p or less", () => {
    expect(formatSelector(false)).toContain("[height<=1080]");
    expect(formatSelector(false)).toContain("[ext=mp4]");
    expect(formatSelector(true)).toContain("[width<=1920]");
    expect(formatSelector(false)).not.toContain("height<=1080][width");
  });

  it("builds the section download call", () => {
    const a = sectionArgs({ videoId: "dQw4w9WgXcQ", startS: 10, endS: 18, outTemplate: "/tmp/part.%(ext)s", portrait: false, cookiesPath: "C:/cookies.txt" });
    const at = (flag: string) => a[a.indexOf(flag) + 1];
    expect(at("--download-sections")).toBe("*10.0-18.0");
    expect(a).toContain("--force-keyframes-at-cuts");
    expect(at("-f")).toBe(formatSelector(false));
    expect(at("--cookies")).toBe("C:/cookies.txt");
    expect(at("--merge-output-format")).toBe("mp4");
    expect(a[a.length - 1]).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(a).toContain("--no-playlist");
  });

  it("builds the full download call for the second attempt", () => {
    const a = fullArgs({ videoId: "abcdefghijk", outTemplate: "o.%(ext)s", portrait: true });
    expect(a).not.toContain("--download-sections");
    expect(a[a.indexOf("-f") + 1]).toBe(formatSelector(true));
  });

  it("parses flat-playlist JSON lines", () => {
    const out = [
      JSON.stringify({ id: "dQw4w9WgXcQ", title: "How bread is made", channel: "Baker", duration: 312, view_count: 1000 }),
      "WARNING: something",
      JSON.stringify({ id: "short", title: "bad id" }),
      JSON.stringify({ id: "abcdefghijk", title: "No duration", uploader: "Someone" }),
      "{not json",
    ].join("\n");
    expect(parseSearchOutput(out)).toEqual([
      { id: "dQw4w9WgXcQ", title: "How bread is made", channel: "Baker", duration: 312, views: 1000 },
      { id: "abcdefghijk", title: "No duration", channel: "Someone", duration: 0, views: undefined },
    ]);
  });

  it("detects access errors", () => {
    expect(isAccessError(new Error("ERROR: HTTP Error 403: Forbidden"))).toBe(true);
    expect(isAccessError(new Error("Sign in to confirm you're not a bot"))).toBe(true);
    expect(isAccessError(new Error("Video unavailable"))).toBe(false);
  });

  it("tries with cookies, then without, and reports an access error", async () => {
    const calls: (string | null)[] = [];
    const r = await withCookies("c.txt", undefined, async (c) => {
      calls.push(c);
      if (c) throw new Error("cookies are no longer valid");
      return "ok";
    });
    expect(r).toBe("ok");
    expect(calls).toEqual(["c.txt", null]);

    await expect(
      withCookies("c.txt", undefined, async () => {
        throw new Error("HTTP Error 429");
      }),
    ).rejects.toMatchObject({ name: "YoutubeAccessError", usedCookies: true });
    await expect(
      withCookies(null, undefined, async () => {
        throw new Error("HTTP Error 403");
      }),
    ).rejects.toBeInstanceOf(YoutubeAccessError);
    await expect(withCookies(null, undefined, async () => { throw new Error("unavailable"); })).rejects.toThrow("unavailable");
  });
});

describe("moments", () => {
  const m = (o: Partial<Moment>): Moment => ({ startS: 20, endS: 28, onScreen: "x", confidence: 0.9, clean: true, moving: true, ...o });

  it("keeps clean, moving, non-overlapping moments sorted by start", () => {
    const list = [m({ startS: 40, endS: 48 }), m({ startS: 20, endS: 30 }), m({ startS: 25, endS: 33 }), m({ startS: 60, endS: 68, clean: false }), m({ startS: 80, endS: 88, moving: false })];
    expect(usable(list).map((x) => x.startS)).toEqual([20, 40]);
  });

  it("drops intro, short and negative moments", () => {
    const list = [m({ startS: 3, endS: 12 }), m({ startS: 20, endS: 21 }), m({ startS: -1, endS: 5 }), m({ startS: 30, endS: 38 })];
    // 3 of 4 are not sane and at least 3 came back: the video's timestamps are unusable.
    expect(usable(list)).toEqual([]);
    expect(usable([m({ startS: 3, endS: 12 }), m({ startS: 30, endS: 38 })]).map((x) => x.startS)).toEqual([30]);
  });

  it("treats confidences above 1 as percentages", () => {
    expect(normalizeConfidence([m({ confidence: 90 }), m({ confidence: 0.5 })]).map((x) => x.confidence)).toEqual([0.9, 0.005]);
    expect(normalizeConfidence([m({ confidence: 0.4 })])[0].confidence).toBe(0.4);
  });

  it("computes the download window", () => {
    expect(downloadWindow({ startS: 20, endS: 24 }, 3)).toEqual({ startS: 20, endS: 24 });
    expect(downloadWindow({ startS: 20, endS: 22 }, 6)).toEqual({ startS: 20, endS: 26 });
    expect(downloadWindow({ startS: 20, endS: 60 }, 3)).toEqual({ startS: 20, endS: 32 });
    expect(downloadWindow({ startS: 20, endS: 40 }, 3, 25)).toEqual({ startS: 20, endS: 25 });
  });

  it("finds catalogue moments no other beat uses", () => {
    const catalog = {
      queries: [], subjects: [],
      videos: [{ id: "v1", title: "t", channel: "c", duration: 100, query: "q", moments: [
        { startS: 10, endS: 18, onScreen: "a", confidence: 1, clean: true, moving: true },
        { startS: 30, endS: 38, onScreen: "b", confidence: 1, clean: true, moving: true },
      ] }],
    };
    const other = beat({ ref: { assigned: { videoId: "v1", title: "t", startS: 10.2, endS: 18 } } });
    const self = beat({ ref: { assigned: { videoId: "v1", title: "t", startS: 30, endS: 38 } } });
    const spare = spareMoments(catalog, [other, self], self.id);
    expect(spare.map((x) => x.startS)).toEqual([30]);
  });

  it("sends the video to the transcript model and rejects a reply that never saw it", async () => {
    const llm = fakeLlm(() => ({ moments: [{ startS: 20, endS: 28, onScreen: "dough", confidence: 80, clean: true, moving: true }] }));
    const r = await watchVideo(llm, undefined, "dQw4w9WgXcQ", "task");
    expect(r[0].confidence).toBe(0.8);
    expect(llm.calls[0].role).toBe("transcriptCheap");
    expect(llm.calls[0].extraParts).toEqual([{ type: "video_url", video_url: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } }]);

    const blind: Llm = {
      async object(call: any) {
        return { object: call.schema.parse({ moments: [] }), usage: { model: "m", tokensIn: 300, tokensOut: 1, usd: 0, estimated: false } };
      },
      async text() {
        throw new Error("no");
      },
    };
    await expect(watchVideo(blind, undefined, "dQw4w9WgXcQ", "task")).rejects.toThrow("did not receive the video");
  });
});

/* ---------- motion ---------- */

describe("animatePicture", () => {
  it("sends Muse the local still without hosting or OpenRouter and records an estimated cost", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png", startMs: 0, endMs: 5000 });
    const store = makeStore([b]);
    const host = vi.fn();
    const openrouter = vi.fn();
    const { ctx, costs } = fakeCtx(store, { host, settings: settings({ motionProvider: "muse", muse: { email: "owner@example.com" } }) });
    const muse = vi.fn(async () => ({ bytes: Buffer.from("mp4data"), jobId: "muse1", seconds: 6 }));
    const ok = await animatePicture(ctx, b, store.path(b.assetPath!), {
      runMuseMotion: muse, runVideoJob: openrouter,
      trimFlashFrames: async () => 0, probeDurationMs: async () => 6000,
    });
    expect(ok).toBe(true);
    expect(host).not.toHaveBeenCalled();
    expect(openrouter).not.toHaveBeenCalled();
    expect(muse).toHaveBeenCalledWith(ctx.settings.muse, expect.objectContaining({ stillPath: store.path(b.assetPath!), duration: 5, aspectRatio: "16:9" }));
    expect(costs[0]).toMatchObject({ model: "muse/video", estimated: true });
    expect(costs[0].usd).toBeCloseTo(0.3);
    expect(store.beat(b.id)!.sourceRef).toMatchObject({ motionProvider: "muse", motionModel: "muse/video", clipMs: 6000, stillPath: b.assetPath });
    // Muse also works when no public host exists.
    ctx.host = null;
    expect(await animatePicture(ctx, b, store.path(b.assetPath!), { runMuseMotion: muse, trimFlashFrames: async () => 0, probeDurationMs: async () => 6000 })).toBe(true);
  });

  it("keeps the still after a Muse failure without falling back to a paid provider", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png" });
    const store = makeStore([b]);
    const { ctx, notes, costs } = fakeCtx(store, { settings: settings({ motionProvider: "muse" }) });
    const openrouter = vi.fn();
    expect(await animatePicture(ctx, b, store.path(b.assetPath!), {
      runMuseMotion: async () => { throw new Error("Muse session expired"); }, runVideoJob: openrouter,
    })).toBe(false);
    expect(store.beat(b.id)!.assetPath).toBe(b.assetPath);
    expect(notes.join(" ")).toContain("Muse session expired");
    expect(costs).toHaveLength(0);
    expect(openrouter).not.toHaveBeenCalled();
  });

  it("tries Muse once more when it returns text instead of a video, and saves the error when both tries fail", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png" });
    const store = makeStore([b]);
    const { ctx, notes } = fakeCtx(store, { settings: settings({ motionProvider: "muse", muse: { email: "owner@example.com" } }) });
    const deps = { trimFlashFrames: async () => 0, probeDurationMs: async () => 6000 };
    const noVideo = async () => { throw new Error("Muse returned no MP4 video; the still has been kept."); };
    const flaky = vi.fn().mockImplementationOnce(noVideo).mockResolvedValueOnce({ bytes: Buffer.from("mp4data"), jobId: "m2", seconds: 6 });
    store.updateBeat(b.id, { sourceRef: { motionError: "old failure" } });
    expect(await animatePicture(ctx, b, store.path(b.assetPath!), { ...deps, runMuseMotion: flaky })).toBe(true);
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(notes.join(" ")).toContain("trying once more");
    expect(store.beat(b.id)!.sourceRef.motionError).toBeNull();

    const always = vi.fn(noVideo);
    store.updateBeat(b.id, { assetPath: "media/b.png", sourceRef: { animated: false } });
    expect(await animatePicture(ctx, b, store.path("media/b.png"), { ...deps, runMuseMotion: always })).toBe(false);
    expect(always).toHaveBeenCalledTimes(2);
    expect(store.beat(b.id)!.sourceRef.motionError).toContain("no MP4 video");

    // A setup problem fails the same way again, so it is not retried.
    const setup = vi.fn(async () => { throw new Error("Set muse.email or MUSE_EMAIL to the account used by muse-protocol."); });
    expect(await animatePicture(ctx, b, store.path("media/b.png"), { ...deps, runMuseMotion: setup })).toBe(false);
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it("propagates cancellation without replacing the image", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png" });
    const store = makeStore([b]);
    const { ctx, abort } = fakeCtx(store, { settings: settings({ motionProvider: "muse" }) });
    await expect(animatePicture(ctx, b, store.path(b.assetPath!), {
      runMuseMotion: async () => { abort(); ctx.signal.throwIfAborted(); throw new Error("unreachable"); },
    })).rejects.toBeDefined();
    expect(store.beat(b.id)!.assetPath).toBe(b.assetPath);
  });

  it("keeps the still and says so when there is no file hosting", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png" });
    const store = makeStore([b]);
    const { ctx, notes, costs } = fakeCtx(store, { host: null });
    const runVideoJob = vi.fn();
    const ok = await animatePicture(ctx, b, join(home, "x.png"), { runVideoJob: runVideoJob as any });
    expect(ok).toBe(false);
    expect(runVideoJob).not.toHaveBeenCalled();
    expect(costs).toHaveLength(0);
    expect(notes).toContain("no file hosting set up; keeping the still");
    expect(store.beat(b.id)!.assetPath).toBe("media/b.png");
  });

  it("hosts the still, runs the job, records the cost and points the beat at the clip", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png", startMs: 0, endMs: 5000 });
    const store = makeStore([b]);
    const host = vi.fn(async () => "https://files.example/still.png");
    const { ctx, costs } = fakeCtx(store, { host, settings: settings({ models: { motion: "bytedance/seedance-2.0-fast", motionResolution: "720p" } }) });
    const runVideoJob = vi.fn(async (_key: any, o: any) => ({ bytes: Buffer.from("mp4data"), usd: 0.35, estimated: false, jobId: "job1", model: o.model }));
    const trim = vi.fn(async () => 0);
    const stillAbs = store.path("media/b.png");
    const ok = await animatePicture(ctx, b, stillAbs, { runVideoJob: runVideoJob as any, trimFlashFrames: trim as any, probeDurationMs: async () => 5000 });
    expect(ok).toBe(true);
    expect(host).toHaveBeenCalledOnce();
    const job = runVideoJob.mock.calls[0][1];
    expect(job).toMatchObject({ imageUrl: "https://files.example/still.png", aspectRatio: "16:9", resolution: "720p", model: "bytedance/seedance-2.0-fast" });
    expect(job.prompt).toContain("handheld phone video");
    expect(costs[0]).toMatchObject({ usd: 0.35, beatId: b.id });
    expect(trim).toHaveBeenCalledWith(expect.stringContaining(`${b.id}.mp4`), { head: true, tail: true });
    const after = store.beat(b.id)!;
    expect(after.assetPath).toBe(`media/${b.id}.mp4`);
    expect(after.sourceRef).toMatchObject({ animated: true, jobId: "job1", stillPath: "media/b.png", clipMs: 5000 });
  });

  it("is non-fatal when the job fails", async () => {
    const b = beat({ status: "done", assetPath: "media/b.png" });
    const store = makeStore([b]);
    const { ctx, notes } = fakeCtx(store, { host: async () => "https://h/x.png" });
    const ok = await animatePicture(ctx, b, store.path("media/b.png"), {
      runVideoJob: (async () => {
        throw new Error("model overloaded");
      }) as any,
    });
    expect(ok).toBe(false);
    expect(notes.some((t) => t.includes("could not animate the picture (model overloaded); keeping the still"))).toBe(true);
    expect(store.beat(b.id)!.assetPath).toBe("media/b.png");
  });

  it("keeps the prompt about gentle motion", () => {
    expect(phoneVideoPrompt("pouring coffee")).toContain("pouring coffee");
  });
});

/* ---------- queue and budget guard ---------- */

describe("runSourceQueue", () => {
  it("stops a job at the budget guard, flags the beat and aborts the batch", async () => {
    const beats = [beat(), beat(), beat()];
    const store = makeStore(beats, { budgetUsd: 1 });
    store.addCost({ step: "sourcing", model: "m", usd: 50, tokensIn: 0, tokensOut: 0, estimated: false });
    const sc = fakeStep(store);
    const route = vi.fn(async () => {});
    const r = await runSourceQueue(sc, beats.map((b) => b.id), { route, concurrency: 1 });
    expect(route).not.toHaveBeenCalled();
    expect(r.stopped).toMatch(/Stopped to protect your budget/);
    const first = store.beat(beats[0].id)!;
    expect(first.status).toBe("needs_attention");
    expect(first.error).toMatch(/budget/);
  });

  it("stops the whole batch on the Codex usage limit and says when it resets", async () => {
    const { CodexLimitError } = await import("../src/source/codex.js");
    const beats = [beat(), beat(), beat()];
    const store = makeStore(beats);
    const sc = fakeStep(store);
    const route = vi.fn(async () => {
      throw new CodexLimitError("Codex has hit its ChatGPT plan usage limit (it resets at 8:59 PM).");
    });
    const r = await runSourceQueue(sc, beats.map((b) => b.id), { route, concurrency: 1, retryDelayMs: 0 });
    expect(route).toHaveBeenCalledOnce();
    expect(r.stopped).toMatch(/resets at 8:59 PM/);
  });

  it("runs every job when the budget allows", async () => {
    const beats = [beat(), beat(), beat()];
    const store = makeStore(beats);
    const sc = fakeStep(store);
    const route = vi.fn(async (c: SourceContext, id: string) => void c.store.updateBeat(id, { status: "done", assetPath: "media/x.png" }));
    const r = await runSourceQueue(sc, beats.map((b) => b.id), { route });
    expect(route).toHaveBeenCalledTimes(3);
    expect(r).toEqual({ done: 3, failed: 0, stopped: null });
  });

  it("limits concurrency", async () => {
    const beats = Array.from({ length: 8 }, () => beat());
    const store = makeStore(beats);
    const sc = fakeStep(store);
    let active = 0;
    let peak = 0;
    const route = async (c: SourceContext, id: string) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      c.store.updateBeat(id, { status: "done", assetPath: "media/x.png" });
    };
    await runSourceQueue(sc, beats.map((b) => b.id), { route });
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
  });

  it("retries a failing job twice and leaves it flagged", async () => {
    const b = beat();
    const store = makeStore([b]);
    const sc = fakeStep(store);
    const route = vi.fn(async (c: SourceContext, id: string) => {
      c.store.updateBeat(id, { status: "needs_attention", error: "boom" });
      throw new Error("boom");
    });
    const r = await runSourceQueue(sc, [b.id], { route, retryDelayMs: 1 });
    expect(route).toHaveBeenCalledTimes(3);
    expect(r.failed).toBe(1);
    expect(store.beat(b.id)!.status).toBe("needs_attention");
  });

  it("succeeds on a retry", async () => {
    const b = beat();
    const store = makeStore([b]);
    const sc = fakeStep(store);
    let tries = 0;
    const route = async (c: SourceContext, id: string) => {
      if (++tries < 2) throw new Error("flaky");
      c.store.updateBeat(id, { status: "done", assetPath: "media/x.png" });
    };
    const r = await runSourceQueue(sc, [b.id], { route, retryDelayMs: 1 });
    expect(tries).toBe(2);
    expect(r.done).toBe(1);
  });

  it("the watchdog flags a job that runs too long", async () => {
    const b = beat();
    const store = makeStore([b]);
    const sc = fakeStep(store);
    const route = (c: SourceContext) =>
      new Promise<void>((_res, rej) => c.signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true }));
    const r = await runSourceQueue(sc, [b.id], { route, watchdogMs: 30 });
    const after = store.beat(b.id)!;
    expect(after.status).toBe("needs_attention");
    expect(after.error).toBe(WATCHDOG_MESSAGE);
    expect(r.failed).toBe(1);
  });

  it("the watchdog does not count time spent waiting in line for a shared slot", async () => {
    const b = beat();
    const store = makeStore([b]);
    const sc = fakeStep(store);
    const route = async (c: SourceContext, id: string) => {
      const resume = c.holdWatchdog!();
      await new Promise((r) => setTimeout(r, 80));
      resume();
      expect(c.signal.aborted).toBe(false);
      c.store.updateBeat(id, { status: "done", assetPath: "media/x.png" });
    };
    const r = await runSourceQueue(sc, [b.id], { route, watchdogMs: 40 });
    expect(r.done).toBe(1);
  });

  it("the watchdog runs again once the wait ends", async () => {
    const b = beat();
    const store = makeStore([b]);
    const sc = fakeStep(store);
    const route = async (c: SourceContext) => {
      c.holdWatchdog!()();
      await new Promise<void>((_res, rej) => c.signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true }));
    };
    await runSourceQueue(sc, [b.id], { route, watchdogMs: 30 });
    expect(store.beat(b.id)!.error).toBe(WATCHDOG_MESSAGE);
  });

  it("does nothing for beats that are already done", async () => {
    const b = beat({ status: "done", assetPath: "media/a.png" });
    const store = makeStore([b]);
    const route = vi.fn();
    await runSourceQueue(fakeStep(store), [b.id], { route });
    expect(route).not.toHaveBeenCalled();
  });
});

/* ---------- steps ---------- */

describe("sourcing step helpers", () => {
  it("picks picture beats lacking footage and overlay beats lacking a side picture", () => {
    const list = [
      beat({ kind: "ai_image", status: "done", assetPath: "a.png" }),
      beat({ kind: "yt_clip", status: "done", assetPath: null }),
      beat({ kind: "image_search", status: "needs_attention" }),
      beat({ kind: "avatar" }),
      beat({ kind: "avatar", ref: { overlay: { kind: "ai_image", intent: "x" } } }),
      beat({ kind: "avatar", overlayPath: "media/o.png", ref: { overlay: { kind: "ai_image", intent: "x" } } }),
    ];
    expect(todoBeats(list).map((b) => b.id)).toEqual([list[1].id, list[2].id, list[4].id]);
  });

  it("retries a side picture that failed on an avatar beat already marked done", async () => {
    const b = beat({ kind: "avatar", status: "done", ref: { overlay: { kind: "ai_image", intent: "x" }, sideError: "no side picture could be made" } });
    const store = makeStore([b]);
    const route = vi.fn(async (_c: SourceContext, id: string) => void store.updateBeat(id, { status: "done", overlayPath: "media/o.png" }));
    await runSourcing(fakeStep(store), { route, check: () => ({ ok: true }) as any });
    expect(route).toHaveBeenCalledWith(expect.anything(), b.id);
    expect(store.beat(b.id)!.overlayPath).toBe("media/o.png");
  });

  it("lets the Codex usage limit through a side picture, so the queue stops the batch", async () => {
    const b = beat({ kind: "avatar", ref: { overlay: { kind: "ai_image", intent: "a kettle" } } });
    const { ctx, notes } = fakeCtx(makeStore([b]));
    const make = vi.fn(async () => {
      throw new CodexLimitError("Codex has hit its ChatGPT plan usage limit");
    });
    await expect(sourceSidePicture(ctx, b, "a kettle", 0, { make: make as any })).rejects.toBeInstanceOf(CodexLimitError);
    expect(notes.some((t) => /side picture failed/.test(t))).toBe(false);
    // Any other failure still only skips the side picture.
    await expect(sourceSidePicture(ctx, b, "a kettle", 0, { make: (async () => { throw new Error("boom"); }) as any })).resolves.toBeNull();
  });

  it("makes a split-view side picture upright, and a presenter-view one fill the frame", async () => {
    expect(sideFrame(false, false)).toBe("4:5");
    expect(sideFrame(false, true)).toBe("16:9");
    expect(sideFrame(true, false)).toBe("1:1");
    expect(sideFrame(true, true)).toBe("9:16");
    const split = beat({ kind: "avatar", ref: { overlay: { kind: "ai_image", intent: "a kettle" } } });
    const make = vi.fn(async (_c: unknown, _p: string, _o: { aspectRatio?: string }) => {
      throw new Error("stop here");
    });
    await sourceSidePicture(fakeCtx(makeStore([split])).ctx, split, "a kettle", 0, { make: make as any });
    expect(make.mock.calls[0][2].aspectRatio).toBe("4:5");
    expect(make.mock.calls[0][1]).toMatch(/taller than wide/);
    const presenter = beat({ kind: "avatar", ref: { presenter: true, overlay: { kind: "ai_image", intent: "a kettle" } } });
    await sourceSidePicture(fakeCtx(makeStore([presenter])).ctx, presenter, "a kettle", 0, { make: make as any });
    expect(make.mock.calls[1][2].aspectRatio).toBe("16:9");
  });

  it("retries a failed animation straight away in the lane, and the final pass leaves it alone", async () => {
    const flaky = beat({ ref: { animate: true } });
    const broken = beat({ ref: { animate: true } });
    const store = makeStore([flaky, broken]);
    store.ensureDir("media");
    const uploads: string[][] = [];
    const step = Object.assign(fakeStep(store), {
      settings: settings({ motionProvider: "muse" }),
      preUpload: (rels: (string | null | undefined)[]) => void uploads.push(rels.filter((r): r is string => !!r)),
    });
    const route = vi.fn(async (_c: SourceContext, id: string) => {
      const rel = `media/${id}.png`;
      writeFileSync(store.path(rel), "x");
      store.updateBeat(id, { status: "done", assetPath: rel });
    });
    const tries = new Map<string, number>();
    const animate = vi.fn(async (_c: any, x: Beat) => {
      const n = (tries.get(x.id) ?? 0) + 1;
      tries.set(x.id, n);
      if (x.id === flaky.id && n === 2) {
        store.updateBeat(x.id, { assetPath: `media/${x.id}.mp4`, sourceRef: { animated: true, motionError: undefined } });
        return true;
      }
      store.updateBeat(x.id, { sourceRef: { motionError: "Muse returned no MP4 video" } });
      return false;
    });
    await runSourcing(step, { route, animate, check: () => ({ ok: true }) as any, makeCtx: () => fakeCtx(store).ctx });
    expect(tries.get(flaky.id)).toBe(2);
    expect(tries.get(broken.id)).toBe(2);
    expect(step.notes.filter((t) => /did not animate; trying once more/.test(t))).toHaveLength(2);
    expect(step.notes.some((t) => /scenes did not animate .*trying them once more/.test(t))).toBe(false);
    expect(store.beat(flaky.id)!.sourceRef.animated).toBe(true);
    // Each finished picture and the finished clip went to the background upload.
    expect(uploads.flat()).toEqual(expect.arrayContaining([`media/${flaky.id}.png`, `media/${broken.id}.png`, `media/${flaky.id}.mp4`]));
  });

  it("animates stills in their own lane, so the next picture does not wait on Muse", async () => {
    const a = beat({ ref: { animate: true } });
    const b = beat({ ref: { animate: true } });
    const store = makeStore([a, b]);
    store.ensureDir("media");
    const step = Object.assign(fakeStep(store), { settings: settings({ motionProvider: "muse" }) });
    const events: string[] = [];
    let secondRouted!: () => void;
    const routedB = new Promise<void>((r) => (secondRouted = r));
    const route = vi.fn(async (_c: SourceContext, id: string) => {
      events.push(`picture ${id}`);
      const rel = `media/${id}.png`;
      writeFileSync(store.path(rel), "x");
      store.updateBeat(id, { status: "done", assetPath: rel });
      if (id === b.id) secondRouted();
    });
    const animate = vi.fn(async (_c: any, x: Beat) => {
      // The first clip only finishes once the second picture is made: with one picture slot that proves they overlap.
      if (x.id === a.id) await Promise.race([routedB, new Promise((r) => setTimeout(r, 1000))]);
      events.push(`clip ${x.id}`);
      store.updateBeat(x.id, { assetPath: `media/${x.id}.mp4`, sourceRef: { animated: true } });
      return true;
    });
    await runSourcing(step, { route, animate, concurrency: 1, check: () => ({ ok: true }) as any, makeCtx: () => fakeCtx(store).ctx });
    expect(events.indexOf(`picture ${b.id}`)).toBeLessThan(events.indexOf(`clip ${a.id}`));
    expect(animate).toHaveBeenCalledTimes(2);
    expect(step.notes.some((t) => /did not animate/.test(t))).toBe(false);
  });

  it("tries every failed animation once more at the end and warns about the ones still not moving", async () => {
    const ok = beat({ status: "done", assetPath: "media/ok.png", ref: { animate: true } });
    const stuck = beat({ status: "done", assetPath: "media/stuck.png", ref: { animate: true, motionError: "Muse returned no MP4 video; the still has been kept." } });
    const moving = beat({ status: "done", assetPath: "media/m.mp4", ref: { animate: true, animated: true } });
    const store = makeStore([ok, stuck, moving]);
    store.ensureDir("media");
    for (const b of [ok, stuck, moving]) writeFileSync(store.path(b.assetPath!), "x");
    const step = Object.assign(fakeStep(store), { settings: settings({ motionProvider: "muse" }) });
    const animate = vi.fn(async (_c: any, b: Beat) => {
      if (b.id !== ok.id) return false;
      store.updateBeat(b.id, { assetPath: "media/ok.mp4", sourceRef: { animated: true } });
      return true;
    });
    const route = vi.fn();
    await runSourcing(step, { route, animate, check: () => ({ ok: true }) as any, makeCtx: () => fakeCtx(store).ctx });
    expect(route).not.toHaveBeenCalled();
    expect(animate.mock.calls.map(([, b]) => b.id)).toEqual([ok.id, stuck.id]);
    const warning = step.notes.find((t) => t.startsWith("WARNING"));
    expect(warning).toContain(`1 scenes meant to move are still pictures (scenes ${store.beat(stuck.id)!.idx + 1})`);
    expect(warning).toContain("Muse returned no MP4 video");
  });
});

describe("research helpers", () => {
  it("scales the video budget with runtime", () => {
    expect(maxVideosFor(2)).toBe(6);
    expect(maxVideosFor(5)).toBe(10);
    expect(maxVideosFor(14.9)).toBe(10);
    expect(maxVideosFor(15)).toBe(14);
  });

  it("thins long transcripts to every Nth sentence", () => {
    const s = Array.from({ length: 100 }, (_, i) => ({ text: `${i}`.padStart(300, "x") }));
    const t = transcriptText(s);
    expect(t.length).toBeLessThanOrEqual(12000);
    expect(transcriptText([{ text: "a" }, { text: "b" }])).toBe("a b");
  });

  it("keeps 20 s to 12 min videos, the first query winning per id", () => {
    const v = (id: string, duration: number) => ({ id, title: id, channel: "c", duration });
    const c = collectCandidates([
      { query: "q1", videos: [v("aaaaaaaaaaa", 100), v("bbbbbbbbbbb", 10), v("ccccccccccc", 800)] },
      { query: "q2", videos: [v("aaaaaaaaaaa", 100), v("ddddddddddd", 20), v("eeeeeeeeeee", 720)] },
    ]);
    expect(c.map((x) => [x.id[0], x.query])).toEqual([["a", "q1"], ["d", "q2"], ["e", "q2"]]);
  });

  it("selects round-robin across queries up to the budget", () => {
    const mk = (i: number, q: string) => ({ id: `v${i}`, title: "", channel: "", duration: 60, query: q });
    const cands = [mk(0, "a"), mk(1, "a"), mk(2, "b"), mk(3, "b"), mk(4, "c")];
    const picks = [{ query: "a", index: 0 }, { query: "a", index: 1 }, { query: "b", index: 2 }, { query: "b", index: 3 }, { query: "c", index: 4 }];
    expect(selectVideos(cands, picks, ["a", "b", "c"], 10).map((x) => x.id)).toEqual(["v0", "v2", "v4", "v1", "v3"]);
    expect(selectVideos(cands, picks, ["a", "b", "c"], 4).map((x) => x.id)).toEqual(["v0", "v2", "v4", "v1"]);
    // budget floor of 2
    expect(selectVideos(cands, picks, ["a"], 10).map((x) => x.id)).toEqual(["v0", "v1"]);
  });
});

void z;
void writeFileSync;

describe("codex refusal detection", () => {
  it("spots the image tool's moderation block and the model's refused reply", async () => {
    const { isCodexRefusal } = await import("../src/source/codex.js");
    expect(isCodexRefusal('ERROR codex_core::tools::router: error=image generation failed: http 400 Bad Request: "code": "moderation_blocked"')).toBe(true);
    expect(isCodexRefusal('{"type":"item.completed","item":{"type":"agent_message","text":"refused"}}')).toBe(true);
    expect(isCodexRefusal('{"type":"item.completed","item":{"type":"agent_message","text":"done"}}')).toBe(false);
  });

  it("reads the usage limit and its reset time", async () => {
    const { codexUsageLimit } = await import("../src/source/codex.js");
    const line = `{"type":"error","message":"You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at 8:59 PM."}`;
    expect(codexUsageLimit(line)).toBe("Codex has hit its ChatGPT plan usage limit (it resets at 8:59 PM). Run the failed scenes again after that.");
    expect(codexUsageLimit("ERROR: You’ve hit your usage limit.")).toMatch(/^Codex has hit its ChatGPT plan usage limit. /);
    expect(codexUsageLimit('{"type":"item.completed","item":{"text":"done"}}')).toBeNull();
  });

  it("drops the MCP worker's shutdown lines from the error it shows", async () => {
    const { lastLines } = await import("../src/source/codex.js");
    const err = "ERROR codex_core: stream error: 503 Service Unavailable\n2026-11-06 rmcp::transport::worker quit\nrmcp::transport::worker quit with error\n";
    expect(lastLines(err)).toBe("ERROR codex_core: stream error: 503 Service Unavailable");
  });
});

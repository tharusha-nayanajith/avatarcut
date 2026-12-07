import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { Beat, Sentence, Timing } from "../src/core/types.js";
import { LEAD_IN_MAX_MS } from "../src/avatar/takes.js";
import {
  PACK_GAP_MS,
  PACK_SAFETY_MS,
  clipTolerance,
  cutPointsFor,
  packSegments,
  pieceWindow,
  piecesOf,
  planPacks,
  planSegments,
  type Segment,
} from "../src/avatar/packs.js";

let n = 0;
function beat(startMs: number, endMs: number, o: Partial<Beat> = {}): Beat {
  const idx = n++;
  return {
    id: `b${idx}`,
    idx,
    startMs,
    endMs,
    text: "",
    intent: "",
    kind: "avatar",
    needsFace: 1,
    avatarLocked: false,
    styleId: null,
    settingId: null,
    shotPath: null,
    overlayPath: null,
    sourceType: null,
    sourceRef: {},
    assetPath: null,
    status: "pending",
    error: null,
    createdAt: "",
    updatedAt: "",
    ...o,
  };
}

/** Sentences of `sentMs` with words every 500 ms (100 ms gaps) and a 300 ms pause between sentences. */
function timingOf(totalMs: number, sentMs = 6_000): Timing {
  const sentences: Sentence[] = [];
  let w = 0;
  for (let t = 0, i = 0; t < totalMs; t += sentMs + 300, i++) {
    const end = Math.min(totalMs, t + sentMs);
    const words = [];
    for (let s = t; s + 400 <= end; s += 500) words.push({ idx: w++, text: `w${w}`, startMs: s, endMs: s + 400 });
    sentences.push({ idx: i, text: "", startMs: t, endMs: end, words });
  }
  return { sentences, durationMs: totalMs };
}

describe("planSegments", () => {
  it("joins adjacent avatar beats of one shape and splits at other beats", () => {
    n = 0;
    const beats = [beat(0, 4000), beat(4000, 9000), beat(9000, 12000, { kind: "ai_image" }), beat(15000, 20000)];
    const segs = planSegments(beats, { projectAspect: "16:9", voiceMs: 20000 });
    expect(segs.map((s) => s.beatIds)).toEqual([["b0", "b1"], ["b3"]]);
    expect(segs[0]).toMatchObject({ fromMs: 0, toMs: 9000, aspect: "16:9" });
    // lead-in through the silence before, at most LEAD_IN_MAX_MS
    expect(segs[1].fromMs).toBe(15000 - LEAD_IN_MAX_MS);
  });

  it("never leads in before the previous beat's end and caps at the voice length", () => {
    n = 0;
    const beats = [beat(0, 5000, { kind: "ai_image" }), beat(5600, 10_400)];
    const [seg] = planSegments(beats, { projectAspect: "16:9", voiceMs: 10_000 });
    expect(seg.fromMs).toBe(5000);
    expect(seg.toMs).toBe(10_000);
  });

  it("has no length cap and skips beats that already have a clip", () => {
    n = 0;
    const beats = [beat(0, 90_000), beat(90_000, 200_000), beat(200_000, 210_000)];
    const segs = planSegments(beats, { projectAspect: "16:9", hasClip: (b) => b.id === "b2" });
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ fromMs: 0, toMs: 200_000 });
  });

  it("keeps 9:16 presenters with overlays as their own 16:9 segment", () => {
    n = 0;
    const beats = [beat(0, 5000), beat(5000, 10000, { overlayPath: "x.png" }), beat(10000, 15000)];
    const segs = planSegments(beats, { projectAspect: "9:16" });
    expect(segs.map((s) => s.aspect)).toEqual(["9:16", "16:9", "9:16"]);
  });
});

describe("packSegments", () => {
  const packMs = 60_000;

  it("cuts 3.5 minutes of presenter into four packs under a minute, joined back in order", () => {
    n = 0;
    const beats = [beat(0, 70_000), beat(70_000, 80_000, { kind: "ai_image" }), beat(80_000, 230_000)];
    const timing = timingOf(230_000);
    const plan = planPacks(beats, timing, { projectAspect: "16:9", voiceMs: 230_000, packMs });
    const total = plan.segments.reduce((s, x) => s + x.toMs - x.fromMs, 0);
    expect(total).toBeGreaterThan(210_000);
    expect(plan.packs).toHaveLength(4);
    expect(plan.packs.map((p) => p.id)).toEqual(["pack-01", "pack-02", "pack-03", "pack-04"]);
    for (const p of plan.packs) {
      expect(p.durationMs).toBeLessThanOrEqual(packMs - PACK_SAFETY_MS);
      // pieces sit back to back with the gap between them
      p.pieces.forEach((x, i) => {
        if (i === 0) expect(x.atMs).toBe(0);
        else expect(x.atMs).toBe(p.pieces[i - 1].atMs + (p.pieces[i - 1].toMs - p.pieces[i - 1].fromMs) + PACK_GAP_MS);
      });
      const last = p.pieces[p.pieces.length - 1];
      expect(p.durationMs).toBe(last.atMs + last.toMs - last.fromMs);
    }
    // every segment is covered exactly, with no holes or overlaps
    for (const seg of plan.segments) {
      const pieces = piecesOf(seg.id, plan.packs).map((x) => x.piece);
      expect(pieces[0].fromMs).toBe(seg.fromMs);
      expect(pieces[pieces.length - 1].toMs).toBe(seg.toMs);
      for (let i = 1; i < pieces.length; i++) expect(pieces[i].fromMs).toBe(pieces[i - 1].toMs);
    }
  });

  it("splits only at pauses", () => {
    n = 0;
    const beats = [beat(0, 150_000)];
    const timing = timingOf(150_000);
    const plan = planPacks(beats, timing, { projectAspect: "16:9", voiceMs: 150_000, packMs });
    const cuts = cutPointsFor(plan.segments[0], beats, timing);
    const allowed = new Set([...cuts.strong, ...cuts.weak]);
    const inner = piecesOf(plan.segments[0].id, plan.packs).slice(1).map((x) => x.piece.fromMs);
    expect(inner.length).toBeGreaterThan(0);
    for (const t of inner) expect(allowed.has(t)).toBe(true);
    // between sentences, not mid-sentence, when one is near the end of the room
    for (const t of inner) expect(cuts.strong).toContain(t);
  });

  it("puts short segments in one pack and keeps shapes apart", () => {
    const segs: Segment[] = [
      { id: "a", beatIds: ["a"], fromMs: 0, toMs: 10_000, aspect: "9:16" },
      { id: "b", beatIds: ["b"], fromMs: 20_000, toMs: 30_000, aspect: "16:9" },
      { id: "c", beatIds: ["c"], fromMs: 40_000, toMs: 50_000, aspect: "9:16" },
    ];
    const packs = packSegments(segs, new Map(), { packMs });
    expect(packs).toHaveLength(2);
    const tall = packs.find((p) => p.aspect === "9:16")!;
    expect(tall.pieces.map((p) => p.segmentId)).toEqual(["a", "c"]);
    expect(tall.durationMs).toBe(20_000 + PACK_GAP_MS);
  });

  it("cuts at the end of the room when a segment has no pause at all", () => {
    const seg: Segment = { id: "a", beatIds: ["a"], fromMs: 0, toMs: 100_000, aspect: "16:9" };
    const packs = packSegments([seg], new Map(), { packMs });
    expect(packs).toHaveLength(2);
    expect(packs[0].durationMs).toBe(packMs - PACK_SAFETY_MS);
    expect(packs[1].pieces[0].fromMs).toBe(packMs - PACK_SAFETY_MS);
  });
});

describe("pieceWindow", () => {
  it("scales a piece into a clip a little longer than its pack", () => {
    const w = pieceWindow({ segmentId: "a", fromMs: 1000, toMs: 11_000, atMs: 20_000 }, 40_000, 40_400);
    expect(w).toEqual({ startMs: 20_200, durationMs: 10_100 });
  });
  it("never reads past the end of the clip", () => {
    const w = pieceWindow({ segmentId: "a", fromMs: 0, toMs: 10_000, atMs: 30_000 }, 40_000, 39_000);
    expect(w.startMs + w.durationMs).toBeLessThanOrEqual(39_000);
  });
  it("allows 1.5 s or 5% of difference", () => {
    expect(clipTolerance(10_000)).toBe(1_500);
    expect(clipTolerance(60_000)).toBe(3_000);
  });
});

describe("manual packs with ffmpeg", () => {
  const have = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
  const home = mkdtempSync(join(tmpdir(), "avatarcut-packs-"));
  const prevHome = process.env.AVATARCUT_HOME;
  beforeAll(() => void (process.env.AVATARCUT_HOME = home));
  afterAll(() => {
    if (prevHome == null) delete process.env.AVATARCUT_HOME;
    else process.env.AVATARCUT_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  const durationMs = (f: string) =>
    Math.round(Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).stdout.toString()) * 1000);

  it.skipIf(!have)("writes packs, takes the videos back and cuts one clip per segment", async () => {
    const { ProjectStore } = await import("../src/core/store.js");
    const { SettingsSchema } = await import("../src/core/settings.js");
    const { LAYOUT } = await import("../src/core/paths.js");
    const { buildPacks, importPackClip, manualWaiting, packStatus } = await import("../src/avatar/manual.js");

    const settings = SettingsSchema.parse({ defaults: { avatarMode: "manual" }, heygen: { packSeconds: 10 } });
    const store = ProjectStore.create({
      title: "t", titleImplicit: false, script: "", characterId: "c", aspect: "16:9",
      footageSearch: false, textOnScreen: false, approved: true,
    });
    mkdirSync(store.path("audio"), { recursive: true });
    const voice = store.path(LAYOUT.voice);
    expect(spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=220:duration=20", "-ac", "1", "-ar", "44100", voice]).status).toBe(0);
    n = 0;
    store.saveBeats([beat(0, 6000), beat(6000, 9000, { kind: "ai_image" }), beat(9000, 20000)]);
    store.saveTiming(timingOf(20_000, 4_000));

    const built = await buildPacks(store, settings);
    expect(built?.fresh).toBe(true);
    const packs = built!.manifest.packs;
    expect(packs.length).toBeGreaterThanOrEqual(2);
    for (const p of packs) {
      expect(p.durationMs).toBeLessThanOrEqual(10_000 - PACK_SAFETY_MS);
      expect(Math.abs(durationMs(store.path(p.audio)) - p.durationMs)).toBeLessThan(150);
    }
    expect(manualWaiting(store, settings)).toEqual(packs.map((p) => p.id));
    // unchanged beats keep the same packs
    expect((await buildPacks(store, settings))?.fresh).toBe(false);

    await expect(importPackClip(store, packs[0].id, voice)).rejects.toThrow(/video/);
    for (const p of packs) {
      const clip = join(home, `${p.id}.mp4`);
      const sec = (p.durationMs / 1000 + 0.1).toFixed(3);
      const r = spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", `testsrc=size=320x180:rate=30:duration=${sec}`, "-f", "lavfi", "-i", `sine=duration=${sec}`, "-shortest", "-pix_fmt", "yuv420p", clip]);
      expect(r.status).toBe(0);
      await importPackClip(store, p.id, clip);
    }
    expect(manualWaiting(store, settings)).toEqual([]);
    expect(packStatus(store, settings)?.waiting).toEqual([]);

    const presenters = store.beats().filter((b) => b.kind === "avatar");
    for (const b of presenters) {
      expect(b.sourceType).toBe("avatar");
      expect(existsSync(store.path(b.assetPath!))).toBe(true);
    }
    const seg = built!.manifest.segments.find((s) => s.beatIds.includes("b2"))!;
    const clipMs = durationMs(store.path(store.beat("b2")!.assetPath!));
    expect(Math.abs(clipMs - (seg.toMs - seg.fromMs))).toBeLessThan(150);
    expect(store.beat("b2")!.sourceRef.clipOffsetMs).toBe(9000 - seg.fromMs);
    // packs stay put after the clips are cut
    expect((await buildPacks(store, settings))?.fresh).toBe(false);
  }, 120_000);
});

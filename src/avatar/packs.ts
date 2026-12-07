// Manual avatar packs: the avatar beats' narration cut out and joined into audio files of up to a minute, for
// making the presenter by hand in HeyGen (free plan). The returned videos are cut back into one clip per segment.
// Pure: no file or network access, so every rule is unit-tested.
import { createHash } from "node:crypto";
import type { Aspect, Beat, Timing } from "../core/types.js";
import { LEAD_IN_MAX_MS, MIN_CLIP_MS, clipAspectFor, eligibleBeats } from "./takes.js";

/** Silence between two pieces inside a pack; cut out again when the returned clip is split. */
export const PACK_GAP_MS = 500;
/** Keeps a pack a little under the limit, so a "60 s" pack is never 60.0x s after encoding. */
export const PACK_SAFETY_MS = 200;
/** No piece shorter than this is made by splitting (lip sync needs a little run-up). */
export const MIN_PIECE_MS = 2_000;
/** A pause between sentences or scenes this close to the end of the room is preferred over a word gap. */
export const STRONG_WINDOW_MS = 15_000;
/** Only split mid-sentence to fill a pack that already has pieces when at least this much room is left. */
export const FILL_MIN_MS = 10_000;
/** A gap between two words at least this long counts as a pause. */
export const WORD_GAP_MS = 80;

/** A run of adjacent avatar beats: one clip in the render. */
export interface Segment {
  /** First beat id; names the assembled clip `avatar/<id>.mp4`. */
  id: string;
  beatIds: string[];
  /** Narration slice, with lead-in; `toMs` is capped at the voice length. */
  fromMs: number;
  toMs: number;
  aspect: Aspect;
}

/** One slice of a segment placed in a pack. */
export interface Piece {
  segmentId: string;
  /** Slice of the narration. */
  fromMs: number;
  toMs: number;
  /** Where the slice starts inside the pack audio. */
  atMs: number;
}

export interface Pack {
  /** pack-01, pack-02, ... */
  id: string;
  aspect: Aspect;
  durationMs: number;
  pieces: Piece[];
}

export interface PackPlan {
  segments: Segment[];
  packs: Pack[];
  /** Changes whenever the segments or the pack layout change; a saved manifest with another signature is stale. */
  signature: string;
}

export interface SegmentOptions {
  projectAspect: Aspect;
  voiceMs?: number;
  hasClip?: (b: Beat) => boolean;
}

/** Group adjacent avatar beats of the same clip shape into segments. Unlike takes, a segment has no length cap. */
export function planSegments(allBeats: Beat[], opts: SegmentOptions): Segment[] {
  const beats = [...allBeats].sort((a, b) => a.idx - b.idx);
  const position = new Map(beats.map((b, i) => [b.id, i]));
  const groups: { beats: Beat[]; aspect: Aspect }[] = [];
  for (const b of eligibleBeats(beats, opts)) {
    const aspect = clipAspectFor(b, opts.projectAspect);
    const cur = groups[groups.length - 1];
    const last = cur?.beats[cur.beats.length - 1];
    if (cur && last && cur.aspect === aspect && position.get(b.id)! === position.get(last.id)! + 1) cur.beats.push(b);
    else groups.push({ beats: [b], aspect });
  }
  return groups.map(({ beats: group, aspect }) => {
    const first = group[0];
    const last = group[group.length - 1];
    const prev = beats[position.get(first.id)! - 1];
    const prevEnd = prev ? prev.endMs : 0;
    const fromMs = Math.min(first.startMs, Math.max(prevEnd, first.startMs - LEAD_IN_MAX_MS, 0));
    let toMs = Math.max(last.endMs, fromMs + MIN_CLIP_MS);
    if (opts.voiceMs && opts.voiceMs > 0) toMs = Math.min(toMs, opts.voiceMs);
    return { id: first.id, beatIds: group.map((x) => x.id), fromMs, toMs, aspect };
  });
}

export interface CutPoints {
  /** Scene boundaries and pauses between phrases: the best places to split. */
  strong: number[];
  /** Pauses between words. */
  weak: number[];
}

/** Places inside a segment where the narration can be split. */
export function cutPointsFor(seg: Segment, beats: Beat[], timing: Timing | null): CutPoints {
  const inside = (t: number) => t > seg.fromMs && t < seg.toMs;
  const strong = new Set<number>();
  const byId = new Map(beats.map((b) => [b.id, b]));
  for (const id of seg.beatIds.slice(1)) {
    const b = byId.get(id);
    if (b && inside(b.startMs)) strong.add(b.startMs);
  }
  const sentences = timing?.sentences ?? [];
  for (let i = 0; i + 1 < sentences.length; i++) {
    const t = Math.round((sentences[i].endMs + sentences[i + 1].startMs) / 2);
    if (inside(t)) strong.add(t);
  }
  const words = sentences.flatMap((s) => s.words);
  const weak = new Set<number>();
  for (let i = 0; i + 1 < words.length; i++) {
    if (words[i + 1].startMs - words[i].endMs < WORD_GAP_MS) continue;
    const t = Math.round((words[i].endMs + words[i + 1].startMs) / 2);
    if (inside(t) && !strong.has(t)) weak.add(t);
  }
  const sort = (s: Set<number>) => [...s].sort((a, b) => a - b);
  return { strong: sort(strong), weak: sort(weak) };
}

export interface PackOptions {
  /** Longest pack, in ms (the HeyGen limit). */
  packMs: number;
  gapMs?: number;
}

const latestIn = (points: number[], lo: number, hi: number): number | null => {
  let best: number | null = null;
  for (const p of points) if (p >= lo && p <= hi) best = p;
  return best;
};

/**
 * Fill packs in narration order, one clip shape per pack. A segment that does not fit the room left is split at a
 * pause (a scene or phrase boundary near the end of the room first, a gap between words next), and the rest goes on
 * in the next pack, so packs come close to the limit.
 */
export function packSegments(segments: Segment[], cuts: Map<string, CutPoints>, opts: PackOptions): Pack[] {
  const gap = opts.gapMs ?? PACK_GAP_MS;
  const cap = Math.max(MIN_PIECE_MS * 2, opts.packMs - PACK_SAFETY_MS);
  const packs: Pack[] = [];
  const aspects = [...new Set(segments.map((s) => s.aspect))];

  for (const aspect of aspects) {
    let cur: Pack | null = null;
    const open = (): Pack => {
      cur = { id: "", aspect, durationMs: 0, pieces: [] };
      packs.push(cur);
      return cur;
    };
    const place = (p: Pack, seg: Segment, fromMs: number, toMs: number) => {
      const atMs = p.pieces.length ? p.durationMs + gap : 0;
      p.pieces.push({ segmentId: seg.id, fromMs, toMs, atMs });
      p.durationMs = atMs + (toMs - fromMs);
    };

    for (const seg of segments.filter((s) => s.aspect === aspect)) {
      const points = cuts.get(seg.id) ?? { strong: [], weak: [] };
      let from = seg.fromMs;
      while (from < seg.toMs) {
        const pack: Pack = cur ?? open();
        const used = pack.pieces.length ? pack.durationMs + gap : 0;
        const room = cap - used;
        const rest = seg.toMs - from;
        if (rest <= room) {
          place(pack, seg, from, seg.toMs);
          break;
        }
        const empty = pack.pieces.length === 0;
        if (room < MIN_PIECE_MS) {
          open();
          continue;
        }
        // a cut leaves at least MIN_PIECE_MS on both sides
        const lo = from + MIN_PIECE_MS;
        const hi = Math.min(from + room, seg.toMs - MIN_PIECE_MS);
        const strong = hi >= lo ? latestIn(points.strong, lo, hi) : null;
        const weak = hi >= lo ? latestIn(points.weak, lo, hi) : null;
        let cut: number | null = null;
        if (strong != null && strong >= from + room - STRONG_WINDOW_MS) cut = strong;
        else if (weak != null && (empty || room >= FILL_MIN_MS)) cut = weak;
        else if (strong != null) cut = strong;
        else if (empty) cut = hi >= lo ? hi : from + room; // no pause at all: cut where the room ends
        if (cut == null) {
          open();
          continue;
        }
        place(pack, seg, from, cut);
        from = cut;
        open();
      }
    }
  }

  const used = packs.filter((p) => p.pieces.length);
  used.forEach((p, i) => (p.id = `pack-${String(i + 1).padStart(2, "0")}`));
  return used;
}

export function planPacks(beats: Beat[], timing: Timing | null, opts: SegmentOptions & PackOptions): PackPlan {
  const segments = planSegments(beats, opts);
  const cuts = new Map(segments.map((s) => [s.id, cutPointsFor(s, beats, timing)]));
  const packs = packSegments(segments, cuts, opts);
  const signature = createHash("sha1")
    .update(JSON.stringify({ segments, packs, gap: opts.gapMs ?? PACK_GAP_MS }))
    .digest("hex")
    .slice(0, 16);
  return { segments, packs, signature };
}

/** The pieces of one segment, in narration order. */
export function piecesOf(segmentId: string, packs: Pack[]): { pack: Pack; piece: Piece }[] {
  return packs
    .flatMap((pack) => pack.pieces.filter((piece) => piece.segmentId === segmentId).map((piece) => ({ pack, piece })))
    .sort((a, b) => a.piece.fromMs - b.piece.fromMs);
}

/** Largest difference between a returned clip and its pack before the clip is refused as the wrong file. */
export const clipTolerance = (packMs: number) => Math.max(1_500, packMs * 0.05);

/**
 * Where a piece sits in the returned clip. HeyGen keeps the audio length, give or take a few frames; any small
 * difference is spread over the clip by scaling.
 */
export function pieceWindow(piece: Piece, packMs: number, clipMs: number): { startMs: number; durationMs: number } {
  const k = packMs > 0 && clipMs > 0 ? clipMs / packMs : 1;
  const startMs = Math.max(0, Math.round(piece.atMs * k));
  const durationMs = Math.max(1, Math.min(Math.round((piece.toMs - piece.fromMs) * k), clipMs - startMs));
  return { startMs, durationMs };
}

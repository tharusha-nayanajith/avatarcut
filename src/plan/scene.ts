// The planner's working scene: richer than a persisted Beat, and phrase-indexed. Converted to Beat rows at the end.
import type { BeatKind, Move, Pace, PictureKind, PlugStyle, Shot, Side } from "../core/types.js";

export interface PhraseLite {
  idx: number;
  text: string;
  startMs: number;
  endMs: number;
  words?: { text: string; startMs: number; endMs: number }[];
}

export interface Range {
  fromIdx: number;
  toIdx: number;
}

export interface Scene {
  fromIdx: number;
  toIdx: number;
  startMs: number;
  endMs: number;
  text: string;
  intent: string;
  /** The planner's visual kind; kept when the scene becomes avatar. */
  pictureKind: PictureKind;
  /** Final kind. Equals pictureKind until allocation turns the scene into avatar. */
  kind: BeatKind;
  needsFace: number;
  avatarLocked: boolean;
  showsSpeaker?: boolean;
  /** Planner keys (1-based) of linked people; converted to ids on save. */
  people?: number[];
  hookCutaway?: boolean;
  plugStyle?: PlugStyle;
  searchQuery?: string | null;
  footageKey?: number | null;
  /** Could be animated. */
  motion?: boolean;
  /** Will be animated. */
  animate?: boolean;
  overlayIntents?: string[];
  overlayFootageKey?: number | null;
  speakerSide?: "left" | "right";
  presenter?: boolean;
  side?: Side;
  shot?: Shot;
  move?: Move;
  pace?: Pace;
  chapter?: string | null;
  caption?: string | null;
  webLook?: { ground: "white" | "dark"; move: "wiggle" | "in" | "out" };
  gesture?: string | null;
  emphasis?: boolean;
  settingId?: string | null;
  review?: { do: string; why: string };
}

export const durMs = (s: Pick<Scene, "startMs" | "endMs">): number => s.endMs - s.startMs;
export const durS = (s: Pick<Scene, "startMs" | "endMs">): number => (s.endMs - s.startMs) / 1000;

export function overlaps(s: Pick<Scene, "fromIdx" | "toIdx">, r: Range): boolean {
  return s.fromIdx <= r.toIdx && s.toIdx >= r.fromIdx;
}
export const overlapsAny = (s: Pick<Scene, "fromIdx" | "toIdx">, rs: Range[]): boolean => rs.some((r) => overlaps(s, r));

/** A 1-4 s picture inside the hook. */
export function isHookCutaway(s: Scene): boolean {
  return !!s.hookCutaway && s.startMs >= 1200 && durMs(s) <= 5000;
}

/** Lookup by phrase idx; idx values need not start at zero. */
export function phraseMap(phrases: PhraseLite[]): Map<number, PhraseLite> {
  return new Map(phrases.map((p) => [p.idx, p]));
}

/** Set the phrase range of a scene and recompute its times and text from the phrases. */
export function withRange<T extends Scene>(s: T, fromIdx: number, toIdx: number, pm: Map<number, PhraseLite>): T {
  const first = pm.get(fromIdx);
  const last = pm.get(toIdx);
  const parts: string[] = [];
  for (let i = fromIdx; i <= toIdx; i++) {
    const p = pm.get(i);
    if (p) parts.push(p.text);
  }
  return {
    ...s,
    fromIdx,
    toIdx,
    startMs: first ? first.startMs : s.startMs,
    endMs: last ? last.endMs : s.endMs,
    text: parts.length ? parts.join(" ") : s.text,
  };
}

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

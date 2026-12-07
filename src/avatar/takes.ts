// Take planning: which avatar beats share one generated clip, and which slice of the narration each clip speaks.
// Pure: no file or network access, so every rule is unit-tested.
import type { Aspect, Beat } from "../core/types.js";

export const MAX_TAKE_MS = 30_000;
export const GESTURE_TAKE_MS = 15_000;
export const LEAD_IN_MAX_MS = 1_500;
export const MIN_CLIP_MS = 1_000;

export interface Take {
  /** First beat id; names the files `<id>.mp4` and `<id>.voice.mp3`. */
  id: string;
  beatIds: string[];
  /** First beat start and last beat end. */
  startMs: number;
  endMs: number;
  /** Audio slice, with lead-in; `toMs` is capped at the voice length. */
  fromMs: number;
  toMs: number;
  seconds: number;
  settingId: string | null;
  styleId: string | null;
  aspect: Aspect;
  /** Gesture briefs of the beats in the take, joined; null when none. */
  gesture: string | null;
}

export interface PlanOptions {
  projectAspect: Aspect;
  /** Length of audio/voice.mp3; 0 or undefined means unknown (no cap). */
  voiceMs?: number;
  /** Override the 30 s cap, for engines that make shorter clips. Never raised above MAX_TAKE_MS. */
  maxTakeMs?: number;
  /** Beats that already have a clip. */
  hasClip?: (b: Beat) => boolean;
}

export const isPosterPlug = (b: Beat): boolean => b.sourceRef.plug === true && b.sourceRef.plugStyle === "poster";

/** Clip aspect for one beat (see spec A2): a stacked split in a portrait project is shot wide and cropped later. */
export function clipAspectFor(b: Beat, projectAspect: Aspect): Aspect {
  const hasOverlay = !!b.overlayPath || !!b.sourceRef.overlay;
  if (projectAspect === "9:16" && hasOverlay && !b.sourceRef.presenter) return "16:9";
  return projectAspect;
}

/** Beats the avatar step has to produce a clip for. */
export function eligibleBeats(beats: Beat[], opts: Pick<PlanOptions, "hasClip">): Beat[] {
  return beats.filter(
    (b) => b.kind === "avatar" && !isPosterPlug(b) && !b.sourceRef.clipSkipped && !(opts.hasClip?.(b) ?? false),
  );
}

export function planTakes(allBeats: Beat[], opts: PlanOptions): Take[] {
  const beats = [...allBeats].sort((a, b) => a.idx - b.idx);
  const position = new Map(beats.map((b, i) => [b.id, i]));
  const maxSpan = Math.min(MAX_TAKE_MS, opts.maxTakeMs ?? MAX_TAKE_MS);
  const gestureSpan = Math.min(GESTURE_TAKE_MS, maxSpan);
  const takes: { beats: Beat[]; aspect: Aspect }[] = [];

  for (const b of eligibleBeats(beats, opts)) {
    const aspect = clipAspectFor(b, opts.projectAspect);
    const cur = takes[takes.length - 1];
    if (cur) {
      const first = cur.beats[0];
      const last = cur.beats[cur.beats.length - 1];
      const adjacent = position.get(b.id)! === position.get(last.id)! + 1;
      const same = first.settingId === b.settingId && first.styleId === b.styleId && cur.aspect === aspect;
      const gesture = cur.beats.some((x) => !!x.sourceRef.gesture) || !!b.sourceRef.gesture;
      const limit = gesture ? gestureSpan : maxSpan;
      if (adjacent && same && b.endMs - first.startMs <= limit) {
        cur.beats.push(b);
        continue;
      }
    }
    takes.push({ beats: [b], aspect });
  }

  return takes.map(({ beats: group, aspect }) => {
    const first = group[0];
    const last = group[group.length - 1];
    const prev = beats[position.get(first.id)! - 1];
    const prevEnd = prev ? prev.endMs : 0;
    const fromMs = Math.min(first.startMs, Math.max(prevEnd, first.startMs - LEAD_IN_MAX_MS, 0));
    let toMs = Math.max(last.endMs, fromMs + MIN_CLIP_MS);
    if (opts.voiceMs && opts.voiceMs > 0) toMs = Math.min(toMs, opts.voiceMs);
    const gestures = group.map((x) => x.sourceRef.gesture).filter((g): g is string => !!g && g.trim().length > 0);
    return {
      id: first.id,
      beatIds: group.map((x) => x.id),
      startMs: first.startMs,
      endMs: last.endMs,
      fromMs,
      toMs,
      seconds: Math.max(0, (toMs - fromMs) / 1000),
      settingId: first.settingId,
      styleId: first.styleId,
      aspect,
      gesture: gestures.length ? gestures.join("; ") : null,
    };
  });
}

/** Split a take's cost across its beats by beat duration. Shares add up to the total (the last share absorbs rounding). */
export function splitProRata(total: number, beats: { id: string; startMs: number; endMs: number }[], digits = 6): Map<string, number> {
  const weights = beats.map((b) => Math.max(1, b.endMs - b.startMs));
  const sum = weights.reduce((a, b) => a + b, 0);
  const f = 10 ** digits;
  const out = new Map<string, number>();
  let given = 0;
  beats.forEach((b, i) => {
    const share = i === beats.length - 1 ? Math.round((total - given) * f) / f : Math.round(((total * weights[i]) / sum) * f) / f;
    given += share;
    out.set(b.id, share);
  });
  return out;
}

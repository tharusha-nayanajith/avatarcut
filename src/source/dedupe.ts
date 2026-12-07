// Dedupe (spec 11): later beats that repeat footage already on screen are reset for one extra sourcing pass.
import type { Beat } from "../core/types.js";

/** Identity of the footage a finished beat shows, or null when it is never deduped (own footage, holds). */
export function footageKey(b: Beat): string | null {
  if (b.kind === "avatar" || b.status !== "done" || !b.assetPath) return null;
  const r = b.sourceRef;
  switch (b.sourceType) {
    case "youtube":
      return typeof r.videoId === "string" ? `yt:${r.videoId}@${Math.round(Number(r.startS ?? 0))}` : null;
    case "ai_image":
      return "ai:" + b.intent.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
    case "own":
    case null:
      return null;
    default:
      // image search providers (ddg, wikimedia, serper)
      return r.url ? `img:${r.url}` : null;
  }
}

export interface RepeatDecision {
  beatId: string;
  key: string;
  firstBeatId: string;
}

/** Walk beats in order: the first holder of a key keeps it; every later holder is a repeat. */
export function findRepeats(beats: Beat[]): RepeatDecision[] {
  const first = new Map<string, string>();
  const out: RepeatDecision[] = [];
  for (const b of [...beats].sort((x, y) => x.idx - y.idx)) {
    const key = footageKey(b);
    if (!key) continue;
    const owner = first.get(key);
    if (!owner) first.set(key, b.id);
    else out.push({ beatId: b.id, key, firstBeatId: owner });
  }
  return out;
}

/** The patch that sends a repeated beat back to the queue. */
export function resetPatch(b: Beat): Partial<Beat> {
  // sourceRef is shallow-merged by the store; an undefined value drops the key when the file is written.
  // The old clip's motion fields go too: a stale `animated` would stop the new still from being animated.
  const patch: Partial<Beat> = {
    status: "queued", assetPath: null, sourceType: null, error: null,
    sourceRef: {
      assigned: undefined, animated: undefined, motionModel: undefined, motionProvider: undefined, motionPrompt: undefined,
      motionError: undefined, jobId: undefined, stillPath: undefined, clipMs: undefined,
    },
  };
  if (b.sourceType === "ai_image") patch.intent = `${b.intent}, from another angle, a different moment`;
  return patch;
}

/** Reset repeats in the store and return the reset beat ids (the caller runs one extra pass over them). */
export function redoRepeats(store: { beats(): Beat[]; updateBeat(id: string, patch: Partial<Beat>): unknown }): string[] {
  const beats = store.beats();
  const byId = new Map(beats.map((b) => [b.id, b]));
  const reps = findRepeats(beats);
  for (const r of reps) {
    const b = byId.get(r.beatId)!;
    store.updateBeat(r.beatId, resetPatch(b));
  }
  return reps.map((r) => r.beatId);
}

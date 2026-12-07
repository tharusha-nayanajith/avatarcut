// Post-processing of the planned scenes (spec 2, section 6), in the order the beats step runs it.
import { z } from "zod";
import type { Llm } from "../llm/types.js";
import type { CtaSlot, FootageMoment, Room } from "../core/types.js";
import { OPENING_MS } from "./pace.js";
import { MAX_TAKE_MS } from "./allocate.js";
import { durMs, isHookCutaway, overlapsAny, phraseMap, withRange, type PhraseLite, type Range, type Scene } from "./scene.js";

export const OPEN_MS = 2000;
export const HOOK_MS = 3000;
export const HOOK_SLACK_MS = 1500;
export const CUTAWAY_MS = 3000;
export const LOCK_START_MS = 3000;

const isProductMoment = (m: FootageMoment | undefined) => !!m && m.videoId.startsWith("product:");
const isOwnMoment = (m: FootageMoment | undefined) => !!m && (m.videoId.startsWith("own:") || m.title.toLowerCase().startsWith("your "));

/** 1. Scenes that are not about the product lose any product-sourced footage. Returns how many were stripped. */
export function productGuard(scenes: Scene[], footage: FootageMoment[], plugRanges: Range[], productTitle: string | null): { scenes: Scene[]; stripped: number } {
  const byKey = new Map(footage.map((m) => [m.key, m]));
  const title = productTitle?.trim().toLowerCase() || "";
  let stripped = 0;
  const out = scenes.map((s) => {
    const about = overlapsAny(s, plugRanges) || (title.length > 0 && s.text.toLowerCase().includes(title));
    if (about) return s;
    const n = { ...s };
    if (n.footageKey != null && isProductMoment(byKey.get(n.footageKey))) {
      n.footageKey = null;
      stripped++;
    }
    if (n.overlayFootageKey != null && isProductMoment(byKey.get(n.overlayFootageKey))) {
      n.overlayFootageKey = null;
      stripped++;
    }
    return n;
  });
  return { scenes: out, stripped };
}

/** 2. A footage key may serve one scene only; unknown keys become null. */
export function uniqueFootageKeys(scenes: Scene[], footage: FootageMoment[]): { scenes: Scene[]; ownUsed: number } {
  const byKey = new Map(footage.map((m) => [m.key, m]));
  const used = new Set<number>();
  let ownUsed = 0;
  const claim = (k: number | null | undefined): number | null => {
    if (k == null || !byKey.has(k) || used.has(k)) return null;
    used.add(k);
    if (isOwnMoment(byKey.get(k))) ownUsed++;
    return k;
  };
  const out = scenes.map((s) => ({ ...s, footageKey: claim(s.footageKey), overlayFootageKey: claim(s.overlayFootageKey) }));
  return { scenes: out, ownUsed };
}

/** 3. With footage search off, only ai_image and pre-assigned footage remain. */
export function applySearchOff(scenes: Scene[], footageSearch: boolean): Scene[] {
  if (footageSearch) return scenes;
  return scenes.map((s) => {
    if (s.pictureKind === "ai_image" || (s.pictureKind === "yt_clip" && s.footageKey != null)) return s;
    return { ...s, pictureKind: "ai_image", kind: s.kind === "avatar" ? "avatar" : "ai_image", searchQuery: null, webLook: undefined };
  });
}

/** 4a. Locked ranges: the first phrase of each CTA slot (resolved), or the phrase after the insertion point. */
export function lockedRangesFor(slots: CtaSlot[], phrases: PhraseLite[]): Range[] {
  if (!phrases.length) return [];
  const lo = phrases[0].idx;
  const hi = phrases[phrases.length - 1].idx;
  const out: Range[] = [];
  for (const s of slots) {
    if (s.fromSentenceIdx != null) out.push({ fromIdx: s.fromSentenceIdx, toIdx: s.fromSentenceIdx });
    else if (s.afterSentenceIdx != null) {
      const i = Math.min(hi, Math.max(lo, s.afterSentenceIdx + 1));
      out.push({ fromIdx: i, toIdx: i });
    }
  }
  return out;
}

/** 4b. Full resolved CTA ranges. */
export function ctaRangesFor(slots: CtaSlot[]): Range[] {
  const out: Range[] = [];
  for (const s of slots) if (s.fromSentenceIdx != null) out.push({ fromIdx: s.fromSentenceIdx, toIdx: Math.max(s.fromSentenceIdx, s.toSentenceIdx ?? s.fromSentenceIdx) });
  return out;
}

/** Plug ranges (product slot): resolved range, else the single phrase after the insertion point. */
export function plugRangesFor(slots: CtaSlot[], phrases: PhraseLite[]): Range[] {
  const product = slots.filter((s) => s.slot === "product");
  const resolved = ctaRangesFor(product);
  const unresolved = lockedRangesFor(
    product.filter((s) => s.fromSentenceIdx == null),
    phrases,
  );
  return [...resolved, ...unresolved];
}

/** 4c. From the first phrase through the first phrase that ends at least OPEN_MS after the start. */
export function openingRange(phrases: PhraseLite[]): Range | null {
  if (!phrases.length) return null;
  const t0 = phrases[0].startMs;
  let to = phrases[phrases.length - 1].idx;
  for (const p of phrases)
    if (p.endMs - t0 >= OPEN_MS) {
      to = p.idx;
      break;
    }
  return { fromIdx: phrases[0].idx, toIdx: to };
}

/** 5. Cut every scene that straddles a range boundary. Later pieces drop chapter, caption, gesture and footage key. */
export function splitAtRanges(scenes: Scene[], ranges: Range[], phrases: PhraseLite[]): Scene[] {
  const pm = phraseMap(phrases);
  const cuts = new Set<number>();
  for (const r of ranges) {
    cuts.add(r.fromIdx);
    cuts.add(r.toIdx + 1);
  }
  const out: Scene[] = [];
  for (const s of scenes) {
    const points = [...cuts].filter((c) => c > s.fromIdx && c <= s.toIdx).sort((a, b) => a - b);
    if (!points.length) {
      out.push(s);
      continue;
    }
    let from = s.fromIdx;
    [...points, s.toIdx + 1].forEach((end, i) => {
      const piece = withRange(i === 0 ? s : { ...s, chapter: null, caption: null, gesture: null, footageKey: null, overlayFootageKey: null, animate: false }, from, end - 1, pm);
      out.push(piece);
      from = end;
    });
  }
  return out;
}

/** 7. Only the first scene keeps a gesture. */
export function onlyFirstGesture(scenes: Scene[]): Scene[] {
  return scenes.map((s, i) => (i === 0 || !s.gesture ? s : { ...s, gesture: null }));
}

/** 8. Locked scenes: the hook face, and anything touching a locked range. */
export function isLocked(s: Scene, lockedRanges: Range[]): boolean {
  return (s.startMs < LOCK_START_MS && !isHookCutaway(s)) || overlapsAny(s, lockedRanges);
}

const firstOf = <T>(a: T | null | undefined, b: T | null | undefined): T | undefined => {
  const empty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && v.length === 0);
  return (empty(a) ? (empty(b) ? undefined : b) : a) as T | undefined;
};

/** Merge two adjacent scenes into one (trim rules, spec 6 item 9). */
export function mergeScenes(a: Scene, b: Scene): Scene {
  return {
    ...a,
    toIdx: b.toIdx,
    endMs: b.endMs,
    text: `${a.text} ${b.text}`.trim(),
    needsFace: Math.max(a.needsFace, b.needsFace),
    showsSpeaker: a.showsSpeaker || b.showsSpeaker || undefined,
    motion: a.motion || b.motion || undefined,
    presenter: a.presenter || b.presenter || undefined,
    emphasis: a.emphasis || b.emphasis || undefined,
    people: firstOf(a.people, b.people),
    searchQuery: firstOf(a.searchQuery, b.searchQuery),
    overlayIntents: firstOf(a.overlayIntents, b.overlayIntents),
    overlayFootageKey: firstOf(a.overlayFootageKey, b.overlayFootageKey) ?? null,
    webLook: firstOf(a.webLook, b.webLook),
    chapter: firstOf(a.chapter, b.chapter) ?? null,
    caption: firstOf(a.caption, b.caption) ?? null,
    pace: firstOf(a.pace, b.pace),
    move: firstOf(a.move, b.move),
    side: firstOf(a.side, b.side),
    shot: firstOf(a.shot, b.shot),
    speakerSide: firstOf(a.speakerSide, b.speakerSide),
    plugStyle: firstOf(a.plugStyle, b.plugStyle),
    footageKey: a.footageKey ?? b.footageKey ?? null,
    gesture: a.gesture ?? b.gesture ?? null,
    hookCutaway: false,
  };
}

/** 9. Merge the cheapest legal adjacent pair until the scene count fits. Later pairs go first; the opening is protected. */
export function enforceBeatCount(scenes: Scene[], pictureTarget: number, lockedRanges: Range[]): { scenes: Scene[]; merged: number } {
  let list = [...scenes];
  let merged = 0;
  for (let guard = 0; guard < 10_000 && list.length > pictureTarget; guard++) {
    const n = list.length;
    let best = -1;
    let bestCost = Infinity;
    for (let i = 0; i < n - 1; i++) {
      const a = list[i];
      const b = list[i + 1];
      if (isLocked(a, lockedRanges) || isLocked(b, lockedRanges)) continue;
      const span = b.endMs - a.startMs;
      if (span > MAX_TAKE_MS) continue;
      const cost = span * (1 - (0.35 * i) / n) * (a.startMs < OPENING_MS ? 3 : 1);
      if (cost < bestCost) {
        bestCost = cost;
        best = i;
      }
    }
    if (best < 0) break;
    list = [...list.slice(0, best), mergeScenes(list[best], list[best + 1]), ...list.slice(best + 2)];
    merged++;
  }
  return { scenes: list, merged };
}

const sameOverlay = (a: Scene, b: Scene) =>
  JSON.stringify(a.overlayIntents ?? []) === JSON.stringify(b.overlayIntents ?? []) && (a.overlayFootageKey ?? null) === (b.overlayFootageKey ?? null) && !!a.presenter === !!b.presenter;

/** 11. Join consecutive on-camera scenes into longer takes (max 30 s) when nothing differs on screen. */
export function mergeAdjacentAvatar(scenes: Scene[], ctaRanges: Range[]): { scenes: Scene[]; joined: number } {
  const out: Scene[] = [];
  let joined = 0;
  for (const s of scenes) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.kind === "avatar" &&
      s.kind === "avatar" &&
      prev.toIdx + 1 === s.fromIdx &&
      overlapsAny(prev, ctaRanges) === overlapsAny(s, ctaRanges) &&
      sameOverlay(prev, s) &&
      s.endMs - prev.startMs <= MAX_TAKE_MS
    ) {
      const m = mergeScenes(prev, s);
      out[out.length - 1] = { ...m, kind: "avatar", avatarLocked: prev.avatarLocked || s.avatarLocked, motion: false, animate: false, hookCutaway: false };
      joined++;
    } else out.push(s);
  }
  return { scenes: out, joined };
}

// ---- hook speed-up ----

export interface Fragment {
  startMs: number;
  endMs: number;
  text: string;
}

/** Cut one phrase into word groups of at most `maxMs`; a trailing fragment of two words or fewer merges back. */
export function fragmentPhrase(p: PhraseLite, maxMs = CUTAWAY_MS): Fragment[] {
  const words = (p.words ?? []).filter((w) => w.text.trim());
  if (!words.length) return [{ startMs: p.startMs, endMs: p.endMs, text: p.text }];
  const groups: { text: string; startMs: number }[][] = [];
  let cur: { text: string; startMs: number }[] = [];
  let groupStart = words[0].startMs;
  for (const w of words) {
    if (cur.length && w.endMs - groupStart > maxMs) {
      groups.push(cur);
      cur = [];
      groupStart = w.startMs;
    }
    cur.push({ text: w.text, startMs: w.startMs });
  }
  if (cur.length) groups.push(cur);
  if (groups.length > 1 && groups[groups.length - 1].length <= 2) {
    const tail = groups.pop()!;
    groups[groups.length - 1].push(...tail);
  }
  return groups.map((g, i) => ({
    startMs: i === 0 ? p.startMs : g[0].startMs,
    endMs: i === groups.length - 1 ? p.endMs : groups[i + 1][0].startMs,
    text: g.map((w) => w.text).join(" "),
  }));
}

const hookSchema = z.object({ intents: z.array(z.string()) });

/**
 * 6. If the first scene runs long past the hook window, keep only the leading phrases on camera and turn the rest
 * into 1-3 s moving cutaways. One cheap LLM call writes the cutaway pictures.
 */
export async function fastHook(scenes: Scene[], phrases: PhraseLite[], llm: Llm, signal?: AbortSignal): Promise<{ scenes: Scene[]; cutaways: number }> {
  const pm = phraseMap(phrases);
  const i = scenes.findIndex((s) => s.startMs < HOOK_MS && !isHookCutaway(s) && s.endMs > HOOK_MS + HOOK_SLACK_MS);
  if (i < 0) return { scenes, cutaways: 0 };
  const s = scenes[i];
  const n = s.toIdx - s.fromIdx + 1;
  if (n < 2) return { scenes, cutaways: 0 };
  let keep = 0;
  for (let k = s.fromIdx; k <= s.toIdx; k++) if ((pm.get(k)?.endMs ?? Infinity) <= HOOK_MS + HOOK_SLACK_MS) keep++;
  keep = Math.min(n - 1, Math.max(1, keep));
  const lead = withRange(s, s.fromIdx, s.fromIdx + keep - 1, pm);
  const frags: { idx: number; f: Fragment }[] = [];
  for (let k = s.fromIdx + keep; k <= s.toIdx; k++) {
    const p = pm.get(k);
    if (p) for (const f of fragmentPhrase(p)) frags.push({ idx: k, f });
  }
  if (!frags.length) return { scenes, cutaways: 0 };

  let intents: string[] = [];
  try {
    const { object } = await llm.object({
      role: "textCheap",
      schema: hookSchema,
      name: "hook_cutaways",
      temperature: 0.4,
      timeoutMs: 45_000,
      signal,
      system:
        "You pick images for the first seconds of a short-form video. For each numbered fragment of narration, describe one raw, " +
        "phone-snapshot photograph of the thing the fragment names. 6 to 14 words each. No faces, no text, no logos. " +
        "Return one description per fragment, in order.",
      prompt: frags.map((x, j) => `${j + 1}. ${x.f.text}`).join("\n"),
    });
    intents = object.intents ?? [];
  } catch (e) {
    if (signal?.aborted || (e as Error)?.name === "UserAbortError") throw e;
  }
  const cutaways: Scene[] = frags.map((x, j) => ({
    fromIdx: x.idx,
    toIdx: x.idx,
    startMs: x.f.startMs,
    endMs: x.f.endMs,
    text: x.f.text,
    intent: (intents[j] ?? "").trim() || x.f.text,
    pictureKind: "ai_image",
    kind: "ai_image",
    needsFace: 0,
    avatarLocked: false,
    motion: true,
    hookCutaway: true,
    pace: "fast",
  }));
  return { scenes: [...scenes.slice(0, i), lead, ...cutaways, ...scenes.slice(i + 1)], cutaways: cutaways.length };
}

// ---- rooms ----

const roomSchema = z.object({ rooms: z.array(z.object({ scene: z.number(), room: z.string() })) });

/** 13. Give every on-camera scene a room. One cheap call with two or more rooms; the first room on failure. */
export async function assignRooms(scenes: Scene[], rooms: Room[], llm: Llm, signal?: AbortSignal): Promise<Scene[]> {
  if (rooms.length === 0) return scenes.map((s) => (s.kind === "avatar" ? { ...s, settingId: null } : s));
  if (rooms.length === 1) return scenes.map((s) => (s.kind === "avatar" ? { ...s, settingId: rooms[0].id } : s));
  const avatars = scenes.map((s, i) => ({ s, i })).filter((x) => x.s.kind === "avatar");
  const chosen = new Map<number, string>();
  if (avatars.length) {
    try {
      const { object } = await llm.object({
        role: "textCheap",
        schema: roomSchema,
        name: "rooms",
        temperature: 0.3,
        timeoutMs: 60_000,
        signal,
        system:
          "You choose the room the speaker sits in for each on-camera scene of a video. Vary the rooms so the video does not feel static, " +
          "but keep a room for a whole stretch rather than flipping every scene. Locked scenes (the opening and calls to action) should use the first room. " +
          "Return one entry per scene: the scene number and the room id.",
        prompt:
          `Rooms:\n${rooms.map((r) => `- ${r.id}: ${r.name}`).join("\n")}\n\nScenes:\n` +
          avatars.map((x) => `${x.i + 1}. at ${(x.s.startMs / 1000).toFixed(0)}s${x.s.avatarLocked ? " [locked]" : ""}: ${x.s.text.slice(0, 120)}`).join("\n"),
      });
      for (const r of object.rooms ?? []) if (rooms.some((x) => x.id === r.room)) chosen.set(r.scene - 1, r.room);
    } catch (e) {
      if (signal?.aborted || (e as Error)?.name === "UserAbortError") throw e;
    }
  }
  return scenes.map((s, i) => (s.kind === "avatar" ? { ...s, settingId: chosen.get(i) ?? rooms[0].id } : s));
}

export { durMs };

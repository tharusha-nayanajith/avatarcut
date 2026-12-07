// Editor review of the assembled cut (spec 3, section 14): one LLM call that reads the scene list, then a deterministic apply step.
import { z } from "zod";
import type { Llm } from "../llm/types.js";
import { UserAbortError } from "../llm/types.js";
import { durS, phraseMap, withRange, type PhraseLite, type Scene } from "./scene.js";

export const MAX_CHANGES = 40;
export const MIN_SCENES_FOR_REVIEW = 6;

export const reviewSchema = z.object({
  verdict: z.string(),
  changes: z
    .array(
      z.object({
        scene: z.number(),
        do: z.enum(["split", "merge-with-next", "shorten", "extend", "hold", "fast", "reintent", "rekind", "move", "side", "caption", "chapter", "emphasis", "drop"]),
        seconds: z.number().nullish(),
        intent: z.string().nullish(),
        text: z.string().nullish(),
        move: z.enum(["push", "pull", "float", "none"]).nullish(),
        side: z.enum(["left", "centre", "right"]).nullish(),
        kind: z.enum(["ai_image", "image_search", "yt_clip"]).nullish(),
        why: z.string(),
      }),
    )
    .max(MAX_CHANGES),
});
export type ReviewResult = z.infer<typeof reviewSchema>;
export type ReviewChange = ReviewResult["changes"][number];

export interface ReviewHooks {
  /** A scene whose picture or take already exists; cutting it costs the work again. */
  made?: (s: Scene) => boolean;
  /** A scene that must keep the speaker (hook, call to action). */
  priority?: (s: Scene) => boolean;
  /** Why a picture scene has no usable footage, or null. */
  problem?: (s: Scene) => string | null;
}

export const REVIEW_SYSTEM = `You are a working film editor watching the assembly cut of a long video. The words are fixed and cannot change. The look is raw and amateur on purpose; the craft lives in the cuts. You are shown the scenes as a numbered list. Read the whole list first, then name the few precise changes that would make the cut better, each with a reason. Leave everything else alone. Do not re-cut the video.

Ask these questions of the whole cut and of each stretch of it.
- Does the picture match the words? When a scene covers more than one sentence, the picture belongs to the claim, not to the lead-in phrase or a figure of speech. Reintent any scene whose picture illustrates a lead-in or an aside.
- Does every cut give the viewer something new? A cut after a sentence end that shows the same thing again is waste: merge it.
- Is the pace right? fast is 2-4 s per scene, brisk 4-7 s, calm 8-15 s, hold 15-30 s. Do not run one pace for much more than a minute. Lists and reveals want fast bursts; a story told in 3 s scenes wants calm. Change the pace where the words turn.
- Is there tension and release? A run of short scenes builds, and the long scene after it lands the point. If a key point sits on a short scene, make it a hold (slow push, or none), or give it the face (emphasis) if the speaker is on camera.
- Does each big moment get room to land? After intensity, use a hold. Fix relentlessness with a hold, not with another cut.
- Does the eye follow? Across two quick picture cuts keep the subject on the same side of the frame. Where it jumps, set side on the second and reintent it.
- Kill darlings. Two scenes showing the same thing, or decoration instead of showing: drop one. Pictures that read the same are repeats even when the words differ.
- One surprise per stretch. A predictable stretch gets one hard cut into a caption or chapter card, never two in a row.
- The hook, the first 20 seconds, changes every 3 to 5 seconds. Nothing holds there.

Rules for your changes.
- Make as many as the story needs and no more; about one scene in five is usual. Every change has a one-line reason.
- Timing can change. A long scene over a list becomes three or four short ones by splitting repeatedly. Scenes that say one thing merge. Over-long scenes shorten. Points that need air extend.
- Each new scene costs a picture, and you are told how many pictures of room there are. Respect it, and prefer a split that a merge elsewhere pays for.
- A scene flagged made already has its picture, so cutting it pays for that picture again. Do that only for a clear gain. Pace, move, caption, chapter and emphasis changes on made scenes are free.
- A scene flagged priority keeps the speaker if it is on camera.
- A scene flagged problem has no footage and must not stay that way. Give it a picture that can be made (reintent as a concrete first-person phone snapshot, or rekind to ai_image when the search or clip failed), or merge it into a neighbour that has footage.
- Boundaries move only to phrase seams. A seconds value is a wish, not a promise.

Output JSON: {"verdict": two or three sentences, "changes": [{"scene": number as listed, "do": one of split, merge-with-next, shorten, extend, hold, fast, reintent, rekind, move, side, caption, chapter, emphasis, drop, "seconds"?, "intent"? (6-20 words, for reintent, optional for rekind), "text"? (for caption or chapter; empty removes it), "move"? (push, pull, float, none), "side"? (left, centre, right), "kind"? (ai_image, image_search, yt_clip, for rekind), "why": one plain line}]}. At most ${MAX_CHANGES} changes.`;

const clock = (ms: number): string => {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** One line per scene: `n. m:ss  L.Ls  kind [pace] [flags] · intent · "text"`. */
export function describeScenes(scenes: Scene[], hooks: ReviewHooks = {}, keys?: number[]): string {
  return scenes
    .map((s, i) => {
      const flags: string[] = [];
      if (hooks.priority?.(s) || s.avatarLocked) flags.push("priority");
      if (hooks.made?.(s)) flags.push("made");
      if (s.kind !== "avatar") {
        const p = hooks.problem?.(s);
        if (p) flags.push(`problem: ${p.slice(0, 80)}`);
      }
      if (s.kind === "avatar" && (s.overlayIntents?.length || s.overlayFootageKey != null)) flags.push("split view");
      if (s.chapter) flags.push(`chapter "${s.chapter}"`);
      if (s.caption) flags.push(`caption "${s.caption}"`);
      if (s.emphasis) flags.push("emphasis");
      if (s.move) flags.push(`move ${s.move}`);
      if (s.side) flags.push(`side ${s.side}`);
      if (s.shot && s.kind === "ai_image") flags.push(`shot ${s.shot}`);
      const n = keys?.[i] ?? i + 1;
      return `${n}. ${clock(s.startMs)}  ${durS(s).toFixed(1)}s  ${s.kind}${s.pace ? ` [${s.pace}]` : ""}${flags.length ? ` [${flags.join(", ")}]` : ""} · ${s.intent.slice(0, 90)} · "${s.text.slice(0, 110)}"`;
    })
    .join("\n");
}

export interface ReviewCall {
  llm: Llm;
  scenes: Scene[];
  niche: string;
  story?: string | null;
  feedback?: string | null;
  /** Pictures the budget can still carry beyond the current cut. */
  room?: number | null;
  footageSearch: boolean;
  hooks?: ReviewHooks;
  signal?: AbortSignal;
}

/** The single reviewer call. Throws on failure; the caller keeps the first cut. */
export async function reviewCut(c: ReviewCall): Promise<ReviewResult> {
  const L: string[] = [`Niche: ${c.niche || "(not given)"}`];
  if (c.story?.trim()) L.push(`Story: ${c.story.trim()}`);
  if (c.feedback?.trim()) L.push(`Reviewer note (the cut must answer it): ${c.feedback.trim()}`);
  if (c.room != null) {
    const n = Math.max(0, Math.floor(c.room));
    L.push(`The budget allows about ${n} more ${n === 1 ? "picture" : "pictures"} beyond the current cut.`);
  }
  if (!c.footageSearch) L.push("Footage search is off, so a rekind goes to ai_image only.");
  L.push(`Scenes:\n${describeScenes(c.scenes, c.hooks)}`);
  const { object } = await c.llm.object({
    role: "textPlanner",
    schema: reviewSchema,
    name: "cut_review",
    temperature: 0.2,
    timeoutMs: 240_000,
    signal: c.signal,
    system: REVIEW_SYSTEM,
    prompt: L.join("\n\n"),
  });
  if (c.signal?.aborted) throw new UserAbortError();
  return { verdict: object.verdict ?? "", changes: (object.changes ?? []).slice(0, MAX_CHANGES) };
}

// ---------------------------------------------------------------------------------------------
// Applying

export interface ApplyOptions extends ReviewHooks {
  maxPictures?: number | null;
  maxAvatarSeconds?: number | null;
  footageSearch: boolean;
  /** Off: caption and chapter changes are refused. */
  textOnScreen?: boolean;
}

export interface AppliedChange {
  change: ReviewChange;
  applied: boolean;
  skipped?: string;
}

interface Item {
  key: number;
  s: Scene;
}

const trimmed = (v: string | null | undefined): string => (v ?? "").trim();

const faceSeconds = (items: Item[]): number => items.filter((i) => i.s.kind === "avatar").reduce((n, i) => n + durS(i.s), 0);
const pictureCount = (items: Item[]): number => items.filter((i) => i.s.kind !== "avatar").length;

/** Contiguous join: `a` fields, both ranges, both texts. */
function join(a: Scene, b: Scene): Scene {
  return { ...a, fromIdx: Math.min(a.fromIdx, b.fromIdx), toIdx: Math.max(a.toIdx, b.toIdx), startMs: a.startMs, endMs: b.endMs, text: `${a.text} ${b.text}`.trim(), hookCutaway: false };
}

/** Apply the reviewer's changes in order against the live list. Never throws on a refused change. */
export function applyReview(scenes: Scene[], result: Pick<ReviewResult, "changes">, phrases: PhraseLite[], opts: ApplyOptions): { scenes: Scene[]; results: AppliedChange[] } {
  const pm = phraseMap(phrases);
  let items: Item[] = scenes.map((s, i) => ({ key: i + 1, s: { ...s } }));
  const results: AppliedChange[] = [];
  const cap = opts.maxAvatarSeconds && opts.maxAvatarSeconds > 0 ? opts.maxAvatarSeconds : null;
  const made = (s: Scene) => !!opts.made?.(s);
  const locked = (s: Scene) => made(s) || s.avatarLocked || !!opts.priority?.(s);

  /** True when the new list would add on-camera time past the cap. */
  const breaksCap = (next: Item[]): boolean => {
    if (cap == null) return false;
    const after = faceSeconds(next);
    return after > faceSeconds(items) + 1e-9 && after > cap + 1e-9;
  };

  for (const change of result.changes.slice(0, MAX_CHANGES)) {
    const skip = (reason: string) => results.push({ change, applied: false, skipped: reason });
    const at = items.findIndex((i) => i.key === change.scene);
    if (at < 0) {
      skip("no such scene any more");
      continue;
    }
    const item = items[at];
    const s = item.s;
    const tag = (target: Scene): Scene => ({ ...target, review: { do: change.do, why: trimmed(change.why) } });
    const ok = (next: Item[]) => {
      items = next;
      results.push({ change, applied: true });
    };
    const replace = (ns: Scene) => ok(items.map((i, k) => (k === at ? { key: i.key, s: tag(ns) } : i)));

    switch (change.do) {
      case "hold": {
        const ns: Scene = { ...s, pace: "hold" };
        if (change.move) ns.move = change.move;
        else if (s.kind !== "avatar" && !s.move) ns.move = "push";
        replace(ns);
        break;
      }
      case "fast":
        replace({ ...s, pace: "fast" });
        break;
      case "move":
        if (!change.move) skip("no move given");
        else replace({ ...s, move: change.move });
        break;
      case "side":
        if (!change.side) skip("no side given");
        else replace({ ...s, side: change.side });
        break;
      case "caption":
      case "chapter": {
        if (opts.textOnScreen === false) {
          skip("text on screen is off");
          break;
        }
        const text = trimmed(change.text).slice(0, 60);
        const ns: Scene = { ...s };
        if (change.do === "caption") {
          ns.caption = text || null;
          if (text) ns.chapter = null;
        } else {
          ns.chapter = text || null;
          if (text) ns.caption = null;
        }
        replace(ns);
        break;
      }
      case "emphasis":
        if (s.kind !== "avatar") skip("emphasis is a punch-in on the face");
        else replace({ ...s, emphasis: true });
        break;
      case "reintent": {
        const intent = trimmed(change.intent);
        if (!intent) skip("no intent given");
        else if (made(s)) skip("the picture is already made");
        else replace({ ...s, intent: intent.slice(0, 200), shot: undefined, ...(change.side ? { side: change.side } : {}) });
        break;
      }
      case "rekind": {
        if (s.kind === "avatar") skip("an on-camera scene has no picture kind");
        else if (!change.kind) skip("no kind given");
        else if (!opts.footageSearch && change.kind !== "ai_image") skip("footage search is off");
        else {
          const ns: Scene = { ...s, kind: change.kind, pictureKind: change.kind };
          const intent = trimmed(change.intent);
          if (intent) ns.intent = intent.slice(0, 200);
          if (change.kind === "ai_image") {
            ns.searchQuery = null;
            ns.webLook = undefined;
            ns.footageKey = null;
          } else if (change.kind === "image_search") ns.footageKey = null;
          replace(ns);
        }
        break;
      }
      case "merge-with-next":
      case "drop": {
        const dropping = change.do === "drop";
        // merge: the partner is the next scene and this one survives. drop: the partner is the previous scene (the next for the first) and survives.
        const pAt = dropping ? (at > 0 ? at - 1 : at + 1) : at + 1;
        const partner = items[pAt];
        if (!partner) {
          skip("no neighbouring scene");
          break;
        }
        if (locked(s) || locked(partner.s)) {
          skip(made(s) || made(partner.s) ? "a scene is already made" : "a scene is locked");
          break;
        }
        if (partner.s.kind === "avatar" && s.kind !== "avatar") {
          skip("a picture cannot merge into an on-camera take");
          break;
        }
        const [first, second] = at < pAt ? [s, partner.s] : [partner.s, s];
        const keep = dropping ? partner : item;
        const span = join(first, second);
        // The survivor's own fields win; only the phrase range, time range and text are absorbed.
        const merged = tag({ ...keep.s, fromIdx: span.fromIdx, toIdx: span.toIdx, startMs: span.startMs, endMs: span.endMs, text: span.text, hookCutaway: false });
        const survivor: Item = { key: keep.key, s: merged };
        const lo = Math.min(at, pAt);
        const next = [...items.slice(0, lo), survivor, ...items.slice(lo + 2)];
        if (breaksCap(next)) {
          skip("it would put more of the speaker on camera than your cap allows");
          break;
        }
        ok(next);
        break;
      }
      case "split": {
        if (locked(s)) {
          skip(made(s) ? "the scene is already made" : "the scene is locked");
          break;
        }
        if (s.toIdx <= s.fromIdx) {
          skip("the scene is a single phrase");
          break;
        }
        if (opts.maxPictures != null && s.kind !== "avatar" && pictureCount(items) + 1 > opts.maxPictures) {
          skip("the picture budget has no room");
          break;
        }
        const wanted = change.seconds != null && change.seconds > 0 ? s.startMs + change.seconds * 1000 : s.startMs + (s.endMs - s.startMs) / 2;
        const k = seam(s.fromIdx, s.toIdx, wanted, pm);
        if (k == null) {
          skip("no phrase seam inside the scene");
          break;
        }
        const first = tag(withRange(s, s.fromIdx, k, pm));
        const second = withRange(
          { ...s, chapter: null, caption: null, gesture: null, footageKey: null, overlayFootageKey: null, animate: false, review: undefined },
          k + 1,
          s.toIdx,
          pm,
        );
        items = [...items.slice(0, at), { key: item.key, s: first }, { key: -item.key, s: second }, ...items.slice(at + 1)];
        results.push({ change, applied: true });
        break;
      }
      case "shorten":
      case "extend": {
        const nextItem = items[at + 1];
        if (locked(s)) {
          skip(made(s) ? "the scene is already made" : "the scene is locked");
          break;
        }
        if (!nextItem) {
          skip("there is no next scene");
          break;
        }
        if (made(nextItem.s) || nextItem.s.avatarLocked || opts.priority?.(nextItem.s)) {
          skip("the next scene is locked or already made");
          break;
        }
        if (s.toIdx + 1 !== nextItem.s.fromIdx) {
          skip("the scenes do not meet at a phrase seam");
          break;
        }
        const cur = s.endMs - s.startMs;
        const target = change.seconds != null && change.seconds > 0 ? change.seconds * 1000 : change.do === "shorten" ? cur / 2 : cur * 1.5;
        const k = seam(s.fromIdx, nextItem.s.toIdx, s.startMs + target, pm);
        if (k == null) {
          skip("no phrase seam available");
          break;
        }
        if (k === s.toIdx) {
          skip("the boundary would not move");
          break;
        }
        const a = tag(withRange(s, s.fromIdx, k, pm));
        const b = withRange(nextItem.s, k + 1, nextItem.s.toIdx, pm);
        const next = items.map((i, n) => (n === at ? { key: i.key, s: a } : n === at + 1 ? { key: i.key, s: b } : i));
        if (breaksCap(next)) {
          skip("it would put more of the speaker on camera than your cap allows");
          break;
        }
        ok(next);
        break;
      }
    }
  }
  return { scenes: items.map((i) => i.s), results };
}

/** Among phrases in [fromIdx, toIdx) the one whose end is nearest `wantedMs` (ties: the first). */
export function seam(fromIdx: number, toIdx: number, wantedMs: number, pm: Map<number, PhraseLite>): number | null {
  let best: number | null = null;
  let bestD = Infinity;
  for (let i = fromIdx; i < toIdx; i++) {
    const p = pm.get(i);
    if (!p) continue;
    const d = Math.abs(p.endMs - wantedMs);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** Plain log lines for the applied and refused changes. */
export function reviewLines(results: AppliedChange[]): string[] {
  return results.map((r) => (r.applied ? `Scene ${r.change.scene}: ${r.change.do} · ${r.change.why}` : `Scene ${r.change.scene}: ${r.change.do} not applied (${r.skipped})`));
}

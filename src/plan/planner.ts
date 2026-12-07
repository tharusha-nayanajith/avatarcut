// Chunked LLM scene planning (spec 2, section 5): prompts, schema, normalisation and the intent clean-up pass.
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "../core/pool.js";
import type { Llm } from "../llm/types.js";
import { UserAbortError } from "../llm/types.js";
import { SHOTS, type FootageMoment, type Move, type Pace, type PictureKind, type PlugStyle, type Shot, type Side } from "../core/types.js";
import { paceHints, type PacePlan } from "./pace.js";
import { clamp, withRange, phraseMap, type PhraseLite, type Range, type Scene } from "./scene.js";

export const CHUNK_SIZE = 70;
export const SCRIPT_CHARS = 14_000;
export const SHORTLIST = 20;
export const LAST_INTENTS = 25;

// ---------------------------------------------------------------------------------------------
// Knobs (reviewer feedback turned into settings)

export interface Knobs {
  avatarHighlights: "none" | "fewer" | "same" | "more";
  pictureBias: "none" | PictureKind;
  beatCount: "fewer" | "same" | "more";
  productCard: boolean;
  summary: string;
}
export const NEUTRAL_KNOBS: Knobs = { avatarHighlights: "same", pictureBias: "none", beatCount: "same", productCard: false, summary: "" };

const knobSchema = z.object({
  avatarHighlights: z.enum(["none", "fewer", "same", "more"]).nullish(),
  pictureBias: z.enum(["none", "ai_image", "image_search", "yt_clip"]).nullish(),
  beatCount: z.enum(["fewer", "same", "more"]).nullish(),
  productCard: z.boolean().nullish(),
  summary: z.string().nullish(),
});

/** Turn free-text reviewer feedback into planning knobs. Neutral on failure; cancellation propagates. */
export async function feedbackToKnobs(llm: Llm, feedback: string | null | undefined, footageSearch: boolean, signal?: AbortSignal): Promise<Knobs> {
  const text = (feedback ?? "").trim();
  if (!text) return { ...NEUTRAL_KNOBS };
  let k: Knobs = { ...NEUTRAL_KNOBS };
  try {
    const { object } = await llm.object({
      role: "textCheap",
      schema: knobSchema,
      name: "feedback_knobs",
      temperature: 0.1,
      timeoutMs: 45_000,
      signal,
      system:
        "A creator reviewed the storyboard of their video and left a note. Translate the note into settings for a re-plan. " +
        "avatarHighlights: how often the speaker should appear on camera (none, fewer, same, more). " +
        "pictureBias: a picture kind to favour (ai_image, image_search, yt_clip) or none. " +
        "beatCount: whether the cut should have fewer, the same, or more scenes. " +
        "productCard: true only if the note asks for the product card to be shown. " +
        "summary: one sentence restating what the note asks for. When the note does not touch a setting, leave it neutral.",
      prompt: text,
    });
    k = {
      avatarHighlights: object.avatarHighlights ?? "same",
      pictureBias: object.pictureBias ?? "none",
      beatCount: object.beatCount ?? "same",
      productCard: !!object.productCard,
      summary: (object.summary ?? "").trim(),
    };
  } catch (e) {
    rethrowAbort(e, signal);
  }
  if (!footageSearch && k.pictureBias !== "ai_image") k.pictureBias = "none";
  return k;
}

/** Highlight share of the runtime after the knob: none 0, fewer half, more double. */
export function highlightShare(knobs: Pick<Knobs, "avatarHighlights">, base: number): number {
  switch (knobs.avatarHighlights) {
    case "none":
      return 0;
    case "fewer":
      return base / 2;
    case "more":
      return base * 2;
    default:
      return base;
  }
}

function rethrowAbort(e: unknown, signal?: AbortSignal): void {
  if (e instanceof UserAbortError || signal?.aborted || (e as Error)?.name === "UserAbortError" || (e as Error)?.name === "AbortError") throw e;
}

// ---------------------------------------------------------------------------------------------
// Story pass

const storySchema = z.object({
  about: z.string(),
  parts: z.array(z.object({ fromIdx: z.number().nullish(), title: z.string(), what: z.string() })).nullish(),
  point: z.string().nullish(),
  ending: z.string().nullish(),
});

export type Story = z.infer<typeof storySchema>;

export function flattenStory(s: Story): string {
  const parts = (s.parts ?? []).map((p) => `${p.title.trim()}${p.fromIdx != null ? ` (from phrase ${p.fromIdx})` : ""}: ${p.what.trim()}`);
  return [`About: ${s.about.trim()}`, parts.length ? `Parts: ${parts.join("; ")}` : "", s.point ? `Point: ${s.point.trim()}` : "", s.ending ? `Ending: ${s.ending.trim()}` : ""]
    .filter(Boolean)
    .join(" ");
}

/** A short digest of what the video is about, shown to the planner on every chunk. Non-fatal. */
export async function storyPass(llm: Llm, phrases: PhraseLite[], signal?: AbortSignal): Promise<{ story: string | null; raw: Story | null }> {
  try {
    const { object } = await llm.object({
      role: "textCheap",
      schema: storySchema,
      name: "story",
      temperature: 0.2,
      timeoutMs: 60_000,
      signal,
      system:
        "You read the numbered narration of a video and summarise how it is built. Give: what it is about in a sentence or two, " +
        "its parts in order (the phrase number where each part starts, a short title, what happens in it), the point the video makes, and how it ends. " +
        "Stay faithful to the narration; add nothing.",
      prompt: phrases
        .map((p) => `[${p.idx}] ${p.text}`)
        .join("\n")
        .slice(0, 40_000),
    });
    return { story: flattenStory(object), raw: object };
  } catch (e) {
    rethrowAbort(e, signal);
    return { story: null, raw: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Planner schema and prompt

export const rawSceneSchema = z.object({
  from: z.number(),
  to: z.number(),
  intent: z.string().nullish(),
  visual: z.enum(["ai_image", "image_search", "yt_clip"]).nullish(),
  needsFace: z.number().nullish(),
  showsSpeaker: z.boolean().nullish(),
  people: z.array(z.number()).nullish(),
  hookCutaway: z.boolean().nullish(),
  plugStyle: z.enum(["card", "corner", "poster"]).nullish(),
  searchQuery: z.string().nullish(),
  footageKey: z.number().nullish(),
  motion: z.boolean().nullish(),
  overlayIntents: z.array(z.string()).nullish(),
  overlayFootageKey: z.number().nullish(),
  pace: z.enum(["fast", "brisk", "calm", "hold"]).nullish(),
  move: z.enum(["push", "pull", "float", "none"]).nullish(),
  speakerSide: z.enum(["left", "right"]).nullish(),
  presenter: z.boolean().nullish(),
  side: z.enum(["left", "centre", "right"]).nullish(),
  shot: z.enum(SHOTS).nullish(),
  chapter: z.string().nullish(),
  caption: z.string().nullish(),
  webGround: z.enum(["white", "dark"]).nullish(),
  webMove: z.enum(["wiggle", "in", "out"]).nullish(),
  gesture: z.string().nullish(),
  emphasis: z.boolean().nullish(),
});
export type RawScene = z.infer<typeof rawSceneSchema>;

export const planSchema = z.object({ beats: z.array(rawSceneSchema) });

export const PLANNER_SYSTEM = `You are the picture editor of a long YouTube video where pictures play over a voice. You receive the narration as numbered phrases. Cut a consecutive run of them into scenes. Every phrase belongs to exactly one scene, in order, with no gaps and no overlaps. The budget sets how many pictures the video can afford, so follow the pace hints you are given.

CUTTING
- Cut where the words give the viewer something new to look at. A picture shows the claim of its stretch, never the lead-in to it.
- Four paces. fast: 2-4 s (hook, lists, reveals). brisk: 4-7 s (the opening, concrete explanation). calm: 8-15 s (story, build-up). hold: 15-30 s (a flow with nothing new to show). Set "pace" on each scene.
- Vary the rhythm: tension, then release. Let an important moment land. Keep the subject at a steady eye position across quick cuts. Never repeat a picture. At most one surprise per stretch. The look is a raw phone snapshot, with no transitions or effects.
- Where the pace lives. The hook is the first 20 seconds: fast, phrase by phrase, a change every 3-5 s, and nothing held beyond 4 s after the first phrase. The opening runs from 20 s to 2 min: brisk (fast for lists), nothing held past 8 s, and most pictures and moving pictures belong here. The body after 2 min is calm unless the content says otherwise.

PICTURE KINDS (use all three)
- yt_clip: real footage of something that moves or exists. About one scene in five, and only when a generic search would really turn it up.
- image_search: one specific real thing that must look exact: a product, chart, map, screenshot, a public figure.
- ai_image: a picture in the speaker's own phone-snapshot style, for the places, people, moments and things of the story.
- searchQuery (yt_clip and image_search only): 2-5 generic words, like a video title.

SPEAKER ON CAMERA
- needsFace says how much the line wants the speaker's face. 1.0 for direct address, the thesis, a promise. About 0.5 for opinion or reassurance. About 0 for descriptions, numbers, procedures. The first phrase is always the speaker (1.0). The first phrase of the product plug is usually 1.0.
- Give 0.8 or more to the lines that are the speaker's to say, until the face-seconds budget in the pace hints is used up. One take lasts 30 s at most. A sentence that points at a thing stays a picture, even in an emotional stretch.
- Hook shape: the speaker full frame (about 5 s at most), then a 1-4 s moving picture or clip (set hookCutaway), then split views with an overlay picture, then full-frame pictures. Mark every full-frame hook picture hookCutaway.
- For on-camera scenes the intent is only the picture beside the speaker, or "the speaker talking". Give overlayIntents (one picture for a take under about 12 s, two or three in turn for a longer take) or an overlayFootageKey. Never add an overlay on the product plug. Use presenter view (footage full frame, speaker small in the top-right corner) when the footage is the subject and the split view (half each) when both weigh the same. In portrait the split is stacked and preferred after the opening.
- Retention: when the face has been absent for a while, give one short phrase needsFace 0.9 (2-3 s). A still picture that would last over 12 s is a place to cut in a face return.
- The only scene that may carry a gesture is the opening one (which hand, what it does, the feeling). Leave it out everywhere else.

THE PRODUCT PLUG
- The card with the link and a real QR appears on the first phrase of the plug and stays up. Set plugStyle there if a style is wanted. Never draw QR codes, barcodes, or screens showing codes in any picture. Never invent how the product looks.

FOOTAGE LIST
- Use a listed moment only if what it shows agrees with every specific in the narration. Each key is used once. A moment plays once and then holds its last frame, so the scene should be about as long as the moment. Footage that comes from the product may be used only on plug scenes or scenes about the product. Put the key in footageKey (the scene becomes yt_clip) or overlayFootageKey.

MOVING PICTURES
- motion is true only for an ai_image with ambient movement or one simple slow action. False for anything complicated and for static things. The count in the pace hints is a ceiling.

SHOTS (every ai_image)
- Set "shot" on every ai_image. wide: the place itself (a street, market, beach, bank hall, hotel lobby, bus station, kitchen), with people small in it or absent. people: strangers or locals at a middle distance, busy with something, seen from the side or behind. object: one thing up close, in its real surroundings. hand: one hand doing the action.
- Mix them. Never more than two object or hand shots in a row, and at least one picture in three is wide or people.
- Put every picture in a named place that fits the words (where would this really happen?) and name that place in the intent. Move between places as the story moves.
- Props (cards, phones, screens, receipts, statements, documents, cash, wallets, machines) are the subject of at most one picture in five, and the same prop never twice in six pictures. When the words are about money, fees, risks or paperwork, show the situation instead: the place it happens, the people involved, the moment, or what it leads to.

POINT OF VIEW
- Every intent is something the speaker could have photographed on their phone: what they saw, where they were, the people around them. A hand is in frame in at most one picture of six. About one picture in five shows the speaker as a candid (showsSpeaker true, never posing, never looking at the lens). Faces are never the subject. A linked person appears only through the key in people.

TEXT ON SCREEN
- chapter: a 2-5 word title card on the first picture scene of a new part. A few per video; never in the hook, never on an on-camera scene.
- caption: 1-6 words over a few picture scenes. Never both on one scene.
- emphasis: a punch-in on the face; one or two per video.
- move (push, pull, float, none) and side (left, centre, right: where the subject sits) are for still pictures. For image_search, webGround (white, dark) and webMove (wiggle, in, out) set backdrop and motion.

A reviewer note that names a time range changes only that range.

OUTPUT: JSON {"beats":[{"from":int,"to":int,"intent":"6-20 words of what appears on screen","visual":"ai_image|image_search|yt_clip","needsFace":0..1,"shot":"wide|people|object|hand", ...optional fields}]}. from and to are phrase numbers, inclusive. Cover the whole numbered range you are given.`;

export interface PlanPerson {
  key: number;
  name: string;
  relationship: string;
}

export interface PlanContext {
  niche: string;
  story: string | null;
  script: string;
  audience: string;
  people: PlanPerson[];
  product: { title: string; hasPicture: boolean } | null;
  plug: { range: Range; style?: PlugStyle } | null;
  footage: FootageMoment[];
  feedback: string | null;
  knobs: Knobs;
  footageSearch: boolean;
  textOnScreen: boolean;
  portrait: boolean;
  pace: PacePlan;
  /** All phrases of the video (used to weigh the pace hints). */
  all: PhraseLite[];
  motionMaxSeconds: number;
  chunkSize?: number;
}

export interface ChunkPromptInput {
  ctx: PlanContext;
  chunk: PhraseLite[];
  isFirstChunk: boolean;
  recentIntents: string[];
  footage: FootageMoment[];
}

const footageLine = (m: FootageMoment) => `[${m.key}] "${m.title}" (${m.channel}) ${m.startS.toFixed(0)}-${m.endS.toFixed(0)} s: ${m.onScreen}`;

export function buildChunkPrompt(i: ChunkPromptInput): string {
  const { ctx, chunk } = i;
  const lo = chunk[0].idx;
  const hi = chunk[chunk.length - 1].idx;
  const L: string[] = [];
  L.push(`Channel niche: ${ctx.niche || "(not given)"}`);
  if (ctx.audience) L.push(`Audience: ${ctx.audience}`);
  if (ctx.story) L.push(`What the video is about: ${ctx.story}`);
  L.push(`Whole script (for reference only, do not plan from it):\n${ctx.script.slice(0, SCRIPT_CHARS)}`);
  if (ctx.people.length) L.push(`Linked people (use the key in "people"):\n${ctx.people.map((p) => `${p.key}. ${p.name} (${p.relationship})`).join("\n")}`);
  if (ctx.product)
    L.push(
      `Product: ${ctx.product.title}. ${ctx.product.hasPicture ? "A real picture of it exists and will be shown on the plug." : "No picture of it exists."} Never invent what it looks like.`,
    );
  if (ctx.plug && ctx.plug.range.toIdx >= lo && ctx.plug.range.fromIdx <= hi)
    L.push(
      `Product plug: phrases ${ctx.plug.range.fromIdx}-${ctx.plug.range.toIdx}.${ctx.plug.style ? ` Preferred style: ${ctx.plug.style}.` : ""} The plug's first phrase wants the face.`,
    );
  if (i.footage.length) L.push(`Footage moments you may use:\n${i.footage.map(footageLine).join("\n")}`);
  if (i.recentIntents.length) L.push(`Pictures already planned (do not repeat):\n${i.recentIntents.slice(-LAST_INTENTS).map((t) => `- ${t}`).join("\n")}`);
  if (ctx.feedback?.trim()) L.push(`Reviewer note: ${ctx.feedback.trim()}`);
  const k = ctx.knobs;
  const hints: string[] = [];
  if (k.pictureBias !== "none") hints.push(`prefer ${k.pictureBias} pictures where they fit`);
  if (k.beatCount === "fewer") hints.push("make scenes longer: 5-7 phrases each");
  if (k.beatCount === "more") hints.push("make scenes shorter: 1-2 phrases each");
  if (k.productCard) hints.push("show the product card on the plug");
  if (hints.length) L.push(`Adjustments: ${hints.join("; ")}.`);
  const flags: string[] = [];
  if (!ctx.footageSearch) flags.push("Footage search is off: use only ai_image, plus listed footage keys.");
  if (!ctx.textOnScreen) flags.push("Text on screen is off: leave chapter and caption out.");
  if (ctx.portrait) flags.push("The video is portrait (9:16).");
  if (flags.length) L.push(flags.join(" "));
  L.push(paceHints(ctx.pace, ctx.all, chunk, { motionMaxSeconds: ctx.motionMaxSeconds, isFirstChunk: i.isFirstChunk }));
  L.push(`Plan phrases ${lo} to ${hi}.\n${chunk.map((p) => `[${p.idx}] ${p.text}`).join("\n")}`);
  return L.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Normalisation

const SPEAKER_STAGING = /\b(?:the )?speaker\b[^,.;]*?\b(?:sit\w*|stand\w*|look\w*|gestur\w*|pos\w+|smil\w+|hold\w*|point\w*|talk\w*|walk\w*)\b\s*(?:on|at|in|by|near|next to|toward|towards)?/i;
const LENS_LOOK = /\b(?:look\w*|star\w*|smil\w*|gaz\w*|pos\w+)\s+(?:straight |directly )?(?:at|into|toward|towards) (?:the |a )?(?:camera|lens)\b/i;
const GESTURING = /\bgestur\w*\b/i;
export const QR_TEST = /\bqr\b|barcode|bar code|scan (?:the|this|a) (?:code|qr)/i;
const OWN_EYES = "from the speaker's own eyes";

export function stagesSpeaker(intent: string): boolean {
  return SPEAKER_STAGING.test(intent) || LENS_LOOK.test(intent) || GESTURING.test(intent);
}
export function looksAtLens(intent: string): boolean {
  return LENS_LOOK.test(intent) || /\bselfie\b|\bposing for the camera\b/i.test(intent);
}

/** Rewrite an intent that stages the speaker into the speaker's own point of view. */
export function ownEyes(intent: string): string {
  const t = intent.trim();
  if (!t || t.toLowerCase().startsWith(OWN_EYES) || !stagesSpeaker(t)) return t;
  let r = t.replace(SPEAKER_STAGING, "").replace(LENS_LOOK, "").replace(GESTURING, "").replace(/\s{2,}/g, " ").replace(/^[\s,.;:-]+/, "").trim();
  if (r.length < 6) r = "the view in front of them";
  return `${OWN_EYES}, ${r}`;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined => (typeof v === "string" && (list as readonly string[]).includes(v.trim().toLowerCase()) ? (v.trim().toLowerCase() as T) : undefined);

const KINDS = ["ai_image", "image_search", "yt_clip"] as const;

function fillerScene(from: number, to: number, pm: Map<number, PhraseLite>): Scene {
  const base: Scene = { fromIdx: from, toIdx: to, startMs: 0, endMs: 0, text: "", intent: "", pictureKind: "ai_image", kind: "ai_image", needsFace: 0.2, avatarLocked: false };
  const s = withRange(base, from, to, pm);
  s.intent = s.text.slice(0, 80);
  return s;
}

/** One scene per phrase, used when the planner fails completely. */
export function fallbackScenes(chunk: PhraseLite[]): Scene[] {
  const pm = phraseMap(chunk);
  return chunk.map((p) => fillerScene(p.idx, p.idx, pm));
}

/** Turn messy planner output into contiguous, gap-free scenes covering exactly the chunk (spec 5.5). */
export function normalize(raw: unknown, chunk: PhraseLite[], validPeopleKeys: Iterable<number> = []): Scene[] {
  if (!chunk.length) return [];
  const lo = chunk[0].idx;
  const hi = chunk[chunk.length - 1].idx;
  const pm = phraseMap(chunk);
  const valid = new Set(validPeopleKeys);
  const list = (Array.isArray(raw) ? raw : []).filter((r): r is Record<string, unknown> => !!r && typeof r === "object");

  const items = list
    .map((r, order) => {
      const f = num(r.from);
      const t = num(r.to);
      const from = clamp(Math.round(f ?? t ?? lo), lo, hi);
      let to = clamp(Math.round(t ?? f ?? from), lo, hi);
      if (to < from) to = from;
      return { r, from, to, order };
    })
    .sort((a, b) => a.from - b.from || a.order - b.order);

  const out: Scene[] = [];
  let cursor = lo;
  const fill = (upTo: number) => {
    if (upTo >= cursor) {
      out.push(fillerScene(cursor, upTo, pm));
      cursor = upTo + 1;
    }
  };
  for (const it of items) {
    if (it.to < cursor) continue;
    const from = Math.max(it.from, cursor);
    if (from > cursor) fill(from - 1);
    out.push(buildScene(it.r, from, it.to, pm, valid));
    cursor = it.to + 1;
  }
  fill(hi);
  return out;
}

function buildScene(r: Record<string, unknown>, from: number, to: number, pm: Map<number, PhraseLite>, valid: Set<number>): Scene {
  const footageKey = num(r.footageKey);
  let pictureKind: PictureKind = oneOf(r.visual, KINDS) ?? "ai_image";
  if (footageKey != null) pictureKind = "yt_clip";
  const isAi = pictureKind === "ai_image";
  const isSearchy = pictureKind === "image_search";
  const showsSpeaker = isAi && r.showsSpeaker === true;

  const s: Scene = withRange(
    { fromIdx: from, toIdx: to, startMs: 0, endMs: 0, text: "", intent: "", pictureKind, kind: pictureKind, needsFace: 0, avatarLocked: false },
    from,
    to,
    pm,
  );

  let intent = str(r.intent);
  if (!showsSpeaker) intent = ownEyes(intent);
  s.intent = intent || s.text.slice(0, 80);
  s.needsFace = clamp(num(r.needsFace) ?? 0, 0, 1);
  if (showsSpeaker) s.showsSpeaker = true;

  if (isAi && Array.isArray(r.people)) {
    const keys: number[] = [];
    for (const v of r.people) {
      const n = num(v);
      if (n != null && valid.has(n) && !keys.includes(n)) keys.push(n);
    }
    const kept = keys.slice(0, showsSpeaker ? 1 : 2);
    if (kept.length) s.people = kept;
  }

  if (!isAi) {
    const q = str(r.searchQuery);
    s.searchQuery = q || null;
  }
  if (pictureKind === "yt_clip" && footageKey != null) s.footageKey = footageKey;
  if (isAi && r.motion === true) s.motion = true;
  if (r.hookCutaway === true) s.hookCutaway = true;
  const plugStyle = oneOf(r.plugStyle, ["card", "corner", "poster"] as const);
  if (plugStyle) s.plugStyle = plugStyle;

  if (Array.isArray(r.overlayIntents)) {
    const ov = r.overlayIntents.map(str).filter(Boolean).slice(0, 3);
    if (ov.length) s.overlayIntents = ov;
  }
  const ovKey = num(r.overlayFootageKey);
  if (ovKey != null) s.overlayFootageKey = ovKey;
  const side = oneOf(r.speakerSide, ["left", "right"] as const);
  if (side) s.speakerSide = side;
  if (r.presenter === true && (s.overlayIntents?.length || s.overlayFootageKey != null)) s.presenter = true;

  if (isSearchy) {
    const ground = oneOf(r.webGround, ["white", "dark"] as const);
    const move = oneOf(r.webMove, ["wiggle", "in", "out"] as const);
    if (ground || move) s.webLook = { ground: ground ?? "dark", move: move ?? "wiggle" };
  }

  const chapter = str(r.chapter).slice(0, 60);
  const caption = str(r.caption).slice(0, 60);
  if (chapter) s.chapter = chapter;
  else if (caption) s.caption = caption;

  if (isAi || isSearchy) {
    const mv = oneOf(r.move, ["push", "pull", "float", "none"] as const) as Move | undefined;
    const sd = oneOf(r.side, ["left", "centre", "right"] as const) as Side | undefined;
    if (mv) s.move = mv;
    if (sd) s.side = sd;
  }
  if (isAi) {
    const shot = oneOf(r.shot, SHOTS) as Shot | undefined;
    if (shot) s.shot = shot;
  }
  const pace = oneOf(r.pace, ["fast", "brisk", "calm", "hold"] as const) as Pace | undefined;
  if (pace) s.pace = pace;
  const gesture = str(r.gesture);
  if (gesture) s.gesture = gesture;
  if (r.emphasis === true) s.emphasis = true;
  return s;
}

// ---------------------------------------------------------------------------------------------
// Footage shortlist and chunk rounds

const shortlistSchema = z.object({ keys: z.array(z.number()) });

/** At most 20 moments relevant to this chunk; the first 20 if the cheap call fails. */
export async function shortlistFootage(llm: Llm, footage: FootageMoment[], chunk: PhraseLite[], signal?: AbortSignal): Promise<FootageMoment[]> {
  if (footage.length <= SHORTLIST) return footage;
  try {
    const { object } = await llm.object({
      role: "textCheap",
      schema: shortlistSchema,
      name: "footage_shortlist",
      temperature: 0,
      timeoutMs: 60_000,
      signal,
      system: `You pick footage moments that could illustrate a stretch of narration. Return the keys of at most ${SHORTLIST} moments whose on-screen content plausibly matches something the narration says. Best matches first.`,
      prompt: `Narration:\n${chunk.map((p) => `[${p.idx}] ${p.text}`).join("\n")}\n\nMoments:\n${footage.map(footageLine).join("\n")}`,
    });
    const byKey = new Map(footage.map((m) => [m.key, m]));
    const picked: FootageMoment[] = [];
    for (const k of object.keys ?? []) {
      const m = byKey.get(k);
      if (m && !picked.includes(m)) picked.push(m);
      if (picked.length >= SHORTLIST) break;
    }
    return picked.length ? picked : footage.slice(0, SHORTLIST);
  } catch (e) {
    rethrowAbort(e, signal);
    return footage.slice(0, SHORTLIST);
  }
}

/** Chunks planned at once. Each one is a separate model call of several minutes. */
export const PLAN_CONCURRENCY = 3;

/** Stores finished chunks, so a planning run that stops part way picks up where it left off. */
export interface ChunkCache {
  get(key: string): Scene[] | null;
  set(key: string, scenes: Scene[]): void;
}

export interface PlanOptions {
  signal?: AbortSignal;
  onChunk?: (done: number, total: number) => void;
  concurrency?: number;
  cache?: ChunkCache;
}

/** Cache key of one chunk: everything that shapes its prompt except the intents of earlier chunks. */
export function chunkKey(ctx: PlanContext, chunk: PhraseLite[], isFirst: boolean): string {
  return createHash("sha256").update(JSON.stringify({ v: 2, ctx, chunk, isFirst })).digest("hex").slice(0, 24);
}

export interface PlanResult {
  scenes: Scene[];
  /** Chunks that fell back to one filler scene per phrase. */
  fallbackChunks: number;
}

async function planChunk(llm: Llm, ctx: PlanContext, chunk: PhraseLite[], isFirst: boolean, recent: string[], signal?: AbortSignal): Promise<{ scenes: Scene[]; fallback: boolean }> {
  const shortlist = ctx.footage.length ? await shortlistFootage(llm, ctx.footage, chunk, signal) : [];
  const rounds: { footage: FootageMoment[]; timeoutMs: number }[] = [];
  if (shortlist.length) {
    rounds.push({ footage: shortlist.slice(0, 40), timeoutMs: 300_000 });
    if (shortlist.length > 8) rounds.push({ footage: shortlist.slice(0, 8), timeoutMs: 360_000 });
    rounds.push({ footage: [], timeoutMs: 360_000 });
  } else rounds.push({ footage: [], timeoutMs: 300_000 });

  const peopleKeys = ctx.people.map((p) => p.key);
  for (const round of rounds) {
    try {
      const { object } = await llm.object({
        role: "textCheap",
        schema: planSchema,
        name: "plan_beats",
        temperature: 0.3,
        timeoutMs: round.timeoutMs,
        signal,
        system: PLANNER_SYSTEM,
        prompt: buildChunkPrompt({ ctx, chunk, isFirstChunk: isFirst, recentIntents: recent, footage: round.footage }),
      });
      const beats = (object as { beats?: unknown })?.beats;
      if (!Array.isArray(beats) || beats.length === 0) throw new Error("planner returned no scenes");
      return { scenes: normalize(beats, chunk, peopleKeys), fallback: false };
    } catch (e) {
      rethrowAbort(e, signal);
    }
  }
  return { scenes: fallbackScenes(chunk), fallback: true };
}

/** Plan all phrases, 70 at a time, then clean up repeated or unwanted intents. */
export async function planBeats(llm: Llm, ctx: PlanContext, phrases: PhraseLite[], opts: PlanOptions = {}): Promise<PlanResult> {
  const size = Math.max(1, ctx.chunkSize ?? CHUNK_SIZE);
  const chunks: PhraseLite[][] = [];
  for (let i = 0; i < phrases.length; i += size) chunks.push(phrases.slice(i, i + size));
  const results: ({ scenes: Scene[]; fallback: boolean } | undefined)[] = new Array(chunks.length);
  let finished = 0;
  opts.onChunk?.(0, chunks.length);
  // Chunks run side by side. Each one sees the intents of the earlier chunks that are already done;
  // dedupeIntents below catches repeats between chunks that ran at the same time.
  const settled = await pool(chunks, Math.max(1, opts.concurrency ?? PLAN_CONCURRENCY), async (chunk, c) => {
    if (opts.signal?.aborted) throw new UserAbortError();
    const key = opts.cache ? chunkKey(ctx, chunk, c === 0) : "";
    const cached = opts.cache?.get(key) ?? null;
    let r: { scenes: Scene[]; fallback: boolean };
    if (cached) r = { scenes: cached, fallback: false };
    else {
      const recent = results.slice(0, c).flatMap((x) => x?.scenes.map((s) => s.intent) ?? []);
      r = await planChunk(llm, ctx, chunk, c === 0, recent, opts.signal);
      if (!r.fallback) opts.cache?.set(key, r.scenes);
    }
    results[c] = r;
    opts.onChunk?.(++finished, chunks.length);
  });
  if (opts.signal?.aborted) throw new UserAbortError();
  const failed = settled.find((x) => x.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  let scenes = results.flatMap((r) => r!.scenes);
  const fallbackChunks = results.filter((r) => r!.fallback).length;
  if (!ctx.textOnScreen) scenes = scenes.map((s) => ({ ...s, chapter: null, caption: null }));
  scenes = await dedupeIntents(scenes, llm, opts.signal);
  return { scenes, fallbackChunks };
}

// ---------------------------------------------------------------------------------------------
// Dedupe pass

const STOP = new Set(["the", "and", "with", "from", "their", "speaker", "own", "hand", "free"]);

export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) if (w.length > 2 && !STOP.has(w)) out.add(w);
  return out;
}

/** Overlap count over the size of the smaller set. */
export function overlapRatio(a: Set<string>, b: Set<string>): number {
  const min = Math.min(a.size, b.size);
  if (!min) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / min;
}

const rewriteSchema = z.object({ rewrites: z.array(z.object({ scene: z.number(), intent: z.string(), shot: z.enum(SHOTS).nullish() })) });

/** Everyday objects the planner leans on. One of them as a picture's subject is fine; the same one again and again is not. */
const PROPS: [string, RegExp][] = [
  ["card", /\b(?:bank |debit |credit |travel )?cards?\b|\bvisa\b|\bmastercard\b/i],
  ["phone", /\b(?:smart)?phones?\b|\block screen\b|\bapp\b/i],
  ["ATM", /\batms?\b|\bcash machines?\b/i],
  ["receipt", /\breceipts?\b|\bbills?\b|\binvoices?\b/i],
  ["paperwork", /\bstatements?\b|\bdocuments?\b|\bpaperwork\b|\bpapers\b|\bfiles\b|\bcalendar\b|\bbudget\b|\bspreadsheet\b/i],
  ["cash", /\bcash\b|\bbanknotes?\b|\bbills of\b|\bbaht\b|\bcoins?\b/i],
  ["wallet", /\bwallets?\b|\bpurses?\b/i],
  ["screen", /\bscreens?\b|\blaptops?\b|\bmonitors?\b|\bpayment terminals?\b|\bcard readers?\b/i],
];
const PROP_WINDOW = 5;
const CLOSE_RUN = 2;

export function propsOf(intent: string): string[] {
  return PROPS.filter(([, re]) => re.test(intent)).map(([name]) => name);
}

/** The shot a picture scene was given, or a guess: an intent built around a prop is a close-up. */
export function shotOf(s: Scene): Shot | undefined {
  return s.shot ?? (propsOf(s.intent).length ? "object" : undefined);
}

const isCloseShot = (shot: Shot | undefined) => shot === "object" || shot === "hand";
/** The props a picture is about: none for a wide or people shot, where they are only background. */
const subjectProps = (s: Scene) => (isCloseShot(shotOf(s)) ? propsOf(s.intent) : []);

export interface Flag {
  index: number;
  reasons: string[];
}

/** Find scenes whose intent should be rewritten. Also strips QR overlay intents and fixes QR picture kinds in place. */
export function flagIntents(scenes: Scene[]): { scenes: Scene[]; flags: Flag[] } {
  const out = scenes.map((s) => ({ ...s }));
  const flags: Flag[] = [];
  const words = out.map((s) => contentWords(s.intent));
  const pics = out.flatMap((s, i) => (s.kind === "ai_image" ? [i] : []));
  // A flagged picture counts as already fixed: it will be rewritten into a wide or people shot.
  const fixed = new Set<number>();
  const isClose = (j: number) => !fixed.has(j) && isCloseShot(shotOf(out[j]));
  out.forEach((s, i) => {
    if (s.overlayIntents) {
      const ov = s.overlayIntents.filter((t) => !QR_TEST.test(t));
      s.overlayIntents = ov.length ? ov : undefined;
      if (!s.overlayIntents && s.overlayFootageKey == null) s.presenter = undefined;
    }
    const reasons: string[] = [];
    if (QR_TEST.test(s.intent) || (s.searchQuery && QR_TEST.test(s.searchQuery))) {
      reasons.push("shows a QR code or barcode");
      s.pictureKind = "ai_image";
      s.kind = "ai_image";
      s.searchQuery = null;
      s.webLook = undefined;
      s.footageKey = null;
    }
    const lensOnly = !!s.showsSpeaker || !!s.people?.length;
    if (lensOnly ? looksAtLens(s.intent) : looksAtLens(s.intent) || stagesSpeaker(s.intent)) {
      if (!s.intent.toLowerCase().startsWith(OWN_EYES)) reasons.push("shows a face to the camera or stages the speaker");
    }
    for (let j = Math.max(0, i - 12); j < i; j++)
      if (overlapRatio(words[i], words[j]) >= 0.7) {
        reasons.push(`repeats scene ${j + 1}`);
        break;
      }
    if (s.kind === "ai_image" && !reasons.length) {
      const earlier = pics.filter((j) => j < i).slice(-PROP_WINDOW);
      const again = subjectProps(s).find((p) => earlier.some((j) => !fixed.has(j) && subjectProps(out[j]).includes(p)));
      if (again) reasons.push(`repeats the ${again} of a recent picture`);
      const before = earlier.slice(-CLOSE_RUN);
      if (!again && isCloseShot(shotOf(s)) && before.length === CLOSE_RUN && before.every(isClose))
        reasons.push("one close-up too many in a row; show the place or the people instead");
    }
    if (reasons.length) {
      flags.push({ index: i, reasons });
      fixed.add(i);
    }
  });
  return { scenes: out, flags };
}

/** After all chunks: one cheap call rewrites the flagged intents into different, phone-photographable pictures. */
export async function dedupeIntents(scenes: Scene[], llm: Llm, signal?: AbortSignal): Promise<Scene[]> {
  const { scenes: out, flags } = flagIntents(scenes);
  if (!flags.length) return out;
  try {
    const { object } = await llm.object({
      role: "textCheap",
      schema: rewriteSchema,
      name: "dedupe_intents",
      temperature: 0.6,
      timeoutMs: 60_000,
      signal,
      system:
        "You fix picture descriptions in a storyboard. Some descriptions are flagged: they repeat an earlier picture or object, are one close-up too many, " +
        "show someone looking into the camera, stage the speaker, or show a QR code or barcode. Rewrite each flagged description as a different picture that one person could photograph on a phone: " +
        "a concrete subject, no face turned to the camera, no codes, at most 200 characters. Keep it true to the words the picture goes with. " +
        "For a repeated object or too many close-ups, do not pick another object: show the named place where it happens (wide) or the people there, busy and unaware (people), " +
        "and set shot to wide or people. Return only the flagged scenes, by scene number.",
      prompt:
        `All descriptions:\n${out.map((s, i) => `${i + 1}. ${s.intent}`).join("\n")}\n\nFlagged:\n` +
        flags.map((f) => `${f.index + 1}. (${f.reasons.join("; ")}) words: ${out[f.index].text.slice(0, 200)}`).join("\n"),
    });
    const flagged = new Set(flags.map((f) => f.index));
    for (const r of object.rewrites ?? []) {
      const i = Math.round(r.scene) - 1;
      const t = str(r.intent).slice(0, 200);
      if (!flagged.has(i) || !t) continue;
      out[i].intent = t;
      const shot = oneOf(r.shot, SHOTS) as Shot | undefined;
      if (shot && out[i].kind === "ai_image") out[i].shot = shot;
    }
  } catch (e) {
    rethrowAbort(e, signal);
  }
  return out;
}

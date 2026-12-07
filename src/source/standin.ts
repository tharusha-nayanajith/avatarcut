// Stand-in ladder (spec 12.5): what to do when real footage could not be found.
import { z } from "zod";
import type { Beat } from "../core/types.js";
import { generatePicture } from "./aiImage.js";
import { defaultQuery, searchAllowed, secondsOf, type Attempt, type SourceContext } from "./context.js";
import { trySearch } from "./search.js";
import { clip, isAbort } from "./tools.js";
import { errText } from "./vision.js";
import { tryYouTube } from "./youtube.js";

export const LADDER = ["hold", "search", "image_search", "ai_image"] as const;
export type Step = (typeof LADDER)[number];
export const MAX_HOLD_SECONDS = 8;

export const ChoiceSchema = z.object({
  action: z.enum(LADDER),
  reason: z.string().default(""),
  searchQuery: z.string().optional(),
  intent: z.string().optional(),
});
export type Choice = z.infer<typeof ChoiceSchema>;

export interface StandInDeps {
  youtube?: (ctx: SourceContext, beat: Beat) => Promise<Attempt>;
  images?: (ctx: SourceContext, beat: Beat) => Promise<Attempt>;
  generate?: (ctx: SourceContext, beat: Beat) => Promise<Attempt>;
  choose?: (ctx: SourceContext, beat: Beat, info: ChoiceInfo) => Promise<Choice>;
}

export interface ChoiceInfo {
  reason: string;
  triedQuery: string;
  previous: Beat | null;
  next: Beat | null;
  canHold: boolean;
  searchAllowed: boolean;
}

/** The previous scene can be held when it is a picture scene with an asset that is not itself a hold. */
export function holdable(prev: Beat | null): boolean {
  return !!prev && prev.kind !== "avatar" && !!prev.assetPath && !prev.sourceRef.holdOf;
}

export function canHold(prev: Beat | null, beat: Beat): boolean {
  return holdable(prev) && secondsOf(beat) <= MAX_HOLD_SECONDS;
}

/** Steps to walk, starting at the chosen one; search steps are skipped when searching is off. */
export function ladderFrom(choice: Step, searching: boolean): Step[] {
  const rest = LADDER.slice(LADDER.indexOf(choice));
  return searching ? [...rest] : rest.filter((s) => s === "hold" || s === "ai_image");
}

/** Searching off turns a search choice into ai_image. */
export function adjustChoice(c: Choice, searching: boolean): Choice {
  if (!searching && (c.action === "search" || c.action === "image_search")) return { ...c, action: "ai_image" };
  return c;
}

const summary = (b: Beat | null) => (b ? `${b.kind === "avatar" ? "speaker on camera" : clip(b.intent, 100)} ("${clip(b.text, 80)}")` : "none");

async function askModel(ctx: SourceContext, beat: Beat, info: ChoiceInfo): Promise<Choice> {
  const options = info.searchAllowed ? "hold, search, image_search, ai_image" : "hold or ai_image only (searching is off)";
  const prompt = [
    `Scene ${beat.idx + 1}, ${secondsOf(beat).toFixed(1)} s long. Spoken: "${clip(beat.text, 240)}"`,
    `Planned picture: ${beat.intent}`,
    `What happened: ${info.reason}. Search tried: "${info.triedQuery}".`,
    `Previous scene: ${summary(info.previous)}`,
    `Next scene: ${summary(info.next)}`,
    `Holding the previous picture is ${info.canHold ? "possible" : "not possible"}.`,
    `Options: ${options}.`,
    "",
    "Choose what to do for this scene:",
    "- hold: keep showing the previous picture. Only when the scene is short and that picture still fits.",
    "- search: look for footage again. Only when any ordinary footage of the thing would do. Give searchQuery (2 to 5 words, different from the one that failed).",
    "- image_search: find a real picture of a specific real thing (a product, a place, a named object). Give searchQuery.",
    "- ai_image: draw a picture. The default for everything else. Money is secondary. Give intent (6 to 20 words) describing the picture.",
  ].join("\n");
  const { object } = await ctx.llm.object({
    role: "textCheap",
    schema: ChoiceSchema,
    system: "You decide how to fill a video scene when the first plan for its footage did not work out.",
    prompt,
    temperature: 0.2,
    timeoutMs: 45_000,
    signal: ctx.signal,
    name: "stand-in",
  });
  return object;
}

/** Run the ladder. Returns the step that produced the result. */
export async function standIn(ctx: SourceContext, beat: Beat, reason: string, deps: StandInDeps = {}): Promise<Step> {
  const youtube = deps.youtube ?? ((c, b) => tryYouTube(c, b));
  const images = deps.images ?? ((c, b) => trySearch(c, b));
  const generate = deps.generate ?? generatePicture;
  const choose = deps.choose ?? askModel;
  const searching = searchAllowed(ctx, beat);

  const all = ctx.store.beats();
  const at = all.findIndex((b) => b.id === beat.id);
  const previous = at > 0 ? all[at - 1] : null;
  const next = at >= 0 && at < all.length - 1 ? all[at + 1] : null;
  const holdOk = canHold(previous, beat);

  let choice: Choice;
  try {
    choice = await choose(ctx, beat, { reason, triedQuery: defaultQuery(beat), previous, next, canHold: holdOk, searchAllowed: searching });
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`could not choose a stand-in (${errText(e)}); drawing a picture`);
    choice = { action: "ai_image", reason: "" };
  }
  choice = adjustChoice(choice, searching);
  if (choice.reason) ctx.note(`stand-in: ${choice.action} (${clip(choice.reason, 100)})`);

  let current = beat;
  const reload = () => (current = ctx.store.beat(beat.id) ?? current);
  const attempt = async (label: string, fn: () => Promise<Attempt>): Promise<boolean> => {
    try {
      const r = await fn();
      if (!r.ok) ctx.note(`${label}: ${r.reason}`);
      return r.ok;
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      ctx.note(`${label} failed (${errText(e)})`);
      return false;
    }
  };

  for (const step of ladderFrom(choice.action, searching)) {
    if (ctx.signal.aborted) throw new Error("cancelled");
    if (step === "hold") {
      if (!holdOk || !previous) continue;
      ctx.store.updateBeat(beat.id, { assetPath: null, sourceType: null, status: "done", error: null, sourceRef: { holdOf: previous.id } });
      ctx.note("keeping the previous picture on screen");
      return "hold";
    }
    if (step === "search") {
      if (choice.action === "search" && choice.searchQuery?.trim()) ctx.store.updateBeat(beat.id, { sourceRef: { searchQuery: choice.searchQuery.trim() } });
      reload();
      if (await attempt("YouTube", () => youtube(ctx, current))) return "search";
      continue;
    }
    if (step === "image_search") {
      if (choice.action === "image_search" && choice.searchQuery?.trim()) ctx.store.updateBeat(beat.id, { sourceRef: { searchQuery: choice.searchQuery.trim() } });
      reload();
      if (await attempt("image search", () => images(ctx, current))) return "image_search";
      continue;
    }
    if (choice.action === "ai_image" && choice.intent?.trim()) ctx.store.updateBeat(beat.id, { intent: choice.intent.trim() });
    reload();
    await generate(ctx, current);
    return "ai_image";
  }
  // Ladder exhausted (for instance a hold was chosen but not possible and searching is off).
  await generate(ctx, ctx.store.beat(beat.id) ?? beat);
  return "ai_image";
}

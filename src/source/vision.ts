// Vision checks. Every call goes through ctx.llm with role visionCheap and a zod schema.
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { LlmImage } from "../llm/types.js";
import { mediaTypeFromExt } from "../core/media.js";
import type { SourceContext } from "./context.js";
import { clip } from "./tools.js";

export const jpeg = (data: Buffer): LlmImage => ({ mediaType: "image/jpeg", data });
export const fileImage = (path: string): LlmImage => ({ mediaType: mediaTypeFromExt(path), data: readFileSync(path) });
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 160);

const VerdictSchema = z.object({
  relevance: z.number().min(0).max(1),
  quality: z.enum(["good", "usable", "bad"]),
  presenter: z.boolean(),
  contradicts: z.boolean(),
  overlays: z.boolean(),
  reason: z.string().default(""),
});
export type Verdict = z.infer<typeof VerdictSchema> & { matches: boolean };

/** Does this picture (or these frames of one clip) show the scene? */
export async function verifyVisual(ctx: SourceContext, images: LlmImage[], intent: string, spoken?: string): Promise<Verdict> {
  const system =
    "You judge whether footage can illustrate one scene of a narrated video. You see one picture, or up to three frames from a single clip. " +
    "Answer only with the requested fields.";
  const prompt = [
    `Scene to illustrate: ${intent}`,
    spoken ? `Words spoken over it: "${clip(spoken, 400)}"` : "",
    "",
    "Fill in:",
    "relevance: 1 when it shows exactly this; 0.6 when it shows the same subject and would work as cutaway footage; 0 when unrelated.",
    "quality: good, usable or bad. Bad means ugly, watermarked, crowded with text, or nothing but a talking head.",
    "presenter: true when someone talks to the camera, vlogs, hosts or reacts. A person simply doing the activity is false.",
    "contradicts: true when it clashes with a specific detail in the scene or the spoken words (colour, count, size, material, brand, make or model, place, season, indoors versus outdoors). False if no such detail is given.",
    "overlays: true for any channel logo, watermark, caption, on-screen text, lower third, subscribe graphic, picture-in-picture or creator branding. A faint corner mark or a repeated see-through stock logo counts.",
    "reason: one short sentence.",
  ]
    .filter(Boolean)
    .join("\n");
  const { object } = await ctx.llm.object({ role: "visionCheap", schema: VerdictSchema, system, prompt, images, signal: ctx.signal, name: "verdict" });
  return { ...object, matches: object.relevance >= 0.6 && !object.contradicts && !object.presenter };
}

/** A candidate is accepted only if it matches, is not bad, and carries no overlays. */
export const verdictAccepts = (v: Verdict) => v.matches && v.quality !== "bad" && !v.overlays;

const PickSchema = z.object({ index: z.number().int(), reason: z.string().default("") });

/** Index (0-based) of the best candidate thumbnail, or -1 when none fits. */
export async function pickBest(ctx: SourceContext, thumbs: LlmImage[], intent: string): Promise<number> {
  const system = "You choose the best stock picture for one scene of a video. Pictures are numbered from 1 in the order given.";
  const prompt =
    `Scene: ${intent}\n\nThere are ${thumbs.length} candidate pictures (picture 1 is the first image). ` +
    "Choose the one that best shows the scene and is clean: no watermark, no heavy text, not a diagram or infographic. " +
    "Reply with index = the 0-based position of your choice, or -1 if none is good enough.";
  const { object } = await ctx.llm.object({ role: "visionCheap", schema: PickSchema, system, prompt, images: thumbs, signal: ctx.signal, name: "pick" });
  return object.index >= 0 && object.index < thumbs.length ? object.index : -1;
}

const WatermarkSchema = z.object({ watermark: z.boolean(), what: z.string().default("") });

/** Hunt for any watermark or branding, however faint. */
export async function findWatermark(ctx: SourceContext, images: LlmImage[]): Promise<{ watermark: boolean; what: string }> {
  const system = "You are a strict inspector looking for watermarks and branding on pictures.";
  const prompt =
    (images.length > 1 ? `These ${images.length} frames come from one clip. ` : "") +
    "Inspect every region, including sky and flat areas, for a watermark of any kind, however faint: repeated see-through stock-site marks, " +
    "a strip along an edge with an agency name or image id, a web address, a copyright line, a photographer signature, or a channel bug. " +
    "Reply watermark=true if you find any, and say in `what` what you saw.";
  const { object } = await ctx.llm.object({ role: "visionCheap", schema: WatermarkSchema, system, prompt, images, temperature: 0, signal: ctx.signal, name: "watermark" });
  return object;
}

const SubjectSchema = z.object({ x: z.number(), fits: z.boolean() });

/** For portrait output only a centred upright strip (one third of the width) is visible. */
export async function locateSubject(ctx: SourceContext, images: LlmImage[], intent: string): Promise<{ focusX: number; fits: boolean }> {
  const system = "You help crop wide pictures into tall ones.";
  const prompt =
    `The scene is: ${intent}\n` +
    "The picture will be shown in a tall frame that reveals only a vertical strip one third as wide as the picture, full height. " +
    "Give x = where the middle of the main subject sits across the picture width (0 is the left edge, 1 the right edge), and " +
    "fits = whether a strip centred on x still shows the relevant content. Use fits=false when the content is spread across the width " +
    "(a panorama, or two things far apart).";
  const { object } = await ctx.llm.object({ role: "visionCheap", schema: SubjectSchema, system, prompt, images, temperature: 0, signal: ctx.signal, name: "subject" });
  return { focusX: Math.min(1, Math.max(0, object.x)), fits: object.fits };
}

/**
 * Portrait focus. Landscape projects and already-upright sources skip the call. A failing vision call keeps the
 * centre (focusX null, fits true).
 */
export async function tallFocus(ctx: SourceContext, images: LlmImage[], intent: string, aspectWH: number): Promise<{ focusX: number | null; fits: boolean }> {
  if (!ctx.portrait || aspectWH <= 0.8) return { focusX: null, fits: true };
  try {
    return await locateSubject(ctx, images, intent);
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.note(`could not place the subject for the tall crop (${errText(e)}); keeping the centre`);
    return { focusX: null, fits: true };
  }
}

const DescribeSchema = z.object({
  summary: z.string(),
  frames: z.array(z.object({ onScreen: z.string(), clean: z.boolean().default(true), presenter: z.boolean().default(false) })).default([]),
});

/** Describe user media: frames with timestamps, or one picture. Padded or cut to the frame count. */
export async function describeMedia(ctx: SourceContext, images: LlmImage[], times?: number[]) {
  const system = "You describe pictures from a user's own media library so an editor can find the right shot later.";
  const prompt =
    (times ? `Frames in order, taken at ${times.map((t) => `${t.toFixed(1)} s`).join(", ")}. ` : "One picture. ") +
    "Give a one-line summary, then one entry per frame. onScreen must be concrete: the thing, place, action, any colour, count, brand or text that matters, and whether a person appears and what they are doing. " +
    "clean=false when a logo, watermark or caption is visible. presenter=true when someone talks to the camera.";
  const { object } = await ctx.llm.object({ role: "visionCheap", schema: DescribeSchema, system, prompt, images, signal: ctx.signal, name: "describe" });
  const frames = object.frames.slice(0, images.length);
  while (frames.length < images.length) frames.push({ onScreen: object.summary, clean: true, presenter: false });
  return { summary: object.summary, frames };
}

const BodySchema = z.object({ description: z.string() });

/** At most 20 words about age, build and how the hands read. Used when snapshots show the photographer's hands. */
export async function describeBody(ctx: SourceContext, portraitPath: string | null): Promise<string> {
  if (!portraitPath) return "";
  const system = "You describe a person's body for an image prompt, in plain words.";
  const prompt =
    "Write at most 20 words about this person's age, build and how their hands look. Plain words, not a feature list. " +
    "If the hands are not visible, say what hands a person like this would have.";
  const { object } = await ctx.llm.object({ role: "visionCheap", schema: BodySchema, system, prompt, images: [fileImage(portraitPath)], signal: ctx.signal, name: "body" });
  return object.description.trim().split(/\s+/).slice(0, 24).join(" ");
}

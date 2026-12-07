// Generated "phone snapshot" pictures: prompt rules, model fallback with safety softening, optional Codex engine.
import { existsSync } from "node:fs";
import { z } from "zod";
import { generateImageOpenRouter, SafetyRejection, type ImageResult } from "../core/openrouter.js";
import type { Beat, Character, Person, Shot } from "../core/types.js";
import { saveBytes, commit, type SourceContext, type Attempt } from "./context.js";
import { CodexLimitError, generateImageCodex } from "./codex.js";
import { clip, compactPicture, isAbort } from "./tools.js";
import { errText } from "./vision.js";

const STOP_WORDS = new Set(["the", "and", "with", "for", "your", "from"]);

/** True when `text` names the product: full title, or at least 60% (min 2) of its longer words. */
export function mentionsProduct(text: string, title: string): boolean {
  const t = text.toLowerCase();
  const name = title.toLowerCase().trim();
  if (!name) return false;
  if (t.includes(name)) return true;
  const words = name.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3 && !STOP_WORDS.has(w));
  if (words.length < 2) return false;
  const need = Math.max(2, Math.ceil(words.length * 0.6));
  return words.filter((w) => t.includes(w)).length >= need;
}

const PRODUCT_WORDS = /\b(?:the|this|my)\s+(?:guide|book|ebook|course|product|kit|pdf|checklist)\b/i;
const FACE_ASK = /\b(?:his|her|their|my|your|the|a|an|its|our)\s+(?:face|expression|eyes?|smile|grin|frown|head|portrait|selfie)\b|\bfacial\b/i;
const SPEAKER_NAMED = /\bthe (?:speaker|narrator)\b|\bnarrator\b/i;

export type Pov = "person" | "self" | "partner";

export interface PictureInputs {
  intent: string;
  spoken: string;
  showsSpeaker: boolean;
  character: Character | null;
  people: Person[]; // already resolved from sourceRef.people
  productTitle: string | null;
  productPictures: string[]; // existing files only
  userReference: string | null;
  body: string;
  niche: string;
  aspect: "16:9" | "9:16";
  side?: string;
  shot?: Shot;
  /** Aspect used for the prompt's framing hints (side pictures follow their panel, see sideFrame). */
  frame?: "16:9" | "9:16" | "4:5" | "1:1";
}

export interface PicturePlan {
  prompt: string;
  scene: string;
  pov: Pov;
  references: string[];
  inPicture: boolean;
  notes: string[];
  withProductReference: boolean;
  withUserReference: boolean;
  withCharacterReference: boolean;
  withPeople: string[];
  needsProductPicture: boolean;
}

/** The phone snapshot prompt: global style, point of view, scene, framing hints, context. */
const SHOT_TEXT: Record<Shot, string> = {
  wide: "Shot: a wide view of the place, taken from a few metres back. The surroundings fill the frame; any people are small, busy and unaware of the phone. No single object is the subject.",
  people: "Shot: people at a middle distance, busy with something, seen from the side or from behind, in their real surroundings. Their faces are not the subject and nobody looks at the lens.",
  object: "Shot: one thing up close, with enough of its real surroundings around it to show where it is.",
  hand: "Shot: one hand doing the action, close, with the place around it visible.",
};

export function phoneSnapshotPrompt(p: { pov: Pov; scene: string; portrait: boolean; side?: string; shot?: Shot; niche?: string; spoken?: string }): string {
  const style =
    "This must read as a raw, unedited photo from an old phone (a 2016-2017 sensor). Exposure is a little off, the white balance is clearly wrong " +
    "(warm and yellow under bulbs, cold and blue near windows or fluorescent tubes), colours are muted and flat, shadows are noisy and grainy, " +
    "and fine detail is smeared by noise reduction. Slight motion blur is fine. Framing is casual and off-centre but the subject stays readable. " +
    "The place is the one the scene names, looking exactly as it really does there, with its everyday mess and wear; if no place is named, pick the real place where this moment would happen. Nothing is staged or styled. Nobody poses or looks into the lens; anyone shown did not know they were being photographed.";

  const povText: Record<Pov, string> = {
    person:
      "Point of view: the speaker has just photographed someone from their life, from a few steps away. That person is busy with a task and is seen from the side, from behind or three-quarters. " +
      "Their face may show but is never turned to the lens and never smiling at the camera. Add a little motion blur. A doorframe or a shoulder may intrude on the frame. " +
      "The speaker is never visible and nobody else appears.",
    self:
      "Point of view: first person. The phone is held at chest or eye height, pointed at whatever the speaker is looking at. Usually no hand or body of the photographer shows at all. " +
      "A hand appears only if the scene names one; then it is exactly one free hand reaching in from the bottom or the side, never two hands, never a hand holding a phone, never someone else's hand. " +
      "That hand belongs to a specific person and shows their age and wear.",
    partner:
      "Point of view: a candid shot taken by a partner or friend a few steps away, or by a phone propped on a shelf. The speaker is busy with something, seen from behind, from the side or three-quarters, not posing, " +
      "maybe mid-word or mid-movement; a blink or a grimace is fine. Part of the view may be blocked. Whoever took it did not hold still, so there is slight blur.",
  };

  const framing: string[] = [];
  if (p.shot) framing.push(SHOT_TEXT[p.shot]);
  if (p.portrait)
    framing.push("The phone was held upright: the picture is taller than wide and filled edge to edge, with the subject in the middle.");
  else if (p.side === "left" || p.side === "right") framing.push(`The main subject sits toward the ${p.side} of the frame.`);
  else if (p.side === "centre") framing.push("The main subject sits in the centre of the frame.");

  const context: string[] = [];
  if (p.niche?.trim()) context.push(`The video is about: ${p.niche.trim()}.`);
  if (p.spoken?.trim())
    context.push(
      `Words spoken over this picture: "${clip(p.spoken.trim(), 400)}". None of this is written in the picture. Show what these words are about, looking the way it really looks in that world.`,
    );

  return [style, povText[p.pov], `Scene: ${p.scene}`, ...framing, ...context].join("\n\n");
}

/** Resolve everything about one picture into a prompt and a reference list. Pure given its inputs. */
export function planPicture(inp: PictureInputs): PicturePlan {
  const notes: string[] = [];
  const char = inp.character;
  const speakerNamed = inp.showsSpeaker || SPEAKER_NAMED.test(inp.intent);
  const charRef = char?.portraitPath && existsSync(char.portraitPath) ? char.portraitPath : null;
  const inPicture = speakerNamed && !!charRef;
  if (speakerNamed && !charRef) notes.push("the scene names the speaker but the character has no reference picture; shooting from the speaker's own point of view");

  const maxOthers = inPicture ? 1 : 2;
  const others = inp.people.filter((x) => x.picturePath && existsSync(x.picturePath)).slice(0, maxOthers);
  const peopleShown = inPicture || others.length > 0;

  const askedFace = !peopleShown && FACE_ASK.test(inp.intent);
  let intent = inp.intent;
  if (inPicture) {
    intent = intent.replace(/\b(?:the )?(?:speaker|narrator)\b/gi, char!.name);
  } else if (askedFace) {
    notes.push("the scene asks for a face but nobody has a reference picture; showing what the speaker is looking at instead");
    intent = `what the speaker is looking at, in the place these words are about: ${clip(inp.spoken, 120)}`;
  } else if (speakerNamed) {
    intent = "from the speaker's own eyes: " + intent.replace(/^\s*the speaker(?:\s*\(on camera\))?[\s,:-]*/i, "").replace(/\b(?:the )?(?:speaker|narrator)\b/gi, "the speaker (unseen, behind the phone)");
  }

  const productAbout = !!inp.productTitle && (mentionsProduct(`${inp.intent} ${inp.spoken}`, inp.productTitle) || PRODUCT_WORDS.test(inp.intent));
  const productPics = productAbout ? inp.productPictures.slice(0, Math.max(1, 3 - others.length)) : [];

  const parts: string[] = [intent];
  if (!peopleShown && inp.body && inp.shot !== "wide" && inp.shot !== "people")
    parts.push(
      `If a hand or arm of the photographer shows, it belongs to the speaker, whose body is described as: ${inp.body}. Their age shows in the hands; do not draw a generic young hand.`,
    );
  if (productAbout) {
    if (productPics.length)
      parts.push(
        `The product "${inp.productTitle}" appears exactly as in the attached product picture(s): same cover, title, colours and design, nothing invented. It lies on the speaker's table or sits in their one free hand.`,
      );
    else
      parts.push(
        `The scene is about "${inp.productTitle}", but there is no picture of it. Do not draw any stand-in object (no book, box or screen with a cover on it).`,
      );
  }

  // Position numbers for people in the reference list.
  const people: { name: string; role: string }[] = [];
  if (inPicture) people.push({ name: char!.name, role: "the speaker" });
  for (const o of others) people.push({ name: o.name, role: o.relationship || "someone from their life" });
  if (inPicture && others.length === 0) {
    parts.push(
      `The person shown must match the attached reference exactly (face, hair, skin, build and age)${char!.styleText ? `, wearing their current outfit: ${char!.styleText}` : ""}. ` +
        "Catch them in the middle of a task, not posing and not looking at the lens.",
    );
  } else if (people.length) {
    parts.push(
      "References, in the order attached: " +
        people.map((x, i) => `${i + 1}. ${x.name}${x.role ? `, ${x.role}` : ""}`).join("; ") +
        ". Each person must match their own reference. Nobody else is in the picture." +
        (inPicture ? " The photo was taken by a phone propped up nearby, or by a friend." : ""),
    );
  }
  if (speakerNamed && !inPicture) parts.push("The speaker is not in the picture: no body and no face of theirs.");
  if (inp.userReference)
    parts.push("Match the subject, setting and look of the user's attached reference picture, as seen from the speaker's phone.");

  const pov: Pov = inPicture ? "partner" : others.length ? "person" : "self";
  const scene = parts.join(" ");
  const noFace = peopleShown ? "" : "No human face anywhere in the picture, and nobody looks at the camera; any people are far away or turned away.\n\n";
  const prompt =
    noFace +
    phoneSnapshotPrompt({ pov, scene, portrait: (inp.frame ?? inp.aspect) === "9:16", side: inp.side, shot: inp.shot, niche: inp.niche, spoken: inp.spoken });

  const references = [...(inPicture ? [charRef!] : []), ...others.map((o) => o.picturePath), ...productPics, ...(inp.userReference ? [inp.userReference] : [])];
  return {
    prompt,
    scene,
    pov,
    references,
    inPicture,
    notes,
    withProductReference: productPics.length > 0,
    withUserReference: !!inp.userReference,
    withCharacterReference: inPicture,
    withPeople: others.map((o) => o.id),
    needsProductPicture: productAbout && productPics.length === 0,
  };
}

const SoftenSchema = z.object({ prompt: z.string().min(20) });

/** Ask the cheap text model to rewrite only what could trip an image filter. */
export async function softenPrompt(ctx: SourceContext, prompt: string): Promise<string> {
  const system = "You rewrite image prompts so they pass an image model's safety filter without changing the picture's style.";
  const text =
    "Rewrite the whole prompt below. Keep every instruction about style, camera, point of view and the world it takes place in. " +
    "Change only what could trip a filter: no blood, gore, wounds, bodies, violence in progress, weapons aimed at people, injured people, endangered children or anything sexual. " +
    "Imply dark content indirectly instead: an empty room afterwards, a shadow, an open door, a left-behind object, faces turned away.\n\n---\n" +
    prompt;
  const { object } = await ctx.llm.object({ role: "textCheap", schema: SoftenSchema, system, prompt: text, temperature: 0.3, timeoutMs: 45_000, signal: ctx.signal, name: "soften" });
  return object.prompt;
}

export interface MakeImageOpts {
  aspectRatio?: string;
  referencePaths?: string[];
  beatId?: string | null;
  /** Test hooks. */
  generate?: typeof generateImageOpenRouter;
  codex?: typeof generateImageCodex;
}

export const UNSAFE_MESSAGE = "every picture model refused this scene as unsafe; change the scene's picture and redo it";

/**
 * Generate one picture. Order: Codex CLI (when settings.codex.images), the chosen image model, the fallback model.
 * Without an OpenRouter key only Codex is tried; a Codex usage limit is thrown at once as CodexLimitError.
 * On safety rejections a second round retries the models with a softened prompt (written once and reused).
 */
export async function makeImage(ctx: SourceContext, prompt: string, opts: MakeImageOpts = {}): Promise<ImageResult & { engine: string }> {
  const { settings } = ctx;
  const gen = opts.generate ?? generateImageOpenRouter;
  const codex = opts.codex ?? generateImageCodex;
  const models = [...new Set([settings.models.image, settings.models.imageFallback].filter(Boolean))];
  const record = (r: { model: string; usd: number; estimated: boolean }) =>
    ctx.cost({ model: r.model, usd: r.estimated && !r.usd ? settings.prices.imageUsd : r.usd, beatId: opts.beatId ?? null, estimated: r.estimated });

  let lastError: unknown = null;
  let safetySeen = false;
  let softened: string | null = null;
  const soften = async () => (softened ??= await softenPrompt(ctx, prompt));

  if (settings.codex.images) {
    // A refusal retries once with the softened prompt. Any other failure goes straight to the backup (or fails):
    // a second Codex try costs up to 3.5 minutes and the source queue already retries the scene.
    let p = prompt;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (ctx.signal.aborted) throw new Error("cancelled");
        const r = await codex(p, {
          referencePaths: opts.referencePaths,
          aspectRatio: opts.aspectRatio,
          signal: ctx.signal,
          codexHome: settings.codex.codexHome,
          model: settings.codex.imageModel,
          effort: settings.codex.imageEffort,
          onWait: () => ctx.holdWatchdog?.(),
        });
        ctx.cost({ model: "codex/image", usd: 0, beatId: opts.beatId ?? null, estimated: false, coveredBy: "codex plan" });
        return { bytes: r.bytes, mediaType: r.mediaType, ext: r.ext, usd: 0, estimated: false, model: "codex/image", engine: "codex" };
      } catch (e) {
        if (isAbort(e, ctx.signal)) throw e;
        // The plan is at its limit: another try or another scene would fail the same way.
        if (e instanceof CodexLimitError) throw e;
        lastError = e;
        const refused = e instanceof SafetyRejection;
        if (refused) safetySeen = true;
        if (attempt === 0 && refused) {
          try {
            ctx.note("Codex refused the scene; trying a gentler wording");
            p = await soften();
            continue;
          } catch (se) {
            if (isAbort(se, ctx.signal)) throw se;
          }
        }
        if (settings.keys.openRouter) ctx.note(`Codex image generation failed (${errText(e).slice(0, 100)}); using ${models[0]}`);
        break;
      }
    }
    // Without an OpenRouter key Codex is the only picture engine, so its error is the answer.
    if (!settings.keys.openRouter) {
      if (lastError instanceof SafetyRejection) throw new Error(UNSAFE_MESSAGE);
      throw lastError instanceof Error ? lastError : new Error("picture generation failed");
    }
  }

  const round = async (p: string): Promise<(ImageResult & { engine: string }) | null> => {
    for (let i = 0; i < models.length; i++) {
      if (ctx.signal.aborted) throw new Error("cancelled");
      try {
        const r = await gen(settings.keys.openRouter, {
          model: models[i],
          prompt: p,
          aspectRatio: opts.aspectRatio,
          referencePaths: opts.referencePaths,
          signal: ctx.signal,
        });
        record(r);
        return { ...r, engine: "openrouter" };
      } catch (e) {
        if (isAbort(e, ctx.signal)) throw e;
        lastError = e;
        if (e instanceof SafetyRejection) safetySeen = true;
        else if (models[i + 1]) ctx.note(`${models[i]} failed (${errText(e).slice(0, 100)}); trying ${models[i + 1]}`);
      }
    }
    return null;
  };

  const first = await round(prompt);
  if (first) return first;

  if (safetySeen) {
    let gentler: string;
    try {
      if (!softened) ctx.note("the picture model refused the scene; trying a gentler wording");
      gentler = await soften();
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      throw lastError instanceof Error ? lastError : new Error(errText(e));
    }
    const second = await round(gentler);
    if (second) return second;
  }
  if (lastError instanceof SafetyRejection) throw new Error(UNSAFE_MESSAGE);
  throw lastError instanceof Error ? lastError : new Error("picture generation failed");
}

/** Resolve inputs for a beat from the project, character and sourceRef. */
export async function pictureInputs(ctx: SourceContext, beat: Beat, overrides: Partial<PictureInputs> = {}): Promise<PictureInputs> {
  const ref = beat.sourceRef;
  let userReference: string | null = null;
  const redo = typeof ref.redoReference === "string" ? (ref.redoReference as string) : null;
  if (redo) {
    const abs = ctx.store.path(redo);
    if (existsSync(abs)) userReference = abs;
    else ctx.note("the reference picture you attached is missing; continuing without it");
  }
  const linked = ctx.character?.people ?? [];
  const people: Person[] = [];
  for (const id of ref.people ?? []) {
    const person = linked.find((p) => p.id === id);
    if (!person) ctx.note(`person ${id} is not linked to this character; skipping`);
    else if (!person.picturePath || !existsSync(person.picturePath)) ctx.note(`${person.name} has no picture file; skipping`);
    else people.push(person);
  }
  const product = ctx.project.product;
  const productPictures = product?.imagePath && existsSync(ctx.store.path(product.imagePath)) ? [ctx.store.path(product.imagePath)] : [];
  const needBody = !ref.showsSpeaker && people.length === 0;
  return {
    intent: beat.intent,
    spoken: beat.text,
    showsSpeaker: ref.showsSpeaker === true,
    character: ctx.character,
    people,
    productTitle: product?.title ?? null,
    productPictures,
    userReference,
    body: needBody ? await ctx.bodyDescription() : "",
    niche: ctx.niche,
    aspect: ctx.aspect,
    side: ref.side,
    shot: ref.shot,
    ...overrides,
  };
}

/**
 * Generate the beat's picture and commit it. Animation is not done here: the sourcing step animates finished stills
 * in its own lane, so a picture slot never waits on Muse.
 */
export async function generatePicture(ctx: SourceContext, beat: Beat): Promise<Attempt> {
  const inp = await pictureInputs(ctx, beat);
  const plan = planPicture(inp);
  for (const n of plan.notes) ctx.note(n);
  if (plan.needsProductPicture) ctx.notice(`"${inp.productTitle}" has no picture, so no stand-in is drawn; add a product picture to show it`);
  const img = await makeImage(ctx, plan.prompt, { aspectRatio: ctx.aspect, referencePaths: plan.references, beatId: beat.id });
  const stored = await compactPicture(img, ctx.signal);
  const file = saveBytes(ctx, beat.id, stored.ext, stored.bytes);
  commit(ctx, beat, file, "ai_image", {
    model: img.model,
    prompt: plan.scene,
    withUserReference: plan.withUserReference,
    withProductReference: plan.withProductReference,
    withCharacterReference: plan.withCharacterReference,
    withPeople: plan.withPeople,
  });
  return { ok: true };
}

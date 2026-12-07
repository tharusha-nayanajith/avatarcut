import type { Aspect, Beat, BeatKind, CtaSlot, FaceBox, Move, Pace, PlugStyle, Project, Side, Timing } from "../core/types.js";
import { buildCaptionCues, timingToWords, type CaptionCue } from "./captions.js";
import { DEFAULT_SUBTITLE_STYLE, DEFAULT_TEXT_LOOK, DEFAULT_FONT, portraitTextLook, type SubtitleStyle, type TextLook } from "../remotion/looks.js";
import { qrMatrix } from "../remotion/qr.js";

// Pure: turns beats + timing + project into the props of the Remotion composition. Also imported by the bundle
// (sequencing maths), so it must not touch node or browser APIs.

export const FPS = 30;
export const SUBSCRIBE_MS = 4600;
export const TAIL_FRAMES = 15;
export const BED_MS = 30000;
export const BED_REL = "_assets/roomtone.mp3";
export const BED_VOLUME = 0.12;
export const MAX_LABEL_CHARS = 60;

export const frameOf = (ms: number, fps = FPS) => Math.round((ms * fps) / 1000);
export const compositionFrames = (durationMs: number, fps = FPS) => Math.ceil((durationMs / 1000) * fps) + TAIL_FRAMES;
export const frameSize = (aspect: Aspect) => (aspect === "9:16" ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 });

// --------------------------------------------------------------------------------------------- types

export interface TimelineOverlay {
  rel: string;
  isVideo: boolean;
  durationMs: number;
  focusX: number | null;
  missing: boolean;
}

export interface TimelineBeat {
  id: string;
  idx: number;
  startMs: number;
  endMs: number;
  kind: BeatKind;
  assetRel: string | null;
  isVideo: boolean;
  assetDurationMs: number;
  /** The asset is expected but not on disk: draw a plain placeholder. */
  missing: boolean;
  sourceLabel: string | null;
  avatarClipRel: string | null;
  avatarClipMs: number;
  avatarClipOffsetMs: number;
  avatarStillRel: string | null;
  overlayRel: string | null;
  overlays: TimelineOverlay[];
  speakerSide: "left" | "right";
  presenter: boolean;
  avatarWide: boolean;
  face: FaceBox | null;
  emphasis: boolean;
  isProductCta: boolean;
  webLook: { ground: "white" | "dark"; move: "wiggle" | "in" | "out" } | null;
  chapter: string | null;
  caption: string | null;
  move: Move;
  pace: Pace | null;
  whiteMid: number | null;
  focusX: number | null;
  intent: string;
}

export interface PlugPart {
  startMs: number;
  endMs: number;
  style: PlugStyle;
  /** The beat goes on after the plug sentences end. */
  runsOn: boolean;
}

export interface SubscribeSlot {
  startMs: number;
  endMs: number;
}

export interface TimelineCta {
  title: string;
  url: string | null;
  domain: string | null;
  imageRel: string | null;
  /** Square module matrix as rows of "0"/"1", or null when no code is shown. */
  qr: string[] | null;
  look: { style: PlugStyle; always: boolean; mood: "dark" | "light"; accent: string };
  posterRel: string | null;
  more: { title: string; url: string | null; imageRel: string | null }[];
}

export interface Timeline {
  fps: number;
  width: number;
  height: number;
  aspect: Aspect;
  durationMs: number;
  mode: "static" | "url";
  baseUrl: string;
  audioRel: string | null;
  bedRel: string;
  bedMs: number;
  beats: TimelineBeat[];
  captions: CaptionCue[] | null;
  cta: TimelineCta | null;
  plugs: PlugPart[];
  transitionMs: 0;
  lipOffsetMs: number;
  fontFamily: string;
  subtitleStyle: SubtitleStyle;
  textLook: TextLook;
  splitSide: "left" | "right";
  subscribe: SubscribeSlot[];
}

export interface TimelineInput {
  project: Project;
  beats: Beat[];
  timing: Timing | null;
  ctaSlots: CtaSlot[];
  voiceRel?: string | null;
  voiceMs?: number;
  lipOffsetMs?: number;
  captions?: boolean;
  mode?: "static" | "url";
  baseUrl?: string;
  /** File check for project-relative paths. Without it every path counts as present. */
  assetInfo?: (rel: string) => { exists: boolean; durationMs?: number };
  fontFamily?: string;
  subtitleStyle?: SubtitleStyle;
  textLook?: TextLook;
}

export interface TimelineResult {
  timeline: Timeline;
  warnings: string[];
}

// --------------------------------------------------------------------------------------------- helpers

const VIDEO_EXT = /\.(mp4|mov|webm|mkv|m4v)$/i;
export const isVideoPath = (p: string) => VIDEO_EXT.test(p);
const fwd = (p: string) => p.split("\\").join("/");

/** Where the picture's subject sits: explicit number, else the side word, else unknown. */
export function focusXOf(ref: { focusX?: number | null; side?: Side }): number | null {
  if (typeof ref.focusX === "number" && Number.isFinite(ref.focusX)) return Math.min(1, Math.max(0, ref.focusX));
  if (ref.side === "left") return 0.25;
  if (ref.side === "centre") return 0.5;
  if (ref.side === "right") return 0.75;
  return null;
}

/** Visible width fraction used when a wide picture is cropped into a tall frame: (9/16)^2. */
export const TALL_CROP_W = (9 / 16) ** 2;
/** CSS object-position x (0..1) so the subject at focusX stays inside a tall crop. */
export function objectPositionX(focusX: number, w = TALL_CROP_W): number {
  return Math.min(1, Math.max(0, (focusX - w / 2) / (1 - w)));
}

/** Merge beats that hold the previous beat's picture into that beat. Avatar beats never take part. */
export function mergeHeldBeats(beats: Beat[]): Beat[] {
  const out: Beat[] = [];
  for (const b of [...beats].sort((x, y) => x.idx - y.idx)) {
    const prev = out[out.length - 1];
    const holds = !!b.sourceRef.holdOf && b.kind !== "avatar";
    if (holds && prev && prev.kind !== "avatar") out[out.length - 1] = { ...prev, endMs: Math.max(prev.endMs, b.endMs) };
    else out.push(b);
  }
  return out;
}

const QR_SPOKEN = /\b(qr|square|scan|point (?:your|the) (?:phone|camera)|code on (?:the )?screen|on[- ]screen code)\b/i;
export const isQrSpoken = (text: string) => QR_SPOKEN.test(text);

export function domainOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).host.replace(/^www\./, "");
  } catch {
    return url.replace(/^[a-z]+:\/\//i, "").split("/")[0] || null;
  }
}

export function slugify(s: string, fallback = "video"): string {
  const t = s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  return t || fallback;
}

// --------------------------------------------------------------------------------------------- plugs and subscribe

export function plugWindows(
  beats: Pick<Beat, "id" | "kind" | "startMs" | "endMs" | "sourceRef">[],
  slots: CtaSlot[],
  timing: Timing | null,
  product: Project["product"] | null | undefined,
): PlugPart[] {
  const sentenceEnd = (idx: number | null) => (idx == null ? null : (timing?.sentences.find((s) => s.idx === idx)?.endMs ?? null));
  const productSlots = slots.filter((s) => s.slot === "product");
  // `at` is the beat's place in the list, so plug scenes that follow each other join even across the pause
  // between sentences: the card then slides in once and stays up for the whole plug.
  const windows: (PlugPart & { at: number })[] = [];
  for (const [at, b] of beats.entries()) {
    const slot = productSlots.find((s) => s.beatId === b.id) ?? productSlots.find((s) => overlapsRange(b.sourceRef.fromIdx, b.sourceRef.toIdx, s.fromSentenceIdx, s.toSentenceIdx));
    const flagged = b.sourceRef.plug === true || !!b.sourceRef.plugStyle || !!slot;
    if (!flagged) continue;
    let end = b.endMs;
    let runsOn = false;
    if (slot) {
      const lastSentenceEnd = sentenceEnd(slot.toSentenceIdx ?? slot.fromSentenceIdx);
      if (lastSentenceEnd != null && lastSentenceEnd > b.startMs) {
        end = Math.min(b.endMs, lastSentenceEnd);
        runsOn = b.endMs > lastSentenceEnd;
      }
    }
    const style: PlugStyle = product?.plugAlways ? (product.plugStyle ?? "card") : (b.sourceRef.plugStyle ?? product?.plugStyle ?? "card");
    windows.push({ startMs: b.startMs, endMs: end, style, runsOn, at });
  }
  windows.sort((a, b) => a.startMs - b.startMs);
  const merged: (PlugPart & { at: number })[] = [];
  for (const w of windows) {
    const p = merged[merged.length - 1];
    if (p && p.style === w.style && (w.startMs <= p.endMs + 50 || w.at === p.at + 1)) {
      p.endMs = Math.max(p.endMs, w.endMs);
      p.runsOn = w.runsOn;
      p.at = w.at;
    } else merged.push({ ...w });
  }
  return merged.map(({ at: _at, ...w }) => w);
}

function overlapsRange(a0?: number, a1?: number, b0?: number | null, b1?: number | null): boolean {
  if (a0 == null || a1 == null || b0 == null) return false;
  const e = b1 ?? b0;
  return a0 <= e && b0 <= a1;
}

/** Subscribe slots: start of the first sentence to the end of the last. Slots that are not resolved are skipped. */
export function subscribeSlots(slots: CtaSlot[], timing: Timing | null): SubscribeSlot[] {
  if (!timing) return [];
  const out: SubscribeSlot[] = [];
  for (const s of slots) {
    if (s.slot !== "subscribe" || s.fromSentenceIdx == null) continue;
    const from = timing.sentences.find((x) => x.idx === s.fromSentenceIdx);
    const to = timing.sentences.find((x) => x.idx === (s.toSentenceIdx ?? s.fromSentenceIdx)) ?? from;
    if (!from || !to) continue;
    out.push({ startMs: from.startMs, endMs: Math.max(to.endMs, from.startMs + 1000) });
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

// --------------------------------------------------------------------------------------------- sequencing

export interface SeqEntry {
  /** First frame of the sequence. */
  from: number;
  duration: number;
  /** Frames between the sequence start and (startMs - lipOffset); avatar clip alignment. 0 for others. */
  lead: number;
}

/**
 * Where each beat's sequence sits on the timeline (spec B4). Hard cuts, each beat ends where the next starts.
 * An avatar beat starts lipOffsetMs early. When the previous avatar clip would run out before the next beat's own
 * start, the next picture lands up to 3 frames before the clip finishes so a frozen last frame never shows.
 */
export function buildSequence(
  beats: Pick<TimelineBeat, "kind" | "startMs" | "endMs" | "avatarClipRel" | "avatarClipMs" | "avatarClipOffsetMs">[],
  totalFrames: number,
  lipOffsetMs: number,
  fps = FPS,
): SeqEntry[] {
  const n = beats.length;
  const starts: number[] = [];
  const clipEnd: (number | null)[] = [];
  const leadStart: number[] = [];
  const hasClip = (b: (typeof beats)[number]) => b.kind === "avatar" && !!b.avatarClipRel && b.avatarClipMs > 0;
  for (let i = 0; i < n; i++) {
    const b = beats[i];
    const own = i === 0 ? 0 : b.kind === "avatar" ? frameOf(Math.max(0, b.startMs - lipOffsetMs), fps) : frameOf(b.startMs, fps);
    leadStart.push(b.kind === "avatar" ? frameOf(Math.max(0, b.startMs - lipOffsetMs), fps) : own);
    let start = own;
    if (i > 0) {
      const p = beats[i - 1];
      const pe = clipEnd[i - 1];
      if (hasClip(p) && pe != null && pe < own) start = Math.max(starts[i - 1] + 1, Math.min(own, pe - 3));
    }
    starts.push(start);
    if (hasClip(b)) {
      const clipFrames = frameOf(b.avatarClipMs, fps) - 1;
      clipEnd.push(Math.min(frameOf(b.startMs - b.avatarClipOffsetMs, fps) + clipFrames, frameOf(b.endMs, fps) + 4));
    } else clipEnd.push(null);
  }
  return beats.map((b, i) => {
    const from = starts[i];
    const end = i < n - 1 ? starts[i + 1] : Math.max(frameOf(b.endMs, fps), totalFrames, clipEnd[i] ?? 0);
    return { from, duration: Math.max(1, end - from), lead: b.kind === "avatar" ? Math.max(0, leadStart[i] - from) : 0 };
  });
}

// --------------------------------------------------------------------------------------------- the builder

export function buildTimeline(input: TimelineInput): TimelineResult {
  const { project, timing } = input;
  const warnings: string[] = [];
  const aspect = project.aspect;
  const { width, height } = frameSize(aspect);
  const info: (rel: string) => { exists: boolean; durationMs?: number } = input.assetInfo ?? (() => ({ exists: true }));

  const merged = mergeHeldBeats(input.beats);
  const plugs = plugWindows(merged, input.ctaSlots, timing, project.product);
  const plugBeatIds = new Set<string>();
  for (const b of merged) {
    if (b.sourceRef.plug === true || b.sourceRef.plugStyle || input.ctaSlots.some((s) => s.slot === "product" && s.beatId === b.id)) plugBeatIds.add(b.id);
  }

  const beats: TimelineBeat[] = merged.map((b, i) => {
    const r = b.sourceRef;
    const isAvatar = b.kind === "avatar";
    const rel = (p: string | null | undefined) => (p ? fwd(p) : null);
    const check = (p: string | null): { exists: boolean; durationMs?: number } => (p ? info(p) : { exists: false });

    const assetRel = isAvatar ? null : rel(b.assetPath);
    const assetInfo = check(assetRel);
    const isVideo = !!assetRel && isVideoPath(assetRel);
    const missing = !isAvatar && (!assetRel || !assetInfo.exists);
    if (missing) warnings.push(`beat ${b.idx + 1}: ${assetRel ? `file missing (${assetRel})` : "no picture sourced"}, showing a placeholder`);

    let avatarClipRel = isAvatar ? rel(b.assetPath) : null;
    if (avatarClipRel && !info(avatarClipRel).exists) {
      warnings.push(`beat ${b.idx + 1}: avatar clip missing (${avatarClipRel}), using the still portrait`);
      avatarClipRel = null;
    }
    const avatarStillRel = isAvatar ? rel(b.shotPath) : null;
    if (isAvatar && !avatarClipRel && !(avatarStillRel && info(avatarStillRel).exists)) warnings.push(`beat ${b.idx + 1}: no avatar clip or still portrait, showing a placeholder`);

    const overlays: TimelineOverlay[] = [];
    if (isAvatar) {
      for (const o of r.overlays ?? []) {
        const p = fwd(o.path);
        const inf = info(p);
        overlays.push({ rel: p, isVideo: o.isVideo ?? isVideoPath(p), durationMs: o.clipMs ?? inf.durationMs ?? 0, focusX: o.focusX ?? null, missing: !inf.exists });
      }
      if (!overlays.length && b.overlayPath) {
        const p = fwd(b.overlayPath);
        const inf = info(p);
        overlays.push({ rel: p, isVideo: isVideoPath(p), durationMs: inf.durationMs ?? 0, focusX: null, missing: !inf.exists });
      }
    }
    const isPlug = plugBeatIds.has(b.id);
    const hasOverlay = overlays.length > 0 && !isPlug;

    const assigned = r.assigned;
    const own = !!assigned?.title && /^your\b/i.test(assigned.title);
    let sourceLabel: string | null = null;
    if (project.textOnScreen && b.kind === "yt_clip" && assigned && !own) {
      const t = (assigned.channel || assigned.title || "").trim();
      sourceLabel = t ? t.slice(0, MAX_LABEL_CHARS) : null;
    }

    const move: Move = r.move ?? (r.face ?? null ? "push" : i % 2 === 0 ? "push" : "pull");
    const face = r.face ?? null;
    return {
      id: b.id,
      idx: b.idx,
      startMs: b.startMs,
      endMs: b.endMs,
      kind: b.kind,
      assetRel,
      isVideo,
      assetDurationMs: r.clipMs ?? assetInfo.durationMs ?? 0,
      missing,
      sourceLabel,
      avatarClipRel,
      avatarClipMs: isAvatar ? (r.clipMs ?? info(avatarClipRel ?? "").durationMs ?? 0) : 0,
      avatarClipOffsetMs: isAvatar ? (r.clipOffsetMs ?? 0) : 0,
      avatarStillRel,
      overlayRel: hasOverlay ? overlays[0].rel : null,
      overlays: hasOverlay ? overlays : [],
      speakerSide: r.speakerSide ?? "left",
      presenter: !!r.presenter && hasOverlay,
      avatarWide: isAvatar && aspect === "9:16" && r.clipAspect === "16:9",
      face,
      emphasis: !!r.emphasis,
      isProductCta: isPlug,
      webLook: b.kind === "image_search" ? (r.webLook ?? { ground: "dark", move: "wiggle" }) : null,
      chapter: r.chapter?.trim() || null,
      caption: r.caption?.trim() || null,
      move,
      pace: r.pace ?? null,
      whiteMid: typeof r.whiteMid === "number" ? r.whiteMid : null,
      focusX: focusXOf(r),
      intent: b.intent,
    };
  });

  // Voice length and subtitle sync.
  const voiceMs = input.voiceMs ?? timing?.durationMs ?? 0;
  const words = timing ? timingToWords(timing.sentences) : [];
  const lastWordEnd = words.length ? words[words.length - 1].endMs : 0;
  if (voiceMs && lastWordEnd && Math.abs(voiceMs - (lastWordEnd + 400)) > 600) {
    warnings.push(`voice track (${(voiceMs / 1000).toFixed(1)} s) differs from the last word (${(lastWordEnd / 1000).toFixed(1)} s) by more than 0.6 s; consider re-running timing`);
  }
  const lastBeatEnd = beats.length ? beats[beats.length - 1].endMs : 0;
  const durationMs = Math.max(voiceMs, lastBeatEnd);

  // Captions: off by setting, or suppressed where a beat shows its own on-screen text.
  let captions: CaptionCue[] | null = null;
  if (input.captions !== false && words.length) {
    const textBeats = beats.filter((b) => b.kind !== "avatar" && (b.chapter || b.caption));
    captions = buildCaptionCues(words, aspect).filter((c) => {
      const mid = (c.startMs + c.endMs) / 2;
      return !textBeats.some((b) => mid >= b.startMs && mid < b.endMs);
    });
  }

  // Product call to action.
  let cta: TimelineCta | null = null;
  const product = project.product;
  if (product && plugs.length) {
    const plugText = input.ctaSlots.filter((s) => s.slot === "product").map((s) => s.text).join(" ");
    const showQr = !!product.url && (aspect === "16:9" || isQrSpoken(plugText));
    let qr: string[] | null = null;
    if (showQr && product.url) {
      try {
        qr = qrMatrix(product.url).map((row) => row.map((v) => (v ? "1" : "0")).join(""));
      } catch (e) {
        warnings.push(`QR code skipped: ${(e as Error).message}`);
      }
    }
    const imageRel = product.imagePath ? fwd(product.imagePath) : null;
    cta = {
      title: product.title,
      url: product.url ?? null,
      domain: domainOf(product.url),
      imageRel,
      qr,
      look: { style: product.plugStyle ?? "card", always: !!product.plugAlways, mood: "dark", accent: "#ffd60a" },
      posterRel: null,
      more: [],
    };
  } else if (plugs.length && !product) warnings.push(`plug scenes exist but the project has no product; the plug is not drawn. Set it with "avatarcut product set ${project.id} --title ... --url ... --image ..." (or save one for every new project with "avatarcut product set --default ...")`);

  const timeline: Timeline = {
    fps: FPS,
    width,
    height,
    aspect,
    durationMs,
    mode: input.mode ?? "url",
    baseUrl: input.baseUrl ?? "",
    audioRel: input.voiceRel ?? null,
    bedRel: BED_REL,
    bedMs: BED_MS,
    beats,
    captions,
    cta,
    plugs: cta ? plugs : [],
    transitionMs: 0,
    lipOffsetMs: input.lipOffsetMs ?? 0,
    fontFamily: input.fontFamily ?? DEFAULT_FONT,
    subtitleStyle: input.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE,
    textLook: input.textLook ?? (aspect === "9:16" ? portraitTextLook() : DEFAULT_TEXT_LOOK),
    splitSide: "left",
    subscribe: subscribeSlots(input.ctaSlots, timing),
  };
  return { timeline, warnings };
}

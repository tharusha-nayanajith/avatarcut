// Pure geometry and motion maths for the scene layouts (spec 4, B4-B6). No React, so tests can import it.
import type { FaceBox, Move } from "../core/types.js";

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeOutCubic = (t: number) => 1 - (1 - clamp(t, 0, 1)) ** 3;
export const easeOutQuad = (t: number) => 1 - (1 - clamp(t, 0, 1)) ** 2;
export const easeInOutCubic = (t: number) => {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
};
export const easeOutBack = (t: number, s = 1.70158) => {
  const x = clamp(t, 0, 1) - 1;
  return 1 + (s + 1) * x ** 3 + s * x ** 2;
};

/** Used when the avatar step could not locate a face. */
export const DEFAULT_FACE: FaceBox = { x: 0.38, y: 0.08, w: 0.24, h: 0.3 };
export const faceOf = (f: FaceBox | null | undefined): FaceBox => f ?? DEFAULT_FACE;
export const faceCentre = (f: FaceBox) => ({ x: f.x + f.w / 2, y: f.y + f.h / 2 });

// ---------------------------------------------------------------- still pictures

/** Total zoom travel of a push or pull over a scene. */
export const stillTravel = (seconds: number) => clamp(0.02 * seconds, 0.05, 0.25);

/** Default move when the planner gave none: push on even scene indices, pull on odd, always push with a face. */
export function defaultMove(index: number, hasFace: boolean): Move {
  if (hasFace) return "push";
  return index % 2 === 0 ? "push" : "pull";
}

export interface MoveState {
  scale: number;
  /** Translate as percent of the element size. */
  tx: number;
  ty: number;
}

/**
 * Camera move of a still. `p` is progress through the scene (0..1), `s` seconds since the scene start.
 * push: 1 -> 1+travel; pull: 1+travel -> 1; float: base 1.2 with breathing (17 s), x drift (9 s), y drift (13 s).
 */
export function stillMove(move: Move, p: number, s: number, seconds: number, index: number): MoveState {
  const travel = stillTravel(seconds);
  const q = clamp(p, 0, 1);
  switch (move) {
    case "push":
      return { scale: 1 + travel * q, tx: 0, ty: 0 };
    case "pull":
      return { scale: 1 + travel * (1 - q), tx: 0, ty: 0 };
    case "float": {
      const dir = index % 2 === 0 ? 1 : -1;
      return {
        scale: 1.2 + 0.012 * Math.sin((2 * Math.PI * s) / 17),
        tx: dir * 1.6 * Math.sin((2 * Math.PI * s) / 9),
        ty: 1.1 * Math.sin((2 * Math.PI * s) / 13),
      };
    }
    default:
      return { scale: 1, tx: 0, ty: 0 };
  }
}

/** Web picture card: keep the card edge inside the safe area (card is 84% of the frame, safe area 96%). */
export const WEB_CARD_FRAC = 0.84;
export const WEB_SAFE_FRAC = 0.96;
export function webCardMove(move: Move, p: number, s: number, seconds: number): MoveState {
  const maxTravel = WEB_SAFE_FRAC / WEB_CARD_FRAC - 1;
  const travel = Math.min(maxTravel, stillTravel(seconds));
  const q = clamp(p, 0, 1);
  if (move === "push") return { scale: 1 + travel * q, tx: 0, ty: 0 };
  if (move === "pull") return { scale: 1 + travel * (1 - q), tx: 0, ty: 0 };
  if (move === "float") return { scale: 1 + travel / 2, tx: 0.8 * Math.sin((2 * Math.PI * s) / 9), ty: 0.5 * Math.sin((2 * Math.PI * s) / 13) };
  return { scale: 1, tx: 0, ty: 0 };
}

export function webLookMove(m: "wiggle" | "in" | "out" | undefined): Move {
  return m === "in" ? "push" : m === "out" ? "pull" : "float";
}

/** Gentle zoom behind chapter and caption cards: even scene index zooms in, odd zooms out. */
export function cardZoom(p: number, seconds: number, index: number): number {
  const travel = clamp(0.005 * seconds, 0.01, 0.06);
  const q = clamp(p, 0, 1);
  return index % 2 === 0 ? 1 + travel * q : 1 + travel * (1 - q);
}

/** Slow push on a held last frame of a clip. */
export function holdPush(p: number, seconds: number): number {
  return 1 + clamp(0.005 * seconds, 0.01, 0.1) * clamp(p, 0, 1);
}

// ---------------------------------------------------------------- video clips

export interface ClipPlan {
  /** Frames played at `rate` from the clip start. */
  playFrames: number;
  rate: number;
  /** Frames held on the last playable frame after the play phase. */
  holdFrames: number;
  /** Source frame index shown during the hold. */
  holdFrame: number;
}

/**
 * Fit a clip into a scene. Longer clip: just cut. Shorter clip: ratio < 0.5 plays at 0.5x for min(scene, 2x clip)
 * then holds the last playable frame; ratio >= 0.5 plays slowed to fit.
 */
export function planClip(clipFrames: number, sceneFrames: number): ClipPlan {
  const scene = Math.max(1, sceneFrames - 1);
  if (clipFrames <= 0 || clipFrames >= scene) return { playFrames: sceneFrames, rate: 1, holdFrames: 0, holdFrame: 0 };
  const ratio = clipFrames / scene;
  if (ratio < 0.5) {
    const play = Math.min(sceneFrames, clipFrames * 2);
    return { playFrames: play, rate: 0.5, holdFrames: Math.max(0, sceneFrames - play), holdFrame: Math.max(0, clipFrames - 2) };
  }
  return { playFrames: sceneFrames, rate: Math.max(0.5, ratio), holdFrames: 0, holdFrame: 0 };
}

// ---------------------------------------------------------------- avatar scenes

/** Face push-in: 1 -> 1.14 over max(1 s, 45% of the scene) with cubic in-out, back to 1 from 85% if time allows. */
export function emphasisScale(frame: number, durationFrames: number, fps: number): number {
  const rise = Math.max(fps, 0.45 * durationFrames);
  const up = easeInOutCubic(frame / rise);
  let s = 1 + 0.14 * up;
  const backStart = 0.85 * durationFrames;
  if (backStart > rise && frame > backStart) {
    const t = (frame - backStart) / Math.max(1, durationFrames - backStart);
    s = 1 + 0.14 * (1 - easeInOutCubic(t));
  }
  return s;
}

/** Scenes of 20 s or more with no emphasis drift by 8% in and out. */
export function driftScale(frame: number, durationFrames: number, fps: number): number {
  if (durationFrames / fps < 20) return 1;
  return 1 + 0.08 * Math.sin((Math.PI * clamp(frame / durationFrames, 0, 1)));
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Landscape split: the speaker's half is `halfW` wide and `h` tall. The media is shown 2x wide and shifted so the
 * face centre sits in the middle of the half; the shift is clamped so the media still covers the half.
 */
export function splitLandscapeRect(face: FaceBox, halfW: number, h: number): Rect {
  const width = halfW * 2;
  const c = faceCentre(face);
  const left = clamp(0.5 * halfW - c.x * width, -(width - halfW), 0);
  return { left, top: 0, width, height: h };
}

/**
 * Portrait split: the speaker's half is `w` wide and `halfH` tall. A tall clip is 200% tall and shifted so the face
 * centre sits at 25% of the half height; a wide clip is half-height x 16/9 wide and shifted to centre the face.
 */
export function splitPortraitRect(face: FaceBox, w: number, halfH: number, wide: boolean): Rect {
  const c = faceCentre(face);
  if (wide) {
    const width = (halfH * 16) / 9;
    const left = clamp(w / 2 - c.x * width, Math.min(0, w - width), 0);
    return { left, top: 0, width, height: halfH };
  }
  const height = halfH * 2;
  const top = clamp(0.25 * halfH - c.y * height, -(height - halfH), 0);
  return { left: 0, top, width: w, height };
}

/** Presenter window: box position/size from the short side of the frame. */
export function presenterWindow(frameW: number, frameH: number) {
  const short = Math.min(frameW, frameH);
  const width = 0.33 * short;
  const margin = 0.045 * short;
  return {
    width,
    height: 1.5 * width,
    left: frameW - margin - width,
    top: margin,
    radius: 0.11 * width,
    border: Math.max(3, 0.006 * short),
  };
}

/**
 * Speaker inside the presenter window: zoomed so the face height is about 0.34 of the window (zoom clamped 1..1.8)
 * with the face centre 40% down, kept covering the window. `aspect` is clip width over height.
 */
export function presenterRect(face: FaceBox, winW: number, winH: number, aspect: number): Rect {
  const coverH = Math.max(winH, winW / aspect);
  const wantH = (0.34 * winH) / Math.max(0.05, face.h);
  const height = clamp(wantH, coverH, Math.max(coverH, 1.8 * winH));
  const width = height * aspect;
  const c = faceCentre(face);
  const left = clamp(0.5 * winW - c.x * width, winW - width, 0);
  const top = clamp(0.4 * winH - c.y * height, winH - height, 0);
  return { left, top, width, height };
}

/** Seam thickness for split views. */
export const seamPx = (frameW: number, frameH: number) => Math.max(3, Math.round(0.006 * Math.min(frameW, frameH)));

// ---------------------------------------------------------------- text overlays

/** Chapter / caption text fade: 0.2 s to 1.4 s, quadratic ease-out. */
export function textFade(tSec: number): number {
  return easeOutQuad((tSec - 0.2) / 1.2);
}

export const chapterSize = (portrait: boolean) => (portrait ? 66 : 72);
export const captionSize = (portrait: boolean) => (portrait ? 72 : 84);

// ---------------------------------------------------------------- plug

/** Card entry: slide 0.55 s cubic ease-out (rising 40% of the frame height) plus a 0.3 s fade. */
export function cardEnter(tSec: number) {
  const slide = easeOutCubic(tSec / 0.55);
  return { rise: (1 - slide) * 0.4, opacity: clamp(tSec / 0.3, 0, 1) };
}

/** Card tilt: 7 degrees at the start, settling into +/-1.6 degrees sway (7 s period); bob 0.4% of the height (5.5 s). */
export function cardTilt(tSec: number) {
  const settle = easeOutCubic(tSec / 0.9);
  const sway = 1.6 * Math.sin((2 * Math.PI * tSec) / 7);
  return { deg: lerp(7, sway, settle), bob: 0.004 * Math.sin((2 * Math.PI * tSec) / 5.5) };
}

/** Poster element slide-ins, staggered. */
export const POSTER_STAGGER = [0.1, 0.18, 0.22, 0.38, 0.5, 0.6, 0.62, 0.65] as const;
export const posterIn = (tSec: number, i: number) => easeOutBack((tSec - POSTER_STAGGER[Math.min(i, POSTER_STAGGER.length - 1)]) / 0.55);

// ---------------------------------------------------------------- subtitles

export interface PlugLift {
  hidden: boolean;
  /** Extra bottom offset as a fraction of the frame height, or null for the default position. */
  bottomFrac: number | null;
}
export function subtitleLift(style: "card" | "corner" | "poster" | null, portrait: boolean): PlugLift {
  if (!style) return { hidden: false, bottomFrac: null };
  if (style === "poster") return { hidden: true, bottomFrac: null };
  if (style === "corner") return { hidden: false, bottomFrac: null };
  return { hidden: false, bottomFrac: portrait ? 0.2 + 0.17 : 0.06 + 0.18 };
}

// ---------------------------------------------------------------- subscribe overlay

export const SUBSCRIBE_TIMES = { like: 0.62, click: 1.45, bell: 2.3, leave: 3.9, end: 4.6 } as const;

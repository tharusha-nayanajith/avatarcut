import { AbsoluteFill, Freeze, Img, OffthreadVideo, Sequence, useCurrentFrame } from "remotion";
import { objectPositionX } from "../render/timeline.js";
import type { FaceBox, Move } from "../core/types.js";
import { clamp, faceCentre, holdPush, planClip, stillMove, webCardMove, WEB_CARD_FRAC } from "./geometry.js";
import { DEFAULT_FONT } from "./looks.js";

export function Placeholder({ label }: { label: string }) {
  return (
    <AbsoluteFill style={{ background: "#202020", alignItems: "center", justifyContent: "center", fontFamily: DEFAULT_FONT }}>
      <div style={{ color: "#8a8a8a", fontSize: 34, padding: "0 10%", textAlign: "center" }}>{label}</div>
    </AbsoluteFill>
  );
}

interface FillCommon {
  src: string;
  width: number;
  height: number;
}

/** Picture scene: cover fit, slow push / pull / float. */
export function StillFill(p: FillCommon & { move: Move; index: number; durationFrames: number; fps: number; face: FaceBox | null; focusX: number | null; zoomOverride?: number }) {
  const frame = useCurrentFrame();
  const portrait = p.height > p.width;
  const seconds = p.durationFrames / p.fps;
  const prog = p.durationFrames > 1 ? frame / (p.durationFrames - 1) : 0;
  const m = stillMove(p.move, prog, frame / p.fps, seconds, p.index);
  const scale = p.zoomOverride ?? m.scale;
  const ox = p.face ? faceCentre(p.face).x : (p.focusX ?? 0.5);
  const oy = p.face ? faceCentre(p.face).y : 0.45;
  const posX = portrait && p.focusX != null ? objectPositionX(p.focusX) : 0.5;
  return (
    <AbsoluteFill style={{ overflow: "hidden", background: "#000" }}>
      <Img
        src={p.src}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          objectPosition: `${posX * 100}% 50%`,
          transformOrigin: `${ox * 100}% ${oy * 100}%`,
          transform: `translate(${m.tx}%, ${m.ty}%) scale(${scale})`,
        }}
      />
    </AbsoluteFill>
  );
}

/** Web picture card (landscape): whole image in a card over a blurred copy of itself. */
export function WebCard(p: FillCommon & { move: Move; durationFrames: number; fps: number; ground: "white" | "dark" }) {
  const frame = useCurrentFrame();
  const short = Math.min(p.width, p.height);
  const seconds = p.durationFrames / p.fps;
  const prog = p.durationFrames > 1 ? frame / (p.durationFrames - 1) : 0;
  const m = webCardMove(p.move, prog, frame / p.fps, seconds);
  return (
    <AbsoluteFill style={{ background: "#111", overflow: "hidden" }}>
      <Img src={p.src} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", transform: "scale(1.12)", filter: `blur(${0.04 * short}px) brightness(0.7) saturate(1.1)` }} />
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
        <div style={{ width: `${WEB_CARD_FRAC * 100}%`, height: `${WEB_CARD_FRAC * 100}%`, transform: `translate(${m.tx}%, ${m.ty}%) scale(${m.scale})`, display: "flex", alignItems: "center", justifyContent: "center", background: p.ground === "white" ? "#fff" : "transparent" }}>
          <Img src={p.src} style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", boxShadow: "0 12px 48px rgba(0,0,0,0.55)" }} />
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
}

/**
 * Video clip fitted into a scene (B5). `clipMs` is the clip length; without it the clip simply plays.
 * Muted: the voice track carries the sound.
 */
export function ClipFill(p: FillCommon & { clipMs: number; durationFrames: number; fps: number; objectPos?: string }) {
  const clipFrames = Math.max(0, Math.round((p.clipMs * p.fps) / 1000) - 1);
  const plan = planClip(p.clipMs > 0 ? clipFrames : 0, p.durationFrames);
  const style: React.CSSProperties = { width: "100%", height: "100%", objectFit: "cover", objectPosition: p.objectPos ?? "50% 50%" };
  return (
    <AbsoluteFill style={{ overflow: "hidden", background: "#000" }}>
      <Sequence from={0} durationInFrames={Math.max(1, plan.playFrames)} layout="none">
        <AbsoluteFill>
          <OffthreadVideo src={p.src} muted playbackRate={plan.rate} style={style} />
        </AbsoluteFill>
      </Sequence>
      {plan.holdFrames > 0 ? (
        <Sequence from={plan.playFrames} durationInFrames={plan.holdFrames} layout="none">
          <HeldFrame src={p.src} frame={plan.holdFrame} durationFrames={plan.holdFrames} fps={p.fps} style={style} />
        </Sequence>
      ) : null}
    </AbsoluteFill>
  );
}

function HeldFrame({ src, frame, durationFrames, fps, style }: { src: string; frame: number; durationFrames: number; fps: number; style: React.CSSProperties }) {
  const f = useCurrentFrame();
  const scale = holdPush(durationFrames > 1 ? f / (durationFrames - 1) : 0, durationFrames / fps);
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <Freeze frame={0}>
        <OffthreadVideo src={src} muted trimBefore={frame} style={{ ...style, transformOrigin: "50% 45%", transform: `scale(${scale})` }} />
      </Freeze>
    </AbsoluteFill>
  );
}

export { clamp };

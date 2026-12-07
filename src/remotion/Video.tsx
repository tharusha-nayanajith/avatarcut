import { AbsoluteFill, Audio, Sequence, useCurrentFrame } from "remotion";
import { BED_VOLUME, buildSequence, compositionFrames, frameOf, type Timeline, type TimelineBeat } from "../render/timeline.js";
import { assetUrl } from "./util.js";
import { AvatarScene } from "./Avatar.js";
import { Captions } from "./Captions.js";
import { ClipFill, Placeholder, StillFill, WebCard } from "./Media.js";
import { Plug } from "./Plug.js";
import { SubscribeOverlay } from "./Subscribe.js";
import { SceneText } from "./Text.js";
import { cardZoom, captionSize, chapterSize, defaultMove, subtitleLift, webLookMove } from "./geometry.js";
import { SUBSCRIBE_MS } from "../render/timeline.js";

export interface VideoProps {
  timeline: Timeline;
}

/** The scene body of one beat (without the text overlay). */
function PictureBody({ tl, beat, durationFrames }: { tl: Timeline; beat: TimelineBeat; durationFrames: number }) {
  const { width, height, fps } = tl;
  const portrait = height > width;
  if (beat.missing || !beat.assetRel) {
    return <Placeholder label={beat.assetRel ? `Missing: ${beat.assetRel}` : `No picture yet${beat.intent ? `: ${beat.intent.slice(0, 80)}` : ""}`} />;
  }
  const src = assetUrl(tl, beat.assetRel);
  const textCard = !!(beat.chapter || beat.caption);
  if (beat.isVideo) {
    return <ClipFill src={src} width={width} height={height} clipMs={beat.assetDurationMs} durationFrames={durationFrames} fps={fps} objectPos={portrait && beat.focusX != null ? `${Math.round(100 * Math.min(1, Math.max(0, (beat.focusX - 0.158) / 0.684)))}% 50%` : undefined} />;
  }
  if (beat.kind === "image_search" && !portrait && beat.webLook && !textCard) {
    return <WebCard src={src} width={width} height={height} move={webLookMove(beat.webLook.move)} durationFrames={durationFrames} fps={fps} ground={beat.webLook.ground} />;
  }
  const move = beat.move === "none" ? "none" : beat.move || defaultMove(beat.idx, !!beat.face);
  return <StillFill src={src} width={width} height={height} move={move} index={beat.idx} durationFrames={durationFrames} fps={fps} face={beat.face} focusX={beat.focusX} />;
}

function Scene({ tl, beat, lead, durationFrames }: { tl: Timeline; beat: TimelineBeat; lead: number; durationFrames: number }) {
  const frame = useCurrentFrame();
  const { width, height, fps } = tl;
  const portrait = height > width;
  const textCard = beat.kind !== "avatar" && !!(beat.chapter || beat.caption);
  const text = beat.chapter ?? beat.caption;
  const size = beat.chapter ? chapterSize(portrait) : captionSize(portrait);
  let body: React.ReactNode;
  if (beat.kind === "avatar") body = <AvatarScene tl={tl} beat={beat} lead={lead} durationFrames={durationFrames} />;
  else if (textCard && !beat.isVideo && beat.assetRel && !beat.missing) {
    const zoom = cardZoom(durationFrames > 1 ? frame / (durationFrames - 1) : 0, durationFrames / fps, beat.idx);
    body = <StillFill src={assetUrl(tl, beat.assetRel)} width={width} height={height} move="none" index={beat.idx} durationFrames={durationFrames} fps={fps} face={null} focusX={beat.focusX} zoomOverride={zoom} />;
  } else body = <PictureBody tl={tl} beat={beat} durationFrames={durationFrames} />;
  return (
    <AbsoluteFill style={{ background: "#000" }}>
      {body}
      {text ? <SceneText text={text} size={size} look={tl.textLook} fontFamily={tl.fontFamily} fps={fps} /> : null}
      {beat.sourceLabel ? <SourcePill tl={tl} label={beat.sourceLabel} /> : null}
    </AbsoluteFill>
  );
}

function SourcePill({ tl, label }: { tl: Timeline; label: string }) {
  const portrait = tl.height > tl.width;
  return (
    <div style={{ position: "absolute", right: 32, top: portrait ? 0.08 * tl.height : 28, maxWidth: `${portrait ? 60 : 40}%`, background: "rgba(0,0,0,0.6)", color: "#fff", fontFamily: tl.fontFamily, fontSize: 22, padding: "8px 18px", borderRadius: 999, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
      Source: {label}
    </div>
  );
}

function Vignette() {
  return <AbsoluteFill style={{ background: "radial-gradient(ellipse at center, rgba(0,0,0,0) 58%, rgba(0,0,0,0.22) 100%)" }} />;
}

function Grain() {
  const frame = useCurrentFrame();
  const seed = frame % 8;
  return (
    <AbsoluteFill style={{ opacity: 0.025, mixBlendMode: "overlay" }}>
      <svg width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
        <filter id="g">
          <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed={seed} />
        </filter>
        <rect width="100%" height="100%" filter="url(#g)" />
      </svg>
    </AbsoluteFill>
  );
}

export function VideoComposition({ timeline: tl }: VideoProps) {
  const frame = useCurrentFrame();
  const fps = tl.fps;
  const total = compositionFrames(tl.durationMs, fps);
  const seq = buildSequence(tl.beats, total, tl.lipOffsetMs, fps);
  const tMs = (frame / fps) * 1000;
  const plug = tl.cta ? tl.plugs.find((p) => tMs >= p.startMs && tMs < p.endMs) : undefined;
  const lift = subtitleLift(plug ? plug.style : null, tl.height > tl.width);
  return (
    <AbsoluteFill style={{ background: "#000", fontFamily: tl.fontFamily }}>
      {tl.beats.map((b, i) => (
        <Sequence key={b.id} from={seq[i].from} durationInFrames={seq[i].duration} layout="none">
          <Scene tl={tl} beat={b} lead={seq[i].lead} durationFrames={seq[i].duration} />
        </Sequence>
      ))}
      <Vignette />
      <Grain />
      {tl.cta
        ? tl.plugs.map((p, i) => (
            <Sequence key={`plug-${i}`} from={frameOf(p.startMs, fps)} durationInFrames={Math.max(1, frameOf(p.endMs, fps) - frameOf(p.startMs, fps))} layout="none">
              <Plug tl={tl} cta={tl.cta!} style={p.style} />
            </Sequence>
          ))
        : null}
      {tl.subscribe.map((s, i) => (
        <Sequence key={`sub-${i}`} from={frameOf(s.startMs, fps)} durationInFrames={frameOf(Math.max(SUBSCRIBE_MS, 0), fps)} layout="none">
          <SubscribeOverlay width={tl.width} height={tl.height} fps={fps} fontFamily={tl.fontFamily} />
        </Sequence>
      ))}
      {tl.captions ? <Captions cues={tl.captions} tMs={tMs} width={tl.width} height={tl.height} style={tl.subtitleStyle} fontFamily={tl.fontFamily} lift={lift.bottomFrac} hidden={lift.hidden} /> : null}
      {tl.audioRel ? <Audio src={assetUrl(tl, tl.audioRel)} volume={1} /> : null}
      {tl.bedRel ? (
        <Sequence from={0} durationInFrames={total} layout="none">
          <Audio src={assetUrl(tl, tl.bedRel)} volume={BED_VOLUME} loop loopVolumeCurveBehavior="repeat" />
        </Sequence>
      ) : null}
    </AbsoluteFill>
  );
}

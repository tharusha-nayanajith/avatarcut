import { AbsoluteFill, Freeze, Img, OffthreadVideo, Sequence, useCurrentFrame } from "remotion";
import type { Timeline, TimelineBeat } from "../render/timeline.js";
import { frameOf, objectPositionX } from "../render/timeline.js";
import { assetUrl } from "./util.js";
import { ClipFill, Placeholder, StillFill } from "./Media.js";
import {
  clamp,
  driftScale,
  emphasisScale,
  faceCentre,
  faceOf,
  presenterRect,
  presenterWindow,
  seamPx,
  splitLandscapeRect,
  splitPortraitRect,
} from "./geometry.js";

interface SpeakerProps {
  tl: Timeline;
  beat: TimelineBeat;
  lead: number;
  /** Style of the media element (size, offset, transform). */
  style: React.CSSProperties;
}

/**
 * The speaker: the clip aligned by the lead/offset rule (B5), frozen on its last frame when it ends,
 * the still portrait when there is no clip, a placeholder when there is neither.
 */
export function Speaker({ tl, beat, lead, style }: SpeakerProps) {
  const fps = tl.fps;
  if (beat.avatarClipRel) {
    const src = assetUrl(tl, beat.avatarClipRel);
    const clipFrames = Math.max(1, frameOf(beat.avatarClipMs, fps) - 1);
    const offset = frameOf(beat.avatarClipOffsetMs, fps);
    const skip = Math.max(0, offset - lead);
    const delay = Math.max(0, lead - offset);
    const playFrames = Math.max(1, clipFrames - skip);
    const vstyle: React.CSSProperties = { position: "absolute", objectFit: "cover", ...style };
    return (
      <AbsoluteFill>
        {delay > 0 ? (
          <Sequence from={0} durationInFrames={delay} layout="none">
            <Freeze frame={0}>
              <OffthreadVideo src={src} muted trimBefore={skip} style={vstyle} />
            </Freeze>
          </Sequence>
        ) : null}
        <Sequence from={delay} durationInFrames={playFrames} layout="none">
          <OffthreadVideo src={src} muted trimBefore={skip} style={vstyle} />
        </Sequence>
        <Sequence from={delay + playFrames} layout="none">
          <Freeze frame={0}>
            <OffthreadVideo src={src} muted trimBefore={Math.max(0, skip + playFrames - 1)} style={vstyle} />
          </Freeze>
        </Sequence>
      </AbsoluteFill>
    );
  }
  if (beat.avatarStillRel) {
    return <Img src={assetUrl(tl, beat.avatarStillRel)} style={{ position: "absolute", objectFit: "cover", ...style }} />;
  }
  return <Placeholder label="Avatar scene: no clip or portrait yet" />;
}

/** Side panel of a split or the full footage of a presenter scene: video, or pictures sharing the scene in equal parts. */
export function OverlayPanel({ tl, beat, width, height, durationFrames }: { tl: Timeline; beat: TimelineBeat; width: number; height: number; durationFrames: number }) {
  const fps = tl.fps;
  const items = beat.overlays.length ? beat.overlays : [];
  if (!items.length) return <Placeholder label="" />;
  const first = items[0];
  if (first.isVideo && !first.missing) {
    return <ClipFill src={assetUrl(tl, first.rel)} width={width} height={height} clipMs={first.durationMs} durationFrames={durationFrames} fps={fps} />;
  }
  const pics = items.filter((o) => !o.isVideo);
  if (!pics.length) return <Placeholder label="" />;
  const part = Math.max(1, Math.floor(durationFrames / pics.length));
  return (
    <AbsoluteFill>
      {pics.map((o, i) => {
        const from = i * part;
        const dur = i === pics.length - 1 ? durationFrames - from : part;
        return (
          <Sequence key={`${o.rel}-${i}`} from={from} durationInFrames={Math.max(1, dur)} layout="none">
            {o.missing ? (
              <Placeholder label={`Missing: ${o.rel}`} />
            ) : (
              <StillFill src={assetUrl(tl, o.rel)} width={width} height={height} move={i % 2 === 0 ? "push" : "pull"} index={i} durationFrames={Math.max(1, dur)} fps={fps} face={null} focusX={o.focusX} />
            )}
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
}

/** Which avatar layout applies: split and presenter need an overlay; plug beats never have one. */
export function AvatarScene({ tl, beat, lead, durationFrames }: { tl: Timeline; beat: TimelineBeat; lead: number; durationFrames: number }) {
  const frame = useCurrentFrame();
  const { width: W, height: H, fps } = tl;
  const portrait = H > W;
  const face = faceOf(beat.face);
  const fc = faceCentre(face);
  const hasOverlay = beat.overlays.length > 0;

  // presenter: footage full frame, small speaker top-right
  if (hasOverlay && beat.presenter) {
    const win = presenterWindow(W, H);
    const aspect = beat.avatarWide ? 16 / 9 : portrait ? 9 / 16 : 16 / 9;
    const r = presenterRect(face, win.width, win.height, aspect);
    return (
      <AbsoluteFill style={{ background: "#000" }}>
        <OverlayPanel tl={tl} beat={beat} width={W} height={H} durationFrames={durationFrames} />
        <div style={{ position: "absolute", left: win.left, top: win.top, width: win.width, height: win.height, borderRadius: win.radius, overflow: "hidden", border: `${win.border}px solid #fff`, boxSizing: "border-box", background: "#000", boxShadow: "0 8px 30px rgba(0,0,0,0.45)" }}>
          <Speaker tl={tl} beat={beat} lead={lead} style={{ left: r.left, top: r.top, width: r.width, height: r.height }} />
        </div>
      </AbsoluteFill>
    );
  }

  // split: speaker on one half, footage on the other
  if (hasOverlay) {
    const seam = seamPx(W, H);
    if (!portrait) {
      const halfW = W / 2;
      const speakerLeft = beat.speakerSide === "left";
      const r = splitLandscapeRect(face, halfW, H);
      return (
        <AbsoluteFill style={{ background: "#000" }}>
          <div style={{ position: "absolute", left: speakerLeft ? 0 : halfW, top: 0, width: halfW, height: H, overflow: "hidden" }}>
            <Speaker tl={tl} beat={beat} lead={lead} style={{ left: r.left, top: r.top, width: r.width, height: r.height }} />
          </div>
          <div style={{ position: "absolute", left: speakerLeft ? halfW : 0, top: 0, width: halfW, height: H, overflow: "hidden" }}>
            <OverlayPanel tl={tl} beat={beat} width={halfW} height={H} durationFrames={durationFrames} />
          </div>
          <div style={{ position: "absolute", left: halfW - seam / 2, top: 0, width: seam, height: H, background: "#fff" }} />
        </AbsoluteFill>
      );
    }
    const halfH = H / 2;
    const r = splitPortraitRect(face, W, halfH, beat.avatarWide);
    return (
      <AbsoluteFill style={{ background: "#000" }}>
        <div style={{ position: "absolute", left: 0, top: 0, width: W, height: halfH, overflow: "hidden" }}>
          <OverlayPanel tl={tl} beat={beat} width={W} height={halfH} durationFrames={durationFrames} />
        </div>
        <div style={{ position: "absolute", left: 0, top: halfH, width: W, height: halfH, overflow: "hidden" }}>
          <Speaker tl={tl} beat={beat} lead={lead} style={{ left: r.left, top: r.top, width: r.width, height: r.height }} />
        </div>
        <div style={{ position: "absolute", left: 0, top: halfH - seam / 2, width: W, height: seam, background: "#fff" }} />
      </AbsoluteFill>
    );
  }

  // plain avatar: fills the frame; emphasis punches in on the face, long scenes drift
  const scale = beat.emphasis ? emphasisScale(frame, durationFrames, fps) : driftScale(frame, durationFrames, fps);
  let objectPos = "50% 50%";
  if (beat.avatarWide) objectPos = `${clamp(objectPositionX(fc.x) * 100, 0, 100)}% 50%`;
  return (
    <AbsoluteFill style={{ background: "#000", overflow: "hidden" }}>
      <Speaker
        tl={tl}
        beat={beat}
        lead={lead}
        style={{ left: 0, top: 0, width: W, height: H, objectPosition: objectPos, transformOrigin: `${fc.x * 100}% ${fc.y * 100}%`, transform: `scale(${scale})` }}
      />
    </AbsoluteFill>
  );
}

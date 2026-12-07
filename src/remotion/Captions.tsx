import { AbsoluteFill } from "remotion";
import { activeCue, activeWordIndex, type CaptionCue } from "../render/captions.js";
import { SUBTITLE_OUTLINE_PX, SUBTITLE_SIZE_PX, contrastText, type SubtitleStyle } from "./looks.js";

/**
 * Burned-in subtitles (B8): bottom centre, max width 80%, word highlight from current time + 60 ms.
 * `lift` is the plug's bottom fraction (null = default position); `hidden` hides them (poster plug).
 */
export function Captions({
  cues,
  tMs,
  width,
  height,
  style,
  fontFamily,
  lift,
  hidden,
}: {
  cues: CaptionCue[];
  tMs: number;
  width: number;
  height: number;
  style: SubtitleStyle;
  fontFamily: string;
  lift: number | null;
  hidden: boolean;
}) {
  if (hidden) return null;
  const cue = activeCue(cues, tMs);
  if (!cue) return null;
  const portrait = height > width;
  const size = SUBTITLE_SIZE_PX[style.size];
  const outline = SUBTITLE_OUTLINE_PX[style.outline];
  const active = style.highlight === "none" ? -1 : activeWordIndex(cue, tMs, 60);
  const bottom = lift != null ? lift * height : portrait ? 0.22 * height : 72;

  // Render the cue's words; ellipses stay attached to the first and last word.
  const parts = cue.words.map((w, i) => {
    let text = w.text;
    if (i === 0 && cue.ellipsisStart) text = `…${text}`;
    if (i === cue.words.length - 1) {
      if (cue.ellipsisEnd) text = text.replace(/[,;:\s]+$/, "") + "…";
    }
    return text;
  });

  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      <div
        style={{
          position: "absolute",
          left: "10%",
          right: "10%",
          bottom,
          display: "flex",
          justifyContent: "center",
          fontFamily,
          fontWeight: 600,
          fontSize: size,
          lineHeight: 1.3,
          letterSpacing: 0.5,
          textAlign: "center",
          textWrap: "balance",
          color: style.color,
          textShadow: outline > 0 ? undefined : "0 2px 10px rgba(0,0,0,0.7), 0 0 2px rgba(0,0,0,0.6)",
        }}
      >
        <div>
          {parts.map((text, i) => {
            const on = i === active;
            const common: React.CSSProperties = {};
            if (outline > 0) Object.assign(common, { WebkitTextStroke: `${outline * 2}px #000`, paintOrder: "stroke fill" });
            if (on && style.highlight === "colour") common.color = style.highlightColor;
            if (on && style.highlight === "box") {
              common.background = style.highlightColor;
              common.color = contrastText(style.highlightColor);
              common.borderRadius = 0.18 * size;
              common.padding = "0 0.18em";
              common.WebkitTextStroke = undefined;
            }
            return (
              <span key={i} style={common}>
                {text}
                {i < parts.length - 1 ? " " : ""}
              </span>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
}

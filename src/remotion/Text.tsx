import { useCurrentFrame } from "remotion";
import type { TextLook } from "./looks.js";
import { textFade } from "./geometry.js";

/** Chapter / caption text over a scene: centred, side padding 10%, fades in from 0.2 s to 1.4 s. */
export function SceneText({ text, size, look, fontFamily, fps }: { text: string; size: number; look: TextLook; fontFamily: string; fps: number }) {
  const frame = useCurrentFrame();
  const opacity = textFade(frame / fps);
  const shown = look.caps ? text.toUpperCase() : text;
  const boxed = look.box !== "none";
  const strokePx = look.outline === "thick" ? 0.075 * size : look.outline === "thin" ? 0.045 * size : 0;
  const lines = shown.split("\n");
  const style: React.CSSProperties = {
    fontFamily,
    fontWeight: look.weight,
    fontSize: size,
    lineHeight: boxed ? 1.5 : 1.25,
    letterSpacing: look.caps ? 0.5 : -0.3,
    color: look.box === "white" ? "#111" : "#fff",
    textAlign: "center",
  };
  if (!boxed) {
    if (strokePx > 0) Object.assign(style, { WebkitTextStroke: `${strokePx * 2}px #000`, paintOrder: "stroke fill" });
    else style.textShadow = "0 2px 14px rgba(0,0,0,0.65), 0 0 3px rgba(0,0,0,0.5)";
  }
  return (
    <div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: "0 10%", opacity }}>
      <div style={style}>
        {lines.map((l, i) => (
          <div key={i}>
            {boxed ? (
              <span
                style={{
                  background: look.box === "white" ? "#fff" : "#111",
                  padding: `${0.2 * size}px ${0.5 * size}px`,
                  borderRadius: 0.16 * size,
                  boxDecorationBreak: "clone",
                  WebkitBoxDecorationBreak: "clone",
                }}
              >
                {l}
              </span>
            ) : (
              l
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

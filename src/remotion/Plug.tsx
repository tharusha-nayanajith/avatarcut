import { AbsoluteFill, Img, useCurrentFrame, useVideoConfig } from "remotion";
import type { Timeline, TimelineCta } from "../render/timeline.js";
import { assetUrl } from "./util.js";
import { cardEnter, cardTilt, easeOutQuad, posterIn } from "./geometry.js";
import { contrastText } from "./looks.js";

/** QR code as an SVG path from rows of "0"/"1" (dark = "1"), with a 2 module quiet zone. */
export function QrSvg({ rows, size }: { rows: string[]; size: number }) {
  const n = rows.length;
  const quiet = 2;
  let d = "";
  rows.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) if (row[c] === "1") d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
  });
  const total = n + quiet * 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${total} ${total}`} shapeRendering="crispEdges" style={{ display: "block", background: "#fff" }}>
      <path d={d} fill="#000" />
    </svg>
  );
}

function Check({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ flex: "none" }}>
      <circle cx="12" cy="12" r="12" fill="#1fa65a" />
      <path d="M6.5 12.5l3.6 3.6 7.4-7.6" stroke="#fff" strokeWidth="2.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

interface PlugProps {
  tl: Timeline;
  cta: TimelineCta;
  style: "card" | "corner" | "poster";
}

export function Plug({ tl, cta, style }: PlugProps) {
  if (style === "poster") return <Poster tl={tl} cta={cta} />;
  const portrait = tl.height > tl.width;
  if (style === "corner" && !(portrait && !cta.qr)) return <Corner tl={tl} cta={cta} />;
  return <Card tl={tl} cta={cta} />;
}

function Card({ tl, cta }: { tl: Timeline; cta: TimelineCta }) {
  const frame = useCurrentFrame();
  const { width: W, height: H, fps } = tl;
  const portrait = H > W;
  const short = Math.min(W, H);
  const t = frame / fps;
  const enter = cardEnter(t);
  const tilt = cardTilt(t);
  const dark = cta.look.mood === "dark";
  const bg = portrait ? (dark ? "rgb(17,17,17)" : "#fff") : dark ? "rgba(17,17,17,0.9)" : "rgba(255,255,255,0.88)";
  const fg = dark ? "#fff" : "#111";
  const qrSize = 0.18 * short;
  const qrInCard = portrait && !!cta.qr;
  return (
    <AbsoluteFill style={{ fontFamily: tl.fontFamily }}>
      <div
        style={{
          position: "absolute",
          left: portrait ? "7%" : "50%",
          bottom: `${(portrait ? 0.2 : 0.06) * 100}%`,
          width: portrait ? "86%" : undefined,
          maxWidth: portrait ? undefined : "70%",
          transform: `translate(${portrait ? 0 : "-50%"}, ${(enter.rise + tilt.bob) * H}px) rotate(${tilt.deg}deg)`,
          opacity: enter.opacity,
          background: bg,
          color: fg,
          borderRadius: 36,
          padding: "28px 40px",
          boxShadow: "0 18px 50px rgba(0,0,0,0.45)",
          display: "flex",
          alignItems: "center",
          gap: 32,
        }}
      >
        {cta.imageRel ? <Img src={assetUrl(tl, cta.imageRel)} style={{ width: 120, height: 120, objectFit: "cover", borderRadius: 18, flex: "none" }} /> : null}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 40, fontWeight: 700, lineHeight: 1.15 }}>{cta.title}</div>
          {cta.domain ? <div style={{ fontSize: 34, opacity: 0.8, marginTop: 6 }}>{cta.domain}</div> : null}
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 14, fontSize: 28, fontWeight: 600 }}>
            <Check size={22} />
            <span>Link in the description</span>
          </div>
        </div>
        {qrInCard && cta.qr ? <QrSvg rows={cta.qr} size={qrSize} /> : null}
      </div>
      {!portrait && cta.qr ? <QrBox tl={tl} cta={cta} opacity={enter.opacity} /> : null}
    </AbsoluteFill>
  );
}

function QrBox({ tl, cta, opacity }: { tl: Timeline; cta: TimelineCta; opacity: number }) {
  const short = Math.min(tl.width, tl.height);
  const edge = 0.045 * short;
  if (!cta.qr) return null;
  return (
    <div style={{ position: "absolute", right: edge, top: edge, background: "#fff", padding: 16, borderRadius: 18, opacity, display: "flex", flexDirection: "column", alignItems: "center", gap: 8, boxShadow: "0 10px 30px rgba(0,0,0,0.4)" }}>
      <QrSvg rows={cta.qr} size={0.18 * short} />
      {cta.domain ? <div style={{ fontFamily: tl.fontFamily, fontSize: 26, fontWeight: 700, color: "#111" }}>{cta.domain}</div> : null}
    </div>
  );
}

function Corner({ tl, cta }: { tl: Timeline; cta: TimelineCta }) {
  const frame = useCurrentFrame();
  const opacity = Math.min(1, frame / (0.3 * tl.fps));
  const short = Math.min(tl.width, tl.height);
  const edge = 0.045 * short;
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", right: edge, top: edge, background: "#fff", padding: 16, borderRadius: 18, opacity, display: "flex", flexDirection: "column", alignItems: "center", gap: 8, boxShadow: "0 10px 30px rgba(0,0,0,0.4)" }}>
        {cta.qr ? <QrSvg rows={cta.qr} size={0.18 * short} /> : null}
        {cta.domain ? <div style={{ fontFamily: tl.fontFamily, fontSize: 28, fontWeight: 700, color: "#111" }}>{cta.domain}</div> : null}
      </div>
    </AbsoluteFill>
  );
}

function Poster({ tl, cta }: { tl: Timeline; cta: TimelineCta }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  const { width: W, height: H } = tl;
  const portrait = H > W;
  const short = Math.min(W, H);
  if (cta.posterRel) {
    return (
      <AbsoluteFill style={{ background: "#000" }}>
        <Img src={assetUrl(tl, cta.posterRel)} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      </AbsoluteFill>
    );
  }
  const dark = cta.look.mood === "dark";
  const accent = cta.look.accent;
  const bg = dark ? "#0e0e12" : "#f4f1ea";
  const fg = dark ? "#fff" : "#141414";
  const slide = (i: number) => {
    const k = posterIn(t, i);
    return { opacity: Math.min(1, k * 1.5), transform: `translateY(${(1 - k) * 0.06 * H}px)` } as React.CSSProperties;
  };
  const rule = easeOutQuad((t - 0.38) / 0.6);
  return (
    <AbsoluteFill style={{ background: bg, color: fg, fontFamily: tl.fontFamily, flexDirection: portrait ? "column" : "row", alignItems: "center", justifyContent: "center", gap: 0.05 * short, padding: 0.07 * short }}>
      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 0.025 * short, minWidth: 0 }}>
        <div style={{ ...slide(0), alignSelf: "flex-start", background: accent, color: contrastText(accent), borderRadius: 999, padding: "8px 22px", fontSize: 0.026 * short, fontWeight: 800, letterSpacing: 2 }}>FEATURED</div>
        <div style={{ ...slide(1), fontSize: 0.085 * short, fontWeight: 800, lineHeight: 1.05 }}>{cta.title}</div>
        <div style={{ height: 8, width: `${rule * 40}%`, background: accent, borderRadius: 4 }} />
        <div style={{ ...slide(3), alignSelf: "flex-start", background: fg, color: bg, borderRadius: 999, padding: "14px 34px", fontSize: 0.032 * short, fontWeight: 700 }}>Link in the description</div>
        {cta.domain ? <div style={{ ...slide(4), fontSize: 0.026 * short, letterSpacing: 3, opacity: 0.7, textTransform: "uppercase" }}>{cta.domain}</div> : null}
      </div>
      {cta.imageRel ? (
        <div style={{ ...slide(2), flex: 1, display: "flex", justifyContent: "center", maxHeight: "100%" }}>
          <Img src={assetUrl(tl, cta.imageRel)} style={{ maxWidth: "100%", maxHeight: portrait ? 0.3 * H : 0.6 * H, objectFit: "contain", transform: "rotate(-1.4deg)", borderRadius: 18, boxShadow: "0 20px 60px rgba(0,0,0,0.4)" }} />
        </div>
      ) : null}
      {cta.qr ? (
        <div style={{ ...slide(5), background: dark ? "#f4f1ea" : "#fff", padding: 20, borderRadius: 24 }}>
          <QrSvg rows={cta.qr} size={0.22 * short} />
        </div>
      ) : null}
    </AbsoluteFill>
  );
}

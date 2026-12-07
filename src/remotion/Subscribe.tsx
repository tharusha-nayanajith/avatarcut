import { AbsoluteFill, useCurrentFrame } from "remotion";
import { SUBSCRIBE_TIMES, clamp, easeOutBack, easeOutQuad, lerp } from "./geometry.js";

/** Subscribe overlay (4.6 s): bar slides in, like pulse, click turns the button grey, bell rings, bar leaves. */
export function SubscribeOverlay({ width, height, fps, fontFamily }: { width: number; height: number; fps: number; fontFamily: string }) {
  const frame = useCurrentFrame();
  const t = frame / fps;
  const portrait = height > width;
  const T = SUBSCRIBE_TIMES;
  const barW = (portrait ? 0.7 : 0.36) * width;
  const barH = 0.24 * barW;
  const enter = easeOutBack(t / 0.4);
  const scaleIn = lerp(0.85, 1, clamp(enter, 0, 1.1));
  const out = clamp((t - (T.end - 0.4)) / 0.4, 0, 1);
  const opacity = clamp(t / 0.2, 0, 1) * (1 - out);
  const scale = scaleIn * (1 - 0.12 * out);
  const subscribed = t >= T.click;
  const likePulse = t >= T.like && t < T.like + 0.4 ? 1 + 0.35 * Math.sin(((t - T.like) / 0.4) * Math.PI) : 1;
  const bellSwing = t >= T.bell && t < T.bell + 1.1 ? 22 * Math.sin((t - T.bell) * 18) * (1 - (t - T.bell) / 1.1) : 0;
  const wave = t >= T.bell ? clamp((t - T.bell) / 1.1, 0, 1) : 0;
  // cursor path: starts lower right, to the like icon, then to the button, then to the bell
  const pts = [
    { t: 0.3, x: 0.9, y: 1.6 },
    { t: T.like - 0.05, x: 0.1, y: 0.55 },
    { t: T.click - 0.05, x: 0.5, y: 0.55 },
    { t: T.bell - 0.05, x: 0.9, y: 0.55 },
    { t: T.leave, x: 0.95, y: 1.4 },
  ];
  let cx = pts[0].x;
  let cy = pts[0].y;
  for (let i = 1; i < pts.length; i++) {
    if (t >= pts[i - 1].t && t <= pts[i].t) {
      const k = easeOutQuad((t - pts[i - 1].t) / (pts[i].t - pts[i - 1].t));
      cx = lerp(pts[i - 1].x, pts[i].x, k);
      cy = lerp(pts[i - 1].y, pts[i].y, k);
    } else if (t > pts[i].t) {
      cx = pts[i].x;
      cy = pts[i].y;
    }
  }
  return (
    <AbsoluteFill style={{ fontFamily }}>
      <div style={{ position: "absolute", left: "50%", bottom: `${(portrait ? 0.22 : 0.14) * 100}%`, width: barW, height: barH, transform: `translateX(-50%) scale(${scale})`, opacity, background: "rgba(24,24,24,0.94)", borderRadius: barH / 2, display: "flex", alignItems: "center", justifyContent: "space-between", padding: `0 ${barH * 0.3}px`, boxShadow: "0 10px 30px rgba(0,0,0,0.45)" }}>
        <svg width={barH * 0.5} height={barH * 0.5} viewBox="0 0 24 24" style={{ transform: `scale(${likePulse})`, flex: "none" }}>
          <path d="M2 21h4V9H2v12zm20-11a2 2 0 00-2-2h-6.3l1-4.6v-.3a1.5 1.5 0 00-.4-1L13.2 1 7.6 6.6A2 2 0 007 8v11a2 2 0 002 2h9a2 2 0 001.8-1.2l3-7a2 2 0 00.2-.8v-2z" fill={t >= T.like ? "#3ea6ff" : "#fff"} />
        </svg>
        <div style={{ background: subscribed ? "#4a4a4a" : "#e11d1d", color: "#fff", fontSize: barH * 0.34, fontWeight: 700, padding: `${barH * 0.18}px ${barH * 0.4}px`, borderRadius: barH, whiteSpace: "nowrap" }}>{subscribed ? "Subscribed" : "Subscribe"}</div>
        <div style={{ position: "relative", width: barH * 0.5, height: barH * 0.5, flex: "none" }}>
          {wave > 0
            ? [0, 1].map((i) => (
                <div key={i} style={{ position: "absolute", left: "50%", top: "50%", width: barH * (0.5 + 0.35 * (wave + i * 0.4)), height: barH * (0.5 + 0.35 * (wave + i * 0.4)), border: "3px solid rgba(255,255,255,0.7)", borderRadius: "50%", transform: "translate(-50%,-50%)", opacity: (1 - wave) * 0.8 }} />
              ))
            : null}
          <svg width="100%" height="100%" viewBox="0 0 24 24" style={{ transform: `rotate(${bellSwing}deg)`, transformOrigin: "50% 10%", position: "relative" }}>
            <path d="M12 22a2 2 0 002-2h-4a2 2 0 002 2zm6-6v-5c0-3.1-1.6-5.6-4.5-6.3V4a1.5 1.5 0 00-3 0v.7C7.6 5.4 6 7.900 6 11v5l-2 2v1h16v-1l-2-2z" fill="#fff" />
          </svg>
        </div>
        <div style={{ position: "absolute", left: `${cx * 100}%`, top: `${cy * 100}%`, width: barH * 0.32, height: barH * 0.32, transform: "translate(-20%,-10%)", opacity: t > T.leave ? 1 - clamp((t - T.leave) / 0.3, 0, 1) : 1 }}>
          <svg viewBox="0 0 24 24" width="100%" height="100%"><path d="M4 2l16 9-7 2 4 8-3 1.500-4-8-5 5z" fill="#fff" stroke="#000" strokeWidth="1.500" /></svg>
        </div>
      </div>
    </AbsoluteFill>
  );
}

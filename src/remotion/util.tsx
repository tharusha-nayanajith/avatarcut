import { staticFile } from "remotion";
import type { Timeline, TimelineBeat } from "../render/timeline.js";
import { frameOf } from "../render/timeline.js";

export type Tl = Timeline;
export type Beat = TimelineBeat;

/** Resolve a project-relative path to a URL the headless browser can load. */
export function assetUrl(tl: Timeline, rel: string): string {
  const clean = rel.split("\\").join("/").replace(/^\/+/, "");
  if (tl.mode === "static") return staticFile(clean);
  const base = tl.baseUrl.replace(/\/+$/, "");
  return `${base}/${clean.split("/").map(encodeURIComponent).join("/")}`;
}

export const msToFrames = (ms: number, fps: number) => frameOf(ms, fps);

/** Stroke text outline that sits outside the glyphs. */
export function strokeStyle(px: number, color = "#000"): React.CSSProperties {
  if (px <= 0) return {};
  return { WebkitTextStroke: `${px * 2}px ${color}`, paintOrder: "stroke fill" } as React.CSSProperties;
}

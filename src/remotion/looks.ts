// Text look (chapter and caption cards) and subtitle style presets (spec 4, B8). Pure data, safe in the bundle.

export const DEFAULT_FONT = "Inter, 'Segoe UI', Arial, Helvetica, sans-serif";

export interface TextLook {
  box: "none" | "white" | "black";
  outline: "none" | "thin" | "thick";
  weight: 500 | 700 | 800;
  caps: boolean;
}

export const DEFAULT_TEXT_LOOK: TextLook = { box: "none", outline: "thick", weight: 700, caps: false };
export const portraitTextLook = (): TextLook => ({ box: "white", outline: "none", weight: 700, caps: false });

export const TEXT_LOOK_PRESETS: Record<string, TextLook> = {
  classic: DEFAULT_TEXT_LOOK,
  boxed: { box: "white", outline: "none", weight: 700, caps: false },
  modern: { box: "black", outline: "none", weight: 800, caps: true },
  elegant: { box: "none", outline: "none", weight: 500, caps: false },
};

export interface SubtitleStyle {
  size: "small" | "medium" | "large";
  color: string;
  outline: "none" | "thin" | "thick";
  highlight: "none" | "colour" | "box";
  highlightColor: string;
}

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = { size: "medium", color: "#ffffff", outline: "thin", highlight: "none", highlightColor: "#ffd60a" };

export const SUBTITLE_PRESETS: Record<string, SubtitleStyle> = {
  classic: DEFAULT_SUBTITLE_STYLE,
  spotlight: { ...DEFAULT_SUBTITLE_STYLE, highlight: "colour" },
  boxed: { ...DEFAULT_SUBTITLE_STYLE, highlight: "box" },
  minimal: { ...DEFAULT_SUBTITLE_STYLE, size: "small", outline: "none" },
  loud: { size: "large", color: "#ffffff", outline: "thick", highlight: "colour", highlightColor: "#ff3434" },
};

export const SUBTITLE_SIZE_PX = { small: 46, medium: 58, large: 72 } as const;
export const SUBTITLE_OUTLINE_PX = { none: 0, thin: 2.5, thick: 4.5 } as const;

/** Text colour that reads on a given background (#rrggbb). */
export function contrastText(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "#111111";
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? "#111111" : "#ffffff";
}

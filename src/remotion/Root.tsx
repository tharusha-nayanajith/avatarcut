import { Composition } from "remotion";
import { VideoComposition, type VideoProps } from "./Video.js";
import { compositionFrames, frameSize, FPS, BED_REL, BED_MS } from "../render/timeline.js";
import type { Timeline } from "../render/timeline.js";
import { DEFAULT_FONT, DEFAULT_SUBTITLE_STYLE, DEFAULT_TEXT_LOOK } from "./looks.js";

const emptyTimeline: Timeline = {
  fps: FPS,
  width: 1920,
  height: 1080,
  aspect: "16:9",
  durationMs: 1000,
  mode: "url",
  baseUrl: "",
  audioRel: null,
  bedRel: BED_REL,
  bedMs: BED_MS,
  beats: [],
  captions: null,
  cta: null,
  plugs: [],
  transitionMs: 0,
  lipOffsetMs: 0,
  fontFamily: DEFAULT_FONT,
  subtitleStyle: DEFAULT_SUBTITLE_STYLE,
  textLook: DEFAULT_TEXT_LOOK,
  splitSide: "left",
  subscribe: [],
};


export function RemotionRoot() {
  return (
    <Composition
      id="video"
      component={VideoComposition as unknown as React.FC<Record<string, unknown>>}
      width={1920}
      height={1080}
      fps={FPS}
      durationInFrames={compositionFrames(1000)}
      defaultProps={{ timeline: emptyTimeline } as Record<string, unknown>}
      calculateMetadata={({ props }) => {
        const tl = (props as unknown as VideoProps).timeline;
        const size = frameSize(tl.aspect);
        return { durationInFrames: compositionFrames(tl.durationMs, tl.fps), fps: tl.fps, width: size.width, height: size.height };
      }}
    />
  );
}

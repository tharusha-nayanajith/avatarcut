// Shared data contracts for every pipeline step. Times are integer milliseconds unless a name ends in S.

export const STEPS = ["tts", "timing", "research", "beats", "sourcing", "review", "avatar", "render"] as const;
export type StepName = (typeof STEPS)[number];
export const AUTO_STEPS: StepName[] = ["tts", "timing", "research", "beats", "sourcing"];
export const POST_STEPS: StepName[] = ["avatar", "render"];

export type StepStatus = "pending" | "running" | "done" | "failed" | "cancelled" | "skipped";

export interface StepState {
  status: StepStatus;
  progressDone: number;
  progressTotal: number;
  message: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  estimatedCostUsd?: number | null;
}

export type Aspect = "16:9" | "9:16";
export type AvatarMode = "api" | "manual";

export interface VoiceRef {
  service: VoiceService;
  provider?: string | null; // engine inside the service (ai33 / genaipro proxy several)
  id: string;
  name?: string | null;
  model?: string | null;
  speed?: number; // 1 = normal
}

export type VoiceService = "fishaudio" | "ai33" | "genaipro" | "elevenlabs" | "xai" | "windows";

export interface Room {
  id: string;
  name: string;
  imagePath: string; // absolute, or relative to the character dir
}

export interface Person {
  id: string;
  name: string;
  relationship: string;
  picturePath: string;
}

export interface Character {
  id: string;
  name: string;
  description: string; // niche / what the channel is about
  persona: { appearance?: string; voiceStyle?: string; [k: string]: unknown };
  styleText?: string; // clothing / look, used in prompts
  look?: string; // <=160 chars
  voice: VoiceRef | null;
  portraitPath: string | null; // the reference portrait the avatar is made from
  rooms: Room[];
  people: Person[];
}

export interface Product {
  title: string;
  url?: string | null;
  imagePath?: string | null;
  plugStyle?: PlugStyle;
  plugAlways?: boolean;
}

export type PlugStyle = "card" | "corner" | "poster";

export interface Project {
  id: string;
  title: string;
  titleImplicit: boolean;
  createdAt: string;
  updatedAt: string;
  script: string;
  scriptSpoken?: string | null;
  voicePath?: string | null; // user recording, relative to project dir
  characterId: string;
  product?: Product | null;
  aspect: Aspect;
  footageSearch: boolean;
  textOnScreen: boolean;
  expressiveVoice?: boolean | null;
  plainMic?: boolean | null;
  budgetUsd?: number | null;
  budgetPerMinuteUsd?: number | null;
  maxAvatarSeconds?: number | null;
  avatarMode?: AvatarMode | null; // null = the settings default
  reviewFeedback?: string | null;
  approved: boolean; // the review gate
  budgetFrom?: string | null; // ISO; ledger rows before this do not count towards the guard
}

export interface Word {
  idx: number;
  text: string;
  startMs: number;
  endMs: number;
}

/** A timed phrase. The timing step cuts long sentences, so a phrase can start mid-sentence. */
export interface Sentence {
  idx: number;
  text: string;
  startMs: number;
  endMs: number;
  words: Word[];
}

export interface Timing {
  sentences: Sentence[];
  durationMs: number;
}

export type CtaSlotName = "product" | "comment" | "tease" | "subscribe";
export interface CtaSlot {
  slot: CtaSlotName;
  afterSentenceIdx: number | null;
  fromSentenceIdx: number | null;
  toSentenceIdx: number | null;
  text: string;
  beatId: string | null;
}

/** transcript.json segment, times in seconds. */
export interface TranscriptSegment {
  text: string;
  words: { text: string; start: number; end: number; type: "word" | "audio_event" }[];
}

export interface CatalogMoment {
  startS: number;
  endS: number;
  onScreen: string;
  confidence: number;
  clean: boolean;
  moving: boolean;
}
export interface CatalogVideo {
  id: string;
  title: string;
  channel: string;
  duration: number;
  query: string;
  moments: CatalogMoment[];
}
export interface Catalog {
  queries: string[];
  subjects: string[];
  videos: CatalogVideo[];
}
/** Flattened moment the planner refers to by key. Own media titles start with "your ". */
export interface FootageMoment {
  key: number;
  videoId: string;
  title: string;
  channel: string;
  startS: number;
  endS: number;
  onScreen: string;
  path?: string; // own media: absolute file path
}

export type BeatKind = "avatar" | "ai_image" | "image_search" | "yt_clip";
export type PictureKind = Exclude<BeatKind, "avatar">;
export type BeatStatus = "pending" | "queued" | "running" | "done" | "failed" | "needs_attention" | "cancelled";
export type Pace = "fast" | "brisk" | "calm" | "hold";
export type Move = "push" | "pull" | "float" | "none";
export type Side = "left" | "centre" | "right";
/** How close a still picture is: the place, people in it, one object, or a hand at work. */
export type Shot = "wide" | "people" | "object" | "hand";
export const SHOTS = ["wide", "people", "object", "hand"] as const;

export interface Assigned {
  videoId: string;
  title: string;
  channel?: string;
  startS: number;
  endS: number;
  onScreen?: string;
  path?: string;
}

export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Free-form JSON bag. Known keys are typed; steps may add more. */
export interface SourceRef {
  fromIdx?: number;
  toIdx?: number;
  pictureKind?: PictureKind;
  showsSpeaker?: boolean;
  searchQuery?: string | null;
  people?: string[];
  animate?: boolean;
  overlay?: {
    intent: string;
    intents?: string[];
    kind: "image_search" | "ai_image";
    searchQuery?: string | null;
    footage?: Assigned;
  };
  emphasis?: boolean;
  gesture?: string;
  speakerSide?: "left" | "right";
  presenter?: boolean;
  plugStyle?: PlugStyle;
  plug?: boolean;
  assigned?: Assigned;
  webLook?: { ground: "white" | "dark"; move: "wiggle" | "in" | "out" };
  chapter?: string;
  caption?: string;
  move?: Move;
  side?: Side;
  shot?: Shot;
  pace?: Pace;
  review?: { do: string; why: string };
  hookCutaway?: boolean;
  // sourcing outputs
  focusX?: number | null;
  whiteMid?: number;
  holdOf?: string | null;
  animated?: boolean;
  motionModel?: string;
  motionProvider?: "openrouter" | "muse";
  motionPrompt?: string;
  /** Why the last try to animate the still failed; cleared when a clip is made. */
  motionError?: string | null;
  jobId?: string;
  stillPath?: string;
  clipMs?: number;
  overlays?: { path: string; isVideo: boolean; clipMs?: number; focusX?: number | null }[];
  sideError?: string;
  model?: string;
  prompt?: string;
  url?: string;
  pageUrl?: string;
  title?: string;
  // avatar outputs
  face?: FaceBox | null;
  clipAspect?: Aspect;
  clipOffsetMs?: number;
  takeOf?: string[];
  durationMs?: number;
  clipSkipped?: string;
  [k: string]: unknown;
}

export interface Beat {
  id: string;
  idx: number;
  startMs: number;
  endMs: number;
  text: string;
  intent: string;
  kind: BeatKind;
  needsFace: number; // 0..1
  avatarLocked: boolean;
  styleId: string | null;
  settingId: string | null; // room id for avatar scenes
  shotPath: string | null;
  overlayPath: string | null;
  sourceType: string | null;
  sourceRef: SourceRef;
  assetPath: string | null; // relative to the project dir
  status: BeatStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CostRow {
  at: string;
  step: StepName | string;
  beatId?: string | null;
  model: string;
  usd: number;
  tokensIn: number;
  tokensOut: number;
  estimated: boolean;
  coveredBy?: string | null;
  credits?: number | null;
}

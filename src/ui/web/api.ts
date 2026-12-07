// Types mirror the JSON the local server in src/ui/server.ts returns.

export type StepName = "tts" | "timing" | "research" | "beats" | "sourcing" | "review" | "avatar" | "render";
export type Stage = "running" | "failed" | "review" | "waiting" | "done" | "draft";
export type AvatarMode = "api" | "manual";

export interface CharacterRef {
  id: string;
  name: string;
  portrait: string | null;
}

export interface ProjectSummary {
  id: string;
  title: string;
  aspect: "16:9" | "9:16";
  createdAt: string;
  updatedAt: string;
  scenes: number;
  character: CharacterRef | null;
  thumbs: string[];
  stage: Stage;
  note: string | null;
  video: string | null;
}

export interface CharacterView {
  id: string;
  name: string;
  description: string;
  styleText: string | null;
  voice: { service: string; id: string; provider?: string | null; model?: string | null; speed?: number } | null;
  portrait: string | null;
  rooms: { id: string; name: string; image: string | null }[];
  projects: number;
}

export interface Overview {
  projects: ProjectSummary[];
  characters: CharacterView[];
  running: string[];
}

export interface StepView {
  name: StepName;
  status: "pending" | "running" | "done" | "failed" | "cancelled" | "skipped";
  progressDone: number;
  progressTotal: number;
  message: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface BeatView {
  id: string;
  idx: number;
  startMs: number;
  endMs: number;
  text: string;
  intent: string;
  kind: "avatar" | "ai_image" | "image_search" | "yt_clip";
  status: "pending" | "queued" | "running" | "done" | "failed" | "needs_attention" | "cancelled";
  error: string | null;
  image: string | null;
  video: string | null;
  review: { do: string; why: string } | null;
  chapter: string | null;
  source: string | null;
  model: string | null;
}

export interface AvatarPackView {
  id: string;
  aspect: "16:9" | "9:16";
  durationMs: number;
  scenes: number[];
  preview: string;
  audioUrl: string | null;
  clipUrl: string | null;
  clipMs: number | null;
}

export interface LogLine {
  at: number;
  step: StepName | "ui";
  line: string;
}

export interface ProjectDetail {
  project: {
    id: string;
    title: string;
    script: string;
    aspect: "16:9" | "9:16";
    approved: boolean;
    footageSearch: boolean;
    reviewFeedback?: string | null;
    product?: { title: string; url?: string | null } | null;
    createdAt: string;
    voiceUrl: string | null;
    avatarMode?: AvatarMode | null;
  };
  character: CharacterRef | null;
  steps: StepView[];
  beats: BeatView[];
  story: string | null;
  renders: { name: string; url: string }[];
  durationMs: number | null;
  money: { spentTotalUsd: number; spentRunUsd: number; budgetUsd: number | null; ceilingUsd: number | null };
  avatarMode: AvatarMode;
  avatarPacks: { waiting: string[]; packs: AvatarPackView[] } | null;
  running: boolean;
  stage: Stage;
  note: string | null;
  log: LogLine[];
}

export interface Costs {
  rows: { step: string; model: string; usd: number; calls: number }[];
  totalUsd: number;
}

export interface SettingsView {
  path: string;
  keys: Record<string, { set: boolean; hint: string | null; fromEnv: boolean }>;
  settings: Record<string, any>;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { "x-avatarcut": "1" } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  const res = await fetch(`/api${path}`, init);
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

export const api = {
  overview: () => call<Overview>("GET", "/overview"),
  project: (id: string) => call<ProjectDetail>("GET", `/projects/${id}`),
  costs: (id: string) => call<Costs>("GET", `/projects/${id}/costs`),
  createProject: (form: FormData) => call<{ id: string }>("POST", "/projects", form),
  run: (id: string, opts: { from?: StepName; to?: StepName; approve?: boolean } = {}) => call<{ ok: true }>("POST", `/projects/${id}/run`, opts),
  stop: (id: string) => call<{ ok: boolean }>("POST", `/projects/${id}/stop`),
  approve: (id: string) => call<{ ok: true }>("POST", `/projects/${id}/approve`, { run: true }),
  uploadAvatarClip: (id: string, pack: string, file: File) => {
    const f = new FormData();
    f.set("clip", file);
    return call<{ ok: true; assembled: string[]; waiting: string[]; rendering: boolean }>("POST", `/projects/${id}/avatar-packs/${pack}/clip`, f);
  },
  patchProject: (id: string, patch: { title?: string; reviewFeedback?: string | null; avatarMode?: AvatarMode | null }) => call<{ ok: true }>("PATCH", `/projects/${id}`, patch),
  characters: () => call<CharacterView[]>("GET", "/characters"),
  createCharacter: (form: FormData) => call<{ id: string }>("POST", "/characters", form),
  settings: () => call<SettingsView>("GET", "/settings"),
  saveSettings: (body: { settings?: Record<string, unknown>; keys?: Record<string, string | null> }) => call<SettingsView>("PUT", "/settings", body),
};

export const STEP_LABELS: Record<StepName, string> = {
  tts: "Voice",
  timing: "Timing",
  research: "Research",
  beats: "Scenes",
  sourcing: "Pictures",
  review: "Review",
  avatar: "Presenter",
  render: "Render",
};

export const KIND_LABELS: Record<BeatView["kind"], string> = {
  avatar: "Presenter",
  ai_image: "AI image",
  image_search: "Web image",
  yt_clip: "Footage",
};

export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function usd(n: number | null | undefined): string {
  if (n == null) return "unlimited";
  return n < 1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`;
}

export function ago(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

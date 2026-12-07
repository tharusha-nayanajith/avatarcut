import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root (where package.json lives). */
export const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Where projects, characters, settings and tokens are kept. Override with AVATARCUT_HOME. */
export function workspaceRoot(): string {
  return resolve(process.env.AVATARCUT_HOME ?? join(APP_ROOT, "workspace"));
}

export const projectsDir = () => join(workspaceRoot(), "projects");
export const charactersDir = () => join(workspaceRoot(), "characters");
export const projectDir = (id: string) => join(projectsDir(), id);
export const characterDir = (id: string) => join(charactersDir(), id);

/**
 * Standard layout inside a project directory. Paths stored on beats (assetPath, shotPath, ...) are relative
 * to the project directory and always use forward slashes.
 */
export const LAYOUT = {
  project: "project.json",
  steps: "steps.json",
  ledger: "ledger.jsonl",
  timing: "timing.json", // { sentences, durationMs }
  ctaSlots: "cta-slots.json",
  beats: "beats.json",
  audioDir: "audio",
  voice: "audio/voice.mp3",
  voiceRaw: "audio/voice.raw.mp3",
  transcript: "audio/transcript.json",
  scriptSpoken: "audio/script.spoken.txt",
  subtitles: "audio/voice.srt",
  footageDir: "footage",
  catalog: "footage/catalog.json",
  beatsDir: "beats", // story.json, before-review.json, review-undo.json
  mediaDir: "media", // per-beat pictures and clips: <beatId>.png / .mp4
  avatarDir: "avatar", // takes: <firstBeatId>.mp4, <firstBeatId>.voice.mp3, shots
  avatarPacksDir: "avatar/packs", // manual mode: manifest.json, pack-NN.mp3, pack-NN.mp4 (returned), cuts
  renderDir: "render",
  logsDir: "logs",
} as const;

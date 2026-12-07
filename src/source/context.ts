// Per-job context for sourcing: everything one beat's job needs, built from the step context.
import { join } from "node:path";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import type { Settings } from "../core/settings.js";
import type { Llm } from "../llm/types.js";
import type { ProjectStore } from "../core/store.js";
import { readJson, writeJson } from "../core/store.js";
import { LAYOUT, characterDir } from "../core/paths.js";
import { imageProblem } from "../core/media.js";
import { makeHost, type HostFn } from "../core/hosting.js";
import type { Aspect, Beat, Character, Project, SourceRef } from "../core/types.js";
import { describeBody } from "./vision.js";

export interface SourceContext {
  store: ProjectStore;
  settings: Settings;
  llm: Llm;
  /** The per-job signal (parent abort or the 8-minute watchdog). */
  signal: AbortSignal;
  project: Project;
  character: Character | null;
  aspect: Aspect;
  portrait: boolean;
  /** Character description or niche, shown to the models as context. */
  niche: string;
  host: HostFn | null;
  cookiesPath: string | null;
  /** Free-text progress line. */
  note(text: string): void;
  /** Something the user should act on (blocked downloads, missing product picture...). */
  notice(text: string): void;
  cost(row: { model: string; usd: number; beatId?: string | null; tokensIn?: number; tokensOut?: number; estimated?: boolean; coveredBy?: string | null; credits?: number | null }): void;
  /**
   * Stop the watchdog clock while the job waits in line for a shared slot; call the returned function when the wait
   * ends. Set by the sourcing queue only.
   */
  holdWatchdog?(): () => void;
  /** Speaker body description for hands in snapshots; cached per run, empty when unknown. */
  bodyDescription(): Promise<string>;
}

/** What a finished attempt reports back to the router. */
export type Attempt = { ok: true } | { ok: false; reason: string };

export function makeSourceContext(sc: StepContext, signal: AbortSignal, shared: { body?: Promise<string> } = {}): SourceContext {
  const project = sc.store.project();
  let character: Character | null = null;
  try {
    character = sc.store.character();
  } catch {
    character = null;
  }
  const ctx: SourceContext = {
    store: sc.store,
    settings: sc.settings,
    llm: sc.llm,
    signal,
    project,
    character,
    aspect: project.aspect,
    portrait: project.aspect === "9:16",
    niche: (character?.description || project.title || "").trim(),
    host: makeHost(sc.settings),
    cookiesPath: sc.settings.youtubeCookiesPath && existsSync(sc.settings.youtubeCookiesPath) ? sc.settings.youtubeCookiesPath : null,
    note: (t) => sc.note(t),
    notice: (t) => sc.note(t),
    cost: (row) => sc.cost(row),
    bodyDescription: () => (shared.body ??= resolveBody(ctx)),
  };
  return ctx;
}

async function resolveBody(ctx: SourceContext): Promise<string> {
  const c = ctx.character;
  if (!c) return "";
  const known = typeof c.persona?.appearance === "string" ? c.persona.appearance.trim() : "";
  if (known) return known;
  try {
    const text = await describeBody(ctx, c.portraitPath);
    if (text) {
      // Persist into the raw character file so the description is made once per character.
      const p = join(characterDir(c.id), "character.json");
      const raw = readJson<Character | null>(p, null);
      if (raw) writeJson(p, { ...raw, persona: { ...(raw.persona ?? {}), appearance: text } });
    }
    return text;
  } catch {
    return "";
  }
}

export const mediaDirAbs = (ctx: Pick<SourceContext, "store">) => ctx.store.ensureDir(LAYOUT.mediaDir);
export const beatFile = (ctx: Pick<SourceContext, "store">, beatId: string, ext: string, suffix = "") =>
  join(mediaDirAbs(ctx), `${beatId}${suffix}.${ext}`);

export function saveBytes(ctx: Pick<SourceContext, "store">, beatId: string, ext: string, bytes: Buffer, suffix = ""): string {
  const broken = imageProblem(bytes);
  if (broken) throw new Error(`the picture for this scene is broken: ${broken}`);
  const p = beatFile(ctx, beatId, ext, suffix);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, bytes);
  return p;
}

export function copyInto(ctx: Pick<SourceContext, "store">, beatId: string, src: string, ext: string, suffix = ""): string {
  const p = beatFile(ctx, beatId, ext, suffix);
  copyFileSync(src, p);
  return p;
}

/**
 * Commit a finished asset to the beat: asset path, source type, details merged into sourceRef (focusX reset
 * to null first), status done. Ignored when the job was already aborted.
 */
export function commit(ctx: SourceContext, beat: Beat, file: string, sourceType: string, details: Partial<SourceRef> = {}): void {
  if (ctx.signal.aborted) return;
  ctx.store.updateBeat(beat.id, {
    assetPath: ctx.store.rel(file),
    sourceType,
    status: "done",
    error: null,
    sourceRef: { focusX: null, ...details },
  });
}

export const isVideoFile = (p: string) => /\.(mp4|mov|webm|mkv)$/i.test(p);

/** Seconds of a beat, from its time range. */
export const secondsOf = (b: Pick<Beat, "startMs" | "endMs">) => Math.max(0, (b.endMs - b.startMs) / 1000);

export function searchAllowed(ctx: SourceContext, beat: Beat): boolean {
  return ctx.project.footageSearch !== false || beat.sourceRef.searchAsked === true;
}

/** Default search query: explicit one, else the intent up to its first punctuation break, six words at most. */
export function defaultQuery(beat: Pick<Beat, "intent" | "sourceRef">): string {
  const q = beat.sourceRef.searchQuery?.trim();
  if (q) return q;
  return queryFromIntent(beat.intent);
}
export function queryFromIntent(intent: string): string {
  return intent.split(/[,.;:]/)[0].trim().split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
}

import { statSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import { LAYOUT } from "../core/paths.js";
import type { ProjectStore } from "../core/store.js";
import type { Beat } from "../core/types.js";
import type { uploadFiles } from "./lambda-assets.js";

/** The project files a beat puts on screen, as the timeline references them. */
export const beatFiles = (b: Beat): (string | null | undefined)[] =>
  [b.assetPath, b.shotPath, b.overlayPath, ...(b.sourceRef.overlays ?? []).map((o) => o.path)];

/** Every file the render will need from the project: the beats' files and the voice the render picks. */
export function projectFiles(store: Pick<ProjectStore, "beats" | "project" | "exists">): (string | null | undefined)[] {
  const voicePath = store.project().voicePath;
  const voice = voicePath && store.exists(voicePath) ? voicePath : LAYOUT.voice;
  return [...store.beats().flatMap(beatFiles), voice];
}

export interface PreUploader {
  /** Queue project files; the upload starts right away in the background. Missing files are left out. */
  add(rels: (string | null | undefined)[]): void;
  /** Wait for everything queued so far. Never throws. */
  flush(): Promise<void>;
}

export interface PreUploadDeps {
  upload?: typeof uploadFiles;
  withProfile?: <T>(cfg: StepContext["settings"]["render"]["lambda"], fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
}

/** Files this process already put on S3, by project and path, with the size and time they had then. */
const sent = new Map<string, string>();

/**
 * For a Lambda render: upload each finished file while the other steps are still working, so the render step only
 * checks them (uploadAssets skips a file S3 already has with the same size and sha256). Best effort: the first
 * error turns it off with one note, and the render uploads whatever is missing. Null for a local render.
 */
export function preUploader(ctx: Pick<StepContext, "store" | "settings" | "signal" | "note">, deps: PreUploadDeps = {}): PreUploader | null {
  const cfg = ctx.settings.render.lambda;
  const bucketName = cfg.bucketName;
  if (ctx.settings.render.engine !== "lambda" || !bucketName) return null;
  let pending: string[] = [];
  const inFlight = new Set<string>();
  let running: Promise<void> | null = null;
  let off = false;
  let warned = false;
  const key = (rel: string) => `${ctx.store.id}/${rel}`;
  const stamp = (rel: string): string | null => {
    try {
      const st = statSync(ctx.store.path(rel));
      return st.isFile() ? `${st.size}:${st.mtimeMs}` : null;
    } catch {
      return null;
    }
  };
  const stop = (e: unknown) => {
    off = true;
    pending = [];
    ctx.note(`stopped uploading files to S3 ahead of the render (${(e instanceof Error ? e.message : String(e)).slice(0, 200)}); the render step uploads them instead`);
  };
  const drain = async () => {
    let upload: typeof uploadFiles;
    let withProfile: NonNullable<PreUploadDeps["withProfile"]>;
    try {
      // Loaded only for a Lambda render: the AWS SDK is large.
      upload = deps.upload ?? (await import("./lambda-assets.js")).uploadFiles;
      withProfile = deps.withProfile ?? (await import("./lambda.js")).withProfile;
    } catch (e) {
      return stop(e);
    }
    while (pending.length && !off && !ctx.signal.aborted) {
      const batch = pending;
      pending = [];
      const stamps = new Map(batch.map((rel) => [rel, stamp(rel)]));
      for (const rel of batch) inFlight.add(rel);
      try {
        const r = await withProfile(cfg, () => upload({ rels: batch, projectId: ctx.store.id, projectDir: ctx.store.dir, bucketName, signal: ctx.signal }), ctx.signal);
        for (const rel of r.done) {
          const s = stamps.get(rel);
          if (s) sent.set(key(rel), s);
        }
        if (r.failed.length && !warned) {
          warned = true;
          ctx.note(`could not upload ${r.failed[0].rel} to S3 ahead of the render (${r.failed[0].error.slice(0, 200)}); the render step tries again`);
        }
      } catch (e) {
        if (ctx.signal.aborted) return;
        stop(e);
      } finally {
        for (const rel of batch) inFlight.delete(rel);
      }
    }
  };
  const start = () => {
    if (running || off || !pending.length) return;
    running = drain()
      .catch(stop)
      .finally(() => {
        running = null;
        if (!ctx.signal.aborted) start(); // files added while the last batch finished
      });
  };
  return {
    add(rels) {
      if (off) return;
      for (const r of rels) {
        if (!r) continue;
        const rel = r.split("\\").join("/");
        const s = stamp(rel);
        if (!s || sent.get(key(rel)) === s || inFlight.has(rel) || pending.includes(rel)) continue;
        pending.push(rel);
      }
      start();
    },
    async flush() {
      while (running) await running;
    },
  };
}

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { getAwsClient } from "@remotion/lambda/client";
import { imageProblem } from "../core/media.js";
import { APP_ROOT } from "../core/paths.js";
import { pool } from "../core/pool.js";
import type { Timeline } from "./timeline.js";

export const LAMBDA_REGION = "ap-southeast-2";

function relativePath(path: string): string {
  const rel = path.replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || rel.includes(":") || rel.split("/").some((s) => !s || s === "." || s === "..")) {
    throw new Error(`Lambda asset must be a safe relative path: ${path}`);
  }
  return rel;
}

/** Walk the timeline so new nested *Rel references are picked up too. */
export function collectAssets(timeline: Timeline): string[] {
  const paths = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(visit);
    const obj = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(obj)) {
      if ((key.endsWith("Rel") || key === "rel") && typeof child === "string" && child) {
        if (obj.missing === true && (key === "assetRel" || key === "rel")) continue;
        paths.add(relativePath(child));
      } else visit(child);
    }
  };
  visit(timeline);
  return [...paths].sort();
}

export function projectPrefix(projectId: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) throw new Error("Invalid Lambda project ID");
  return `projects/${projectId}/`;
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".m4v": "video/mp4",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
};

/** Files hashed, checked and uploaded at once. S3 handles far more; this keeps memory and sockets modest. */
export const UPLOAD_CONCURRENCY = 12;

interface AssetFile { rel: string; file: string; size: number }
const s3Client = (get: typeof getAwsClient = getAwsClient) => get({ region: LAMBDA_REGION, service: "s3" });
type S3 = ReturnType<typeof s3Client>;

/** Find the file behind a timeline path and refuse anything outside its folder or a cut-short picture. */
async function resolveAsset(rel: string, projectDir: string, assetsDir?: string): Promise<AssetFile> {
  const shared = rel.startsWith("_assets/");
  const root = await realpath(shared ? assetsDir ?? join(APP_ROOT, "assets") : projectDir);
  const file = await realpath(resolve(root, shared ? rel.slice("_assets/".length) : rel));
  if (!file.startsWith(root + sep)) throw new Error(`Lambda asset is outside its asset directory: ${rel}`);
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`Lambda asset is not a file: ${rel}`);
  // A cut-short picture renders as a grey or half-drawn frame; stop before paying for the render.
  if (/.(png|jpe?g|webp)$/i.test(rel)) {
    const broken = imageProblem(await readFile(file));
    if (broken) throw new Error(`${rel} is broken (${broken}). Redo that scene's picture, then render again.`);
  }
  return { rel, file, size: info.size };
}

/** Upload one file unless S3 already has it with the same size and sha256. True when it was uploaded. */
async function putIfChanged(s3: S3, bucketName: string, prefix: string, { rel, file, size }: AssetFile, signal: AbortSignal, onNote?: (text: string) => void): Promise<boolean> {
  const { client, sdk } = s3;
  signal.throwIfAborted();
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const Key = prefix + rel;
  try {
    const head = await client.send(new sdk.HeadObjectCommand({ Bucket: bucketName, Key }), { abortSignal: signal });
    if (head.ContentLength === size && head.Metadata?.sha256 === sha256) return false;
  } catch (error) {
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name !== "NotFound" && e.name !== "NoSuchKey" && e.$metadata?.httpStatusCode !== 404) throw error;
  }
  signal.throwIfAborted();
  onNote?.(`uploading ${rel}`);
  const body = createReadStream(file, { signal });
  try {
    await client.send(new sdk.PutObjectCommand({
      Bucket: bucketName, Key, Body: body, ContentLength: size,
      ContentType: MIME[extname(rel).toLowerCase()] ?? "application/octet-stream",
      Metadata: { sha256 }, ACL: "public-read",
    }), { abortSignal: signal });
    return true;
  } finally { body.destroy(); }
}

export async function uploadAssets(opts: {
  timeline: Timeline; projectId: string; projectDir: string; bucketName: string; signal?: AbortSignal;
  onNote?: (text: string) => void; assetsDir?: string; concurrency?: number;
}, deps: { getAwsClient?: typeof getAwsClient } = {}): Promise<string> {
  opts.signal?.throwIfAborted();
  const s3 = s3Client(deps.getAwsClient);
  const prefix = projectPrefix(opts.projectId);
  // The first failure stops the other uploads, so a broken picture or a denied request ends the step quickly.
  const stop = new AbortController();
  const onAbort = () => stop.abort(opts.signal?.reason);
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  const signal = stop.signal;
  const assets = collectAssets(opts.timeline);
  let uploaded = 0;
  let failure: unknown;
  const conc = Math.max(1, opts.concurrency ?? UPLOAD_CONCURRENCY);
  // Check every file first: a broken picture stops the render before anything is uploaded.
  const checks = await pool(assets, conc, async (rel) => {
    signal.throwIfAborted();
    return resolveAsset(rel, opts.projectDir, opts.assetsDir);
  });
  const bad = checks.find((c) => c.status === "rejected");
  if (bad) {
    opts.signal?.removeEventListener("abort", onAbort);
    throw (bad as PromiseRejectedResult).reason;
  }
  const files = checks.map((c) => (c as PromiseFulfilledResult<AssetFile>).value);
  try {
    await pool(files, conc, async (f) => {
      if (failure) return;
      try {
        if (await putIfChanged(s3, opts.bucketName, prefix, f, signal, opts.onNote)) uploaded++;
      } catch (error) {
        if (!failure) failure = error;
        stop.abort(error);
      }
    });
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
  opts.signal?.throwIfAborted();
  if (failure) throw failure;
  opts.onNote?.(`uploaded ${uploaded} of ${assets.length} files; ${assets.length - uploaded} were already on S3`);
  return `https://${opts.bucketName}.s3.${LAMBDA_REGION}.amazonaws.com/${prefix.slice(0, -1)}`;
}

export interface UploadFilesResult {
  /** Paths now on S3, uploaded or already there. */
  done: string[];
  uploaded: number;
  /** Paths that could not be uploaded, with why. */
  failed: { rel: string; error: string }[];
}

/**
 * Upload some project files ahead of the render, to the same keys uploadAssets uses. Every file is tried on its own;
 * a failure is returned, not thrown, except cancellation.
 */
export async function uploadFiles(opts: {
  rels: string[]; projectId: string; projectDir: string; bucketName: string; signal?: AbortSignal; concurrency?: number;
}, deps: { getAwsClient?: typeof getAwsClient } = {}): Promise<UploadFilesResult> {
  const signal = opts.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const s3 = s3Client(deps.getAwsClient);
  const prefix = projectPrefix(opts.projectId);
  const out: UploadFilesResult = { done: [], uploaded: 0, failed: [] };
  await pool([...new Set(opts.rels)], Math.max(1, opts.concurrency ?? UPLOAD_CONCURRENCY), async (rel) => {
    try {
      const f = await resolveAsset(relativePath(rel), opts.projectDir);
      if (await putIfChanged(s3, opts.bucketName, prefix, f, signal)) out.uploaded++;
      out.done.push(rel);
    } catch (e) {
      if (signal.aborted) return;
      out.failed.push({ rel, error: e instanceof Error ? e.message : String(e) });
    }
  });
  signal.throwIfAborted();
  return out;
}

/** Delete only AvatarCut uploads; leave the shared Remotion bucket and sites alone. */
export async function deleteProjectAssets(bucketName: string, deps: { getAwsClient?: typeof getAwsClient } = {}): Promise<void> {
  const { client, sdk } = (deps.getAwsClient ?? getAwsClient)({ region: LAMBDA_REGION, service: "s3" });
  let ContinuationToken: string | undefined;
  do {
    const page = await client.send(new sdk.ListObjectsV2Command({ Bucket: bucketName, Prefix: "projects/", ContinuationToken }));
    const Objects = (page.Contents ?? []).flatMap((o) => o.Key ? [{ Key: o.Key }] : []);
    if (Objects.length) {
      const result = await client.send(new sdk.DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects, Quiet: true } }));
      if (result.Errors?.length) throw new Error(`Could not delete Lambda assets: ${result.Errors.map((e) => `${e.Key}: ${e.Message}`).join("; ")}`);
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
}

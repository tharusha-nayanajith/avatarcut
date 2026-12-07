// Public file hosting. Video models take images and audio by URL, so local files are uploaded first.
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { randomBytes } from "node:crypto";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Settings } from "./settings.js";
import { mediaTypeFromExt } from "./media.js";

export type HostFn = (path: string, signal?: AbortSignal) => Promise<string>;

const LITTERBOX = "https://litterbox.catbox.moe/resources/internals/api.php";

/** Returns a hosting function, or null when hosting is off or incomplete (callers keep the still and note it). */
export function makeHost(settings: Settings): HostFn | null {
  const h = settings.hosting;
  if (h.provider === "s3") {
    const missing = (["bucket", "accessKeyId", "secretAccessKey"] as const).filter((k) => !h.s3[k]);
    if (missing.length) return null;
    return (path, signal) => hostS3(settings, path, signal);
  }
  if (h.provider === "litterbox") return hostLitterbox;
  return null;
}

export function hostingProblem(settings: Settings): string | null {
  const h = settings.hosting;
  if (h.provider === "none") return "no file hosting set up (hosting.provider is none)";
  if (h.provider === "s3") {
    const missing = (["bucket", "accessKeyId", "secretAccessKey"] as const).filter((k) => !h.s3[k]);
    if (missing.length) return `S3 hosting is missing: ${missing.join(", ")}`;
  }
  return null;
}

async function hostS3(settings: Settings, path: string, signal?: AbortSignal): Promise<string> {
  const c = settings.hosting.s3;
  const client = new S3Client({
    region: c.region || "auto",
    endpoint: c.endpoint || undefined,
    forcePathStyle: !!c.endpoint,
    credentials: { accessKeyId: c.accessKeyId!, secretAccessKey: c.secretAccessKey! },
  });
  const key = `${c.prefix || "rs"}/${Date.now()}-${randomBytes(6).toString("hex")}${extname(path).toLowerCase()}`;
  try {
    await client.send(
      new PutObjectCommand({ Bucket: c.bucket!, Key: key, Body: readFileSync(path), ContentType: mediaTypeFromExt(path) }),
      { abortSignal: signal },
    );
    const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: c.bucket!, Key: key }), { expiresIn: 3600 });
    await verifyUrl(url, signal);
    return url;
  } catch (e) {
    throw new Error(explainS3(e));
  }
}

async function hostLitterbox(path: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.set("reqtype", "fileupload");
  form.set("time", "1h");
  const name = randomBytes(8).toString("hex") + extname(path).toLowerCase();
  form.set("fileToUpload", new Blob([readFileSync(path)], { type: mediaTypeFromExt(path) }), name);
  const res = await fetch(LITTERBOX, { method: "POST", body: form, signal });
  const url = (await res.text()).trim();
  if (!res.ok || !url.startsWith("https://")) throw new Error(`litterbox upload of ${basename(path)} failed: ${url.slice(0, 120)}`);
  return url;
}

export async function verifyUrl(url: string, signal?: AbortSignal): Promise<void> {
  const r = await fetch(url, { headers: { Range: "bytes=0-1" }, redirect: "follow", signal });
  const type = r.headers.get("content-type");
  if (!(r.status === 200 || r.status === 206) || !type || type.includes("text/html"))
    throw new Error(`hosted file is not readable (status ${r.status}); the key needs read access too`);
}

function explainS3(e: unknown): string {
  const err = e as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const m = `${err.name ?? ""} ${err.Code ?? ""} ${err.message ?? ""}`;
  const status = err.$metadata?.httpStatusCode;
  if (/SSL|TLS|handshake|EPROTO/i.test(m)) return "S3 endpoint looks wrong (TLS failed); check the account id in the endpoint";
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return "S3 endpoint does not exist (DNS lookup failed)";
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(m)) return "S3 endpoint cannot be reached";
  if (/NoSuchBucket/i.test(m) || status === 404) return "S3 bucket does not exist";
  if (/InvalidAccessKeyId/i.test(m)) return "S3 access key id is wrong";
  if (/SignatureDoesNotMatch/i.test(m)) return "S3 secret access key is wrong";
  if (/AccessDenied/i.test(m) || status === 401 || status === 403) return "S3 key cannot write to the bucket";
  if (/region/i.test(m)) return "S3 region is wrong";
  return `S3 hosting failed: ${(err.message ?? String(e)).slice(0, 100)}`;
}

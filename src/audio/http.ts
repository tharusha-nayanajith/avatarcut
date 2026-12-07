import { sleep } from "../core/pool.js";

/** An HTTP failure that keeps the status so callers can tell transient errors from permanent ones. */
export class HttpError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "HttpError";
  }
}

/** Tunable so tests do not wait for real back-off. */
export const httpConfig = { retries: 3, retryBaseMs: 1000, jitterMs: 500 };

export interface ReqInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

/**
 * fetch with the shared retry policy: up to 3 retries on 429 and 503 with a delay of 1000 x 2^attempt ms plus
 * up to 500 ms of jitter. A 401 reports that the service does not know the key. Other failures throw an
 * HttpError carrying the status. Network-level errors from fetch propagate as they are.
 */
export async function request(service: string, url: string, init: ReqInit = {}): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body as BodyInit | undefined, signal: init.signal });
    if (res.ok) return res;
    if ((res.status === 429 || res.status === 503) && attempt < httpConfig.retries) {
      await res.arrayBuffer().catch(() => undefined);
      await sleep(httpConfig.retryBaseMs * 2 ** attempt + Math.random() * httpConfig.jitterMs, init.signal);
      continue;
    }
    const detail = await res.text().catch(() => "");
    throw failure(service, res.status, detail);
  }
}

function failure(service: string, status: number, detail: string): HttpError {
  if (status === 401) return new HttpError(`${service} does not recognise this API key (HTTP 401). Check the key in settings.`, 401);
  if (status === 402) return new HttpError(`${service} says the account is out of credit (HTTP 402). Top up the account or pick another voice service.`, 402);
  const snippet = detail.replace(/\s+/g, " ").trim().slice(0, 300);
  return new HttpError(`${service} request failed with HTTP ${status}${snippet ? `: ${snippet}` : ""}`, status);
}

export async function requestJson<T = any>(service: string, url: string, init: ReqInit = {}): Promise<{ json: T; headers: Headers }> {
  const res = await request(service, url, init);
  return { json: (await res.json()) as T, headers: res.headers };
}

/** Poll until `step` reports done. The timeout error mentions "timed out", which counts as transient. */
export async function pollUntil<T>(
  step: () => Promise<{ done: true; value: T } | { done: false }>,
  opts: { intervalMs: number; timeoutMs: number; signal?: AbortSignal; what: string },
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const r = await step();
    if (r.done) return r.value;
    if (Date.now() - t0 > opts.timeoutMs) throw new Error(`${opts.what} timed out after ${Math.round(opts.timeoutMs / 60000)} minutes`);
    await sleep(opts.intervalMs, opts.signal);
  }
}

const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/** Worth trying the next voice service for (6.8): server overload, network trouble, timeouts. */
export function isTransient(err: unknown): boolean {
  const e = err as { status?: number; code?: string; cause?: { code?: string }; message?: string } | null;
  if (!e) return false;
  if (typeof e.status === "number" && TRANSIENT_STATUS.has(e.status)) return true;
  const code = e.code ?? e.cause?.code;
  if (code && TRANSIENT_CODES.has(code)) return true;
  if (err instanceof TypeError) return true; // fetch reports network failures as TypeError
  return /time(d)?[ -]?out/i.test(String(e.message ?? ""));
}

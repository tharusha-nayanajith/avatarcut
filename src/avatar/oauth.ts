// OAuth plumbing for the HeyGen MCP server: a file-backed client provider (tokens, registered client, PKCE
// verifier) and a one-shot loopback listener that receives the browser redirect.
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { workspaceRoot } from "../core/paths.js";
import { writeJson } from "../core/store.js";

export const CLIENT_NAME = "avatarcut";
export const DEFAULT_PORT = 48217;
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** Thrown by non-interactive calls when no saved login exists (only an explicit user action starts a login). */
export class HeygenNotConnectedError extends Error {
  constructor(message = "HeyGen is not connected. Run `avatarcut heygen-login` to sign in.") {
    super(message);
    this.name = "HeygenNotConnectedError";
  }
}

export interface AuthFile {
  tokens?: OAuthTokens;
  clientInfo?: OAuthClientInformationMixed;
  codeVerifier?: string;
  redirectUrl?: string;
}

export const authFilePath = () => join(workspaceRoot(), "heygen-auth.json");

/** Reads and writes the auth file. Every read hits the disk so two processes stay consistent. */
export class AuthStore {
  constructor(readonly path: string = authFilePath()) {}

  read(): AuthFile {
    if (!existsSync(this.path)) return {};
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as AuthFile;
    } catch {
      return {};
    }
  }
  update(patch: Partial<AuthFile>): void {
    const next: Record<string, unknown> = { ...this.read(), ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    writeJson(this.path, next);
    try {
      chmodSync(this.path, 0o600); // best effort; a no-op on Windows
    } catch {
      /* ignore */
    }
  }
  clear(): void {
    writeJson(this.path, {});
  }
  hasLogin(): boolean {
    const t = this.read().tokens;
    return !!(t?.access_token || t?.refresh_token);
  }
}

export interface ProviderOptions {
  store?: AuthStore;
  /** Redirect URL for this session. Interactive logins pass the loopback address they are listening on. */
  redirectUrl?: string;
  /** Called with the authorization URL. Absent means the provider is non-interactive. */
  onRedirect?: (url: URL) => void | Promise<void>;
}

export class FileOAuthProvider implements OAuthClientProvider {
  private readonly store: AuthStore;
  private readonly _redirectUrl: string;
  private readonly onRedirect?: (url: URL) => void | Promise<void>;
  private _state: string | undefined;

  constructor(opts: ProviderOptions = {}) {
    this.store = opts.store ?? new AuthStore();
    this.onRedirect = opts.onRedirect;
    const saved = this.store.read();
    this._redirectUrl = opts.redirectUrl ?? saved.redirectUrl ?? `http://127.0.0.1:${DEFAULT_PORT}/callback`;
  }

  get redirectUrl(): string {
    return this._redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: CLIENT_NAME,
      redirect_uris: [this._redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none", // public client, no secret
    };
  }

  state(): string {
    this._state = randomBytes(16).toString("hex");
    return this._state;
  }

  /** A client registered for a different redirect URL is ignored, which makes the SDK register a new one. */
  clientInformation(): OAuthClientInformationMixed | undefined {
    const info = this.store.read().clientInfo as (OAuthClientInformationMixed & { redirect_uris?: string[] }) | undefined;
    if (!info) return undefined;
    if (info.redirect_uris && !info.redirect_uris.includes(this._redirectUrl)) return undefined;
    return info;
  }
  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.store.update({ clientInfo: info, redirectUrl: this._redirectUrl });
  }

  tokens(): OAuthTokens | undefined {
    return this.store.read().tokens;
  }
  saveTokens(tokens: OAuthTokens): void {
    // A refresh response may omit the refresh token; keep the one we have.
    const old = this.store.read().tokens;
    this.store.update({ tokens: { ...tokens, refresh_token: tokens.refresh_token ?? old?.refresh_token } });
  }

  saveCodeVerifier(v: string): void {
    this.store.update({ codeVerifier: v });
  }
  codeVerifier(): string {
    const v = this.store.read().codeVerifier;
    if (!v) throw new Error("no saved PKCE verifier; start the HeyGen login again");
    return v;
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.onRedirect) throw new HeygenNotConnectedError();
    await this.onRedirect(url);
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all") this.store.clear();
    else if (scope === "client") this.store.update({ clientInfo: undefined });
    else if (scope === "tokens") this.store.update({ tokens: undefined });
    else if (scope === "verifier") this.store.update({ codeVerifier: undefined });
  }
}

export interface Loopback {
  redirectUrl: string;
  port: number;
  /** Set the state value the callback must carry (taken from the authorization URL). */
  expectState(state: string | null): void;
  /** Resolves with the authorization code, rejects on error, timeout or abort. */
  waitForCode(timeoutMs?: number, signal?: AbortSignal): Promise<string>;
  close(): void;
}

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:3rem"><h2>${title}</h2><p>${body}</p></body>`;

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

/** Start the loopback listener on the preferred port, or a random free one when it is busy. */
export async function startLoopback(preferredPort = DEFAULT_PORT): Promise<Loopback> {
  let expected: string | null = null;
  let settle!: { resolve: (c: string) => void; reject: (e: Error) => void };
  const codePromise = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
  codePromise.catch(() => undefined); // surfaced through waitForCode, never as an unhandled rejection

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const err = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (err) {
      res.writeHead(400).end(page("HeyGen sign-in failed", "You can close this tab and try again."));
      settle.reject(new Error(`HeyGen sign-in failed: ${url.searchParams.get("error_description") ?? err}`));
    } else if (!code || (expected !== null && state !== expected)) {
      res.writeHead(400).end(page("HeyGen sign-in failed", "The response did not match this login attempt."));
      settle.reject(new Error("HeyGen sign-in response was missing the code or carried the wrong state"));
    } else {
      res.writeHead(200).end(page("Connected to HeyGen", "You can close this tab and go back to avatarcut."));
      settle.resolve(code);
    }
  });

  let port: number;
  try {
    port = await listen(server, preferredPort);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    port = await listen(server, 0);
  }

  return {
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    port,
    expectState: (s) => void (expected = s),
    waitForCode(timeoutMs = LOGIN_TIMEOUT_MS, signal) {
      return new Promise<string>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("HeyGen sign-in timed out after 5 minutes")), timeoutMs);
        const onAbort = () => reject(new Error("cancelled"));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
        codePromise.then(resolve, reject).finally(() => {
          clearTimeout(t);
          signal?.removeEventListener("abort", onAbort);
        });
      });
    },
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

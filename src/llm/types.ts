import type { z } from "zod";

/** Calling code never names a model, only a role. */
export type Role = "textPlanner" | "textCheap" | "visionCheap" | "transcriptCheap";

export interface Usage {
  model: string;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  estimated: boolean;
  provider?: "openrouter" | "claude-code" | "codex";
  coveredBy?: string | null;
}

export interface LlmImage {
  mediaType: string; // image/png, image/jpeg, image/webp
  data: Buffer;
}

export interface CallOptions {
  images?: LlmImage[];
  temperature?: number;
  signal?: AbortSignal;
  reasoning?: "low" | "medium" | "high";
  timeoutMs?: number;
  /** OpenRouter-only extra content parts, e.g. a YouTube `video_url` part for transcriptCheap. */
  extraParts?: unknown[];
}

export interface ObjectCall<S extends z.ZodType> extends CallOptions {
  role: Role;
  schema: S;
  system: string;
  prompt: string;
  /** Short name for logs and the JSON schema title. */
  name?: string;
}

export interface TextCall extends CallOptions {
  role: Role;
  system: string;
  prompt: string;
}

/** One link of the chain (OpenRouter, Claude Code or Codex) and also the chain itself. */
export interface Llm {
  object<S extends z.ZodType>(call: ObjectCall<S>): Promise<{ object: z.infer<S>; usage: Usage }>;
  text(call: TextCall): Promise<{ text: string; usage: Usage }>;
}

/** A plan link (Claude Code / Codex) also reports whether it should be tried for a role. */
export interface PlanLink extends Llm {
  name: "claude-code" | "codex";
  usableFor(role: Role): boolean;
}

export class UserAbortError extends Error {
  constructor() {
    super("cancelled");
    this.name = "UserAbortError";
  }
}

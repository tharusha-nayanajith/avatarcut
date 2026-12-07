import type { Llm } from "../llm/types.js";
import type { Settings } from "./settings.js";
import type { ProjectStore } from "./store.js";
import type { StepName } from "./types.js";

/** What every step receives. Steps never construct their own LLM, store or settings. */
export interface StepContext {
  step: StepName;
  store: ProjectStore;
  settings: Settings;
  /** Role-based LLM chain. Every successful call is already recorded in the ledger under this step. */
  llm: Llm;
  signal: AbortSignal;
  /** Free-text status line (shown in the CLI and stored as the step message). */
  note(text: string): void;
  progress(done: number, total: number): void;
  /** Record a non-LLM cost row (images, video jobs, avatar takes, voice). */
  cost(row: { model: string; usd: number; beatId?: string | null; tokensIn?: number; tokensOut?: number; estimated?: boolean; coveredBy?: string | null; credits?: number | null }): void;
  /** Mark this step skipped instead of done (the runner keeps whatever status the step set). */
  skip(reason: string): void;
  /** For a Lambda render: hand finished project files to the background S3 upload. Absent for a local render. */
  preUpload?: (rels: (string | null | undefined)[]) => void;
}

export type StepFn = (ctx: StepContext) => Promise<void>;

/** Thrown by a step for a plain-language failure that the CLI prints without a stack trace. */
export class StepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StepError";
  }
}

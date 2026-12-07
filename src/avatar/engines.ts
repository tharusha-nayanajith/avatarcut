// Avatar engines: the common interface, the fallback chain, and the OpenRouter video engine.
// The HeyGen engine lives in heygen.ts; src/steps/avatar.ts builds the chain from both.
import { runVideoJob, VideoRefused } from "../core/openrouter.js";
import type { Settings } from "../core/settings.js";
import type { HostFn } from "../core/hosting.js";

export type AvatarAspect = "16:9" | "9:16";
export type AvatarResolution = "720p" | "1080p";

export interface AvatarInput {
  model: string;
  prompt: string;
  imagePath: string;
  audioPath: string;
  seconds: number;
  gesture?: string | null;
  aspectRatio: AvatarAspect;
  resolution: AvatarResolution;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
}

export type CanTake = { ok: true } | { ok: false; reason: string };

export interface AvatarQuote {
  usd: number;
  credits?: number | null;
  /** Set when a subscription pays (no cash leaves the account) */
  coveredBy?: string | null;
  estimated: boolean;
}

export interface AvatarResult {
  bytes: Buffer;
  jobId: string;
  usd: number;
  estimated: boolean;
  /** Model label recorded on the beat and in the ledger */
  model: string;
  engine: string;
  credits?: number | null;
  coveredBy?: string | null;
}

export interface AvatarEngine {
  readonly name: string;
  canTake(input: AvatarInput): Promise<CanTake>;
  quote(input: AvatarInput): Promise<AvatarQuote>;
  run(input: AvatarInput): Promise<AvatarResult>;
  close?(): Promise<void>;
}

/** An engine declined or failed the job in a way another engine may handle. Timeouts and cancels are not refusals. */
export class AvatarRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AvatarRefused";
  }
}

/**
 * Try engines in order. An engine whose canTake says no is skipped; an AvatarRefused moves on to the next engine.
 * Any other error (timeout, abort, bug) stops the chain. The last engine's reason or refusal is thrown.
 */
export function withAvatarChain(engines: AvatarEngine[]): AvatarEngine {
  if (!engines.length) throw new Error("no avatar engines configured");
  const last = engines.length - 1;

  async function pick(input: AvatarInput): Promise<{ engine: AvatarEngine; can: CanTake }> {
    for (let i = 0; i < last; i++) {
      const can = await engines[i].canTake(input);
      if (can.ok) return { engine: engines[i], can };
    }
    return { engine: engines[last], can: await engines[last].canTake(input) };
  }

  return {
    name: engines.map((e) => e.name).join(" > "),
    async canTake(input) {
      return (await pick(input)).can;
    },
    async quote(input) {
      return (await pick(input)).engine.quote(input);
    },
    async run(input) {
      for (let i = 0; i <= last; i++) {
        const engine = engines[i];
        const can = await engine.canTake(input);
        if (!can.ok) {
          if (i === last) throw new AvatarRefused(can.reason);
          continue;
        }
        try {
          return await engine.run(input);
        } catch (e) {
          if (e instanceof AvatarRefused && i < last && !input.signal?.aborted) continue;
          throw e;
        }
      }
      throw new AvatarRefused("no avatar engine could take this job");
    },
    async close() {
      await Promise.allSettled(engines.map((e) => e.close?.()));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// OpenRouter engine

/** Talking-video models on OpenRouter. USD per second at 480p (flat models ignore the resolution). */
export const AVATAR_MODELS: { id: string; usdPerSec480: number; flat?: boolean; minS: number; maxS: number }[] = [
  { id: "bytedance/seedance-2.5", usdPerSec480: 0.1028, minS: 4, maxS: 15 },
  { id: "bytedance/seedance-2.0", usdPerSec480: 0.06726, minS: 4, maxS: 15 },
  { id: "bytedance/seedance-2.0-fast", usdPerSec480: 0.04035, minS: 4, maxS: 15 },
  { id: "minimax/hailuo-3", usdPerSec480: 0.13, flat: true, minS: 6, maxS: 10 },
];

/** Used when settings.models.avatar still points at a HeyGen id: cheapest of the talking models in the table. */
export const DEFAULT_OPENROUTER_AVATAR_MODEL = "bytedance/seedance-2.0-fast";

export function pickOpenRouterAvatarModel(settings: Settings): string {
  const m = settings.models.avatar;
  return m && !m.startsWith("heygen/") ? m : DEFAULT_OPENROUTER_AVATAR_MODEL;
}

export function avatarModelUsdPerSec(model: string, resolution: AvatarResolution): number | null {
  const m = AVATAR_MODELS.find((x) => x.id === model);
  if (!m) return null;
  if (m.flat) return m.usdPerSec480;
  const f = resolution === "1080p" ? 5.06 : 2.25;
  return Math.round(m.usdPerSec480 * f * 10000) / 10000;
}

export function avatarModelRange(model: string): { min: number; max: number } {
  const m = AVATAR_MODELS.find((x) => x.id === model);
  return m ? { min: m.minS, max: m.maxS } : { min: 4, max: 12 };
}

export function openRouterAvatarPrompt(gesture?: string | null): string {
  const base =
    "One continuous shot of the person in the reference picture talking straight to the camera. Their lips and jaw follow the " +
    "supplied audio exactly. Keep the same face, clothing, room and framing from start to end, with natural blinking and small " +
    "head movements. No cuts, no captions, no added objects.";
  return gesture ? `${base} Body language: ${gesture}` : base;
}

export class OpenRouterAvatarEngine implements AvatarEngine {
  readonly name = "openrouter";
  private readonly imageUrls = new Map<string, Promise<string>>();

  constructor(
    private readonly settings: Settings,
    private readonly host: HostFn | null,
    private readonly model: string = pickOpenRouterAvatarModel(settings),
  ) {}

  async canTake(input: AvatarInput): Promise<CanTake> {
    if (!this.settings.keys.openRouter) return { ok: false, reason: "no OpenRouter key" };
    if (!this.host) return { ok: false, reason: "no file hosting set up (pick litterbox or s3 in settings): video models need public URLs" };
    const { max } = avatarModelRange(this.model);
    if (input.seconds > max) return { ok: false, reason: `${this.model} makes clips up to ${max} s, this take is ${Math.ceil(input.seconds)} s` };
    return { ok: true };
  }

  async quote(input: AvatarInput): Promise<AvatarQuote> {
    const perSec = avatarModelUsdPerSec(this.model, input.resolution) ?? this.settings.prices.avatarUsdPerSec;
    const { min, max } = avatarModelRange(this.model);
    const billed = Math.min(max, Math.max(min, Math.ceil(input.seconds)));
    return { usd: Math.round(billed * perSec * 10000) / 10000, estimated: true };
  }

  async run(input: AvatarInput): Promise<AvatarResult> {
    const host = this.host;
    if (!host) throw new AvatarRefused("no file hosting set up");
    let imageUrl = this.imageUrls.get(input.imagePath);
    if (!imageUrl) {
      imageUrl = host(input.imagePath, input.signal);
      this.imageUrls.set(input.imagePath, imageUrl);
      imageUrl.catch(() => this.imageUrls.delete(input.imagePath));
    }
    const [imgUrl, audioUrl] = await Promise.all([imageUrl, host(input.audioPath, input.signal)]);
    const { min, max } = avatarModelRange(this.model);
    try {
      const r = await runVideoJob(this.settings.keys.openRouter, {
        model: this.model,
        prompt: openRouterAvatarPrompt(input.gesture),
        imageUrl: imgUrl,
        audioUrl,
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        duration: Math.min(max, Math.max(min, Math.ceil(input.seconds))),
        signal: input.signal,
        onStatus: (s) => input.onStatus?.(s),
      });
      const usd = r.estimated ? (await this.quote(input)).usd : r.usd;
      return { bytes: r.bytes, jobId: r.jobId, usd, estimated: r.estimated, model: this.model, engine: this.name };
    } catch (e) {
      if (e instanceof VideoRefused) throw new AvatarRefused(e.message);
      throw e;
    }
  }
}

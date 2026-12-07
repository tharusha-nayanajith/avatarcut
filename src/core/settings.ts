import { join } from "node:path";
import { z } from "zod";
import { workspaceRoot } from "./paths.js";
import { readJson, writeJson } from "./store.js";

const effort = z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium");

const planRoles = {
  thinking: z.boolean().default(true),
  writing: z.boolean().default(true),
  vision: z.boolean().default(true),
};

export const SettingsSchema = z.object({
  keys: z
    .object({
      openRouter: z.string().optional(),
      ai33: z.string().optional(),
      elevenLabs: z.string().optional(),
      genaipro: z.string().optional(),
      xai: z.string().optional(),
      fishAudio: z.string().optional(),
      serper: z.string().optional(),
      assemblyAi: z.string().optional(),
    })
    .prefault({}),
  youtubeCookiesPath: z.string().optional(),
  voiceOrder: z.array(z.enum(["fishaudio", "ai33", "genaipro", "elevenlabs", "xai", "windows"])).default([]),
  planOrder: z.enum(["claude", "codex"]).default("claude"),
  claude: z
    .object({
      enabled: z.boolean().default(true),
      ...planRoles,
      models: z
        .object({
          planner: z.string().default("claude-fable-5-1"),
          writer: z.string().default("claude-opus-5-5"),
          vision: z.string().default("claude-sonnet-5"),
        })
        .default({ planner: "claude-fable-5-1", writer: "claude-opus-5-5", vision: "claude-sonnet-5" }),
      effort: z.object({ planner: effort, writer: effort, vision: effort }).default({
        planner: "medium",
        writer: "medium",
        vision: "medium",
      }),
      executablePath: z.string().optional(),
    })
    .prefault({}),
  codex: z
    .object({
      enabled: z.boolean().default(false),
      ...planRoles,
      models: z
        .object({
          planner: z.string().default("gpt-6-astra"),
          writer: z.string().default("gpt-5.6-sol"),
          vision: z.string().default("gpt-5.6-terra"),
        })
        .default({ planner: "gpt-6-astra", writer: "gpt-5.6-sol", vision: "gpt-5.6-terra" }),
      effort: z.object({ planner: effort, writer: effort, vision: effort }).default({
        planner: "medium",
        writer: "medium",
        vision: "medium",
      }),
      codexHome: z.string().nullable().default(null),
      // Image generation through the logged-in Codex CLI (ChatGPT plan). Tried before OpenRouter images.
      images: z.boolean().default(false),
      // Model and effort for picture runs. The image tool draws the picture, so a fast model at low effort is enough.
      imageModel: z.string().default("gpt-6-luna"),
      imageEffort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
    })
    .prefault({}),
  models: z
    .object({
      textPlanner: z.string().default("deepseek/deepseek-chat"),
      textCheap: z.string().default("z-ai/glm-5.3-flash"),
      visionCheap: z.string().default("z-ai/glm-5.3-flash"),
      transcriptCheap: z.string().default("google/gemini-2.5-flash-lite"),
      stt: z.string().default("openai/whisper-large-v3"),
      image: z.string().default("openai/gpt-image-2.5-sunburst"),
      imageFallback: z.string().default("bytedance-seed/seedream-4.5"),
      motion: z.string().default("bytedance/seedance-1-5-pro"),
      motionResolution: z.enum(["480p", "720p"]).default("720p"),
      avatar: z.string().default("heygen/avatar-iv"),
      avatarResolution: z.enum(["720p", "1080p"]).default("720p"),
    })
    .prefault({}),
  prices: z
    .object({
      imageUsd: z.number().default(0.01),
      avatarUsdPerSec: z.number().default(0.05),
      motionUsdPerSec: z.number().default(0.05),
      voiceUsd: z.number().default(0.05),
    })
    .prefault({}),
  defaults: z
    .object({
      expressiveVoice: z.boolean().default(true),
      plainMic: z.boolean().default(true), // true = apply the ordinary-microphone shaping
      footageSearch: z.boolean().default(true),
      aspect: z.enum(["16:9", "9:16"]).default("16:9"),
      budgetMode: z.enum(["perMinute", "total"]).default("perMinute"),
      budgetPerMinuteUsd: z.number().default(1),
      budgetUsd: z.number().default(5),
      reviewCut: z.boolean().default(true),
      captions: z.boolean().default(true),
      renderQuality: z.enum(["1080p", "720p", "360p"]).default("1080p"),
      // api = the avatar step makes presenter clips itself; manual = it cuts audio packs to make by hand in HeyGen
      avatarMode: z.enum(["api", "manual"]).default("api"),
      // The book or product plugged in every new project; imagePath is the copy in workspace/defaults/.
      product: z
        .object({
          title: z.string().min(1),
          url: z.string().nullable().default(null),
          imagePath: z.string().nullable().default(null),
          plugStyle: z.enum(["card", "corner", "poster"]).optional(),
          plugAlways: z.boolean().optional(),
        })
        .nullable()
        .default(null),
    })
    .prefault({}),
  heygen: z
    .object({
      enabled: z.boolean().default(true),
      motionPrompt: z.enum(["gestures", "always", "never"]).default("gestures"),
      creditsPerMinute: z.number().default(16),
      motionCreditsPerMinute: z.number().default(40),
      minSceneSeconds: z.number().default(0),
      packSeconds: z.number().min(10).max(600).default(60), // longest manual pack (the HeyGen free plan allows 1 min)
    })
    .prefault({}),
  avatarLipOffsetMs: z.number().int().min(-500).max(500).default(0),
  render: z
    .object({
      engine: z.enum(["local", "lambda"]).default("local"),
      lambda: z
        .object({
          region: z.literal("ap-southeast-2").default("ap-southeast-2"),
          profile: z.string().trim().min(1).optional(),
          memorySizeInMb: z.number().int().min(1024).max(10240).default(3008),
          diskSizeInMb: z.number().int().min(512).max(10240).default(2048),
          timeoutInSeconds: z.number().int().min(1).max(900).default(240),
          framesPerLambda: z.number().int().min(5).optional(),
          concurrency: z.number().int().min(1).max(200).optional(),
          siteName: z.string().regex(/^[a-zA-Z0-9_-]+$/).default("avatarcut"),
          bucketName: z.string().min(1).optional(),
          functionName: z.string().min(1).optional(),
          serveUrl: z.url().optional(),
          keepOutput: z.boolean().default(false),
        })
        .refine((s) => s.framesPerLambda == null || s.concurrency == null, "Set framesPerLambda or concurrency, not both")
        .prefault({}),
    })
    .prefault({}),
  motionProvider: z.enum(["openrouter", "muse"]).default("openrouter"),
  muse: z
    .object({
      executablePath: z.string().optional(),
      email: z.string().optional(),
      proxy: z.string().default("direct"),
      timeoutMs: z.number().int().positive().default(7 * 60_000),
    })
    .prefault({}),
  hosting: z
    .object({
      provider: z.enum(["none", "litterbox", "s3"]).default("none"),
      s3: z
        .object({
          endpoint: z.string().optional(),
          region: z.string().default("auto"),
          bucket: z.string().optional(),
          accessKeyId: z.string().optional(),
          secretAccessKey: z.string().optional(),
          prefix: z.string().default("rs"),
        })
        .prefault({}),
    })
    .prefault({}),
  maxRunning: z.number().int().default(3),
});

export type Settings = z.infer<typeof SettingsSchema>;

export const MIN_BUDGET_PER_MINUTE = 0.15;
export const DEFAULT_VOICE_ORDER = ["fishaudio", "ai33", "genaipro", "elevenlabs", "xai"] as const;

export function settingsPath(): string {
  return join(workspaceRoot(), "settings.json");
}

/** Env vars win over settings.json so keys can live in .env. */
function envKeys(): Settings["keys"] {
  const e = process.env;
  const pick = (k: string) => (e[k] && e[k]!.trim() ? e[k]!.trim() : undefined);
  return {
    openRouter: pick("OPENROUTER_API_KEY"),
    ai33: pick("AI33_API_KEY"),
    elevenLabs: pick("ELEVENLABS_API_KEY"),
    genaipro: pick("GENAIPRO_API_KEY"),
    xai: pick("XAI_API_KEY"),
    fishAudio: pick("FISH_AUDIO_API_KEY"),
    serper: pick("SERPER_API_KEY"),
    assemblyAi: pick("ASSEMBLYAI_API_KEY"),
  };
}

export function loadSettings(): Settings {
  const p = settingsPath();
  const raw = readJson<Record<string, any>>(p, {});
  const s = SettingsSchema.parse(raw);
  if (process.env.AVATARCUT_RENDER_ENGINE?.trim()) s.render.engine = SettingsSchema.shape.render.parse({ engine: process.env.AVATARCUT_RENDER_ENGINE.trim() }).engine;
  if (process.env.REMOTION_AWS_PROFILE?.trim()) s.render.lambda.profile = process.env.REMOTION_AWS_PROFILE.trim();
  // Saved Muse settings win; a leftover MUSE_* variable only fills in what settings leave unset.
  const muse = raw.muse ?? {};
  if (!muse.email && process.env.MUSE_EMAIL?.trim()) s.muse.email = process.env.MUSE_EMAIL.trim();
  if (!muse.proxy && process.env.MUSE_PROXY?.trim()) s.muse.proxy = process.env.MUSE_PROXY.trim();
  if (!muse.executablePath && process.env.MUSE_PROTOCOL_PATH?.trim()) s.muse.executablePath = process.env.MUSE_PROTOCOL_PATH.trim();
  for (const [k, v] of Object.entries(envKeys())) if (v) (s.keys as Record<string, string>)[k] = v;
  if (process.env.S3_BUCKET) {
    s.hosting.s3.bucket ??= process.env.S3_BUCKET;
    s.hosting.s3.endpoint ??= process.env.S3_ENDPOINT;
    s.hosting.s3.accessKeyId ??= process.env.S3_ACCESS_KEY_ID;
    s.hosting.s3.secretAccessKey ??= process.env.S3_SECRET_ACCESS_KEY;
  }
  // voiceOrder: drop duplicates, append missing services in default order
  const seen = new Set<string>();
  s.voiceOrder = [...s.voiceOrder, ...DEFAULT_VOICE_ORDER].filter((v) => !seen.has(v) && seen.add(v)) as Settings["voiceOrder"];
  return s;
}

export function saveSettings(patch: unknown): Settings {
  const p = settingsPath();
  const s = SettingsSchema.parse(patch);
  writeJson(p, s);
  return s;
}

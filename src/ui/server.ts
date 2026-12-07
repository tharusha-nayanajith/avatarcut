import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { Hono, type Context } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { STEPS, type Aspect, type Beat, type Character, type Project, type StepName, type VoiceService } from "../core/types.js";
import { ProjectStore, listCharacters, loadCharacter, newId, readJson, saveCharacter } from "../core/store.js";
import { loadSettings, saveSettings, settingsPath, SettingsSchema } from "../core/settings.js";
import { APP_ROOT, LAYOUT, characterDir, workspaceRoot } from "../core/paths.js";
import { checkBudget, projectBudgetUsd } from "../core/budget.js";
import { runs } from "./runs.js";
import { ProjectBusyError } from "../core/lock.js";
import { applyDefaultProduct, productUrlProblem } from "../core/product.js";
import { getLlm } from "../llm/chain.js";
import { CLIP_EXT, avatarModeOf, importPackClip, manualWaiting, packStatus } from "../avatar/manual.js";

export const UI_DIST = join(APP_ROOT, "out", "ui");

const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
const VIDEO_EXT = [".mp4", ".mov", ".webm"];
const AUDIO_EXT = [".mp3", ".wav", ".m4a", ".ogg", ".flac"];
const MEDIA_EXT = [...IMAGE_EXT, ...VIDEO_EXT, ...AUDIO_EXT];
const MASK = "__masked__";

const isVideo = (p: string) => VIDEO_EXT.includes(extname(p).toLowerCase());
const isImage = (p: string) => IMAGE_EXT.includes(extname(p).toLowerCase());

/** URL for a file inside a project or character dir; null when the file is missing. */
function mediaUrl(kind: "projects" | "characters", id: string, rel: string | null | undefined, dir: string): string | null {
  if (!rel) return null;
  const abs = join(dir, rel);
  if (!existsSync(abs)) return null;
  const relFromDir = abs.slice(dir.length + 1).split("\\").join("/");
  const v = Math.round(statSync(abs).mtimeMs);
  return `/media/${kind}/${id}/${relFromDir.split("/").map(encodeURIComponent).join("/")}?v=${v}`;
}

function projectMedia(store: ProjectStore, rel: string | null | undefined): string | null {
  return mediaUrl("projects", store.id, rel ? store.rel(store.path(rel)) : null, store.dir);
}

function characterPortrait(c: Character): string | null {
  return c.portraitPath ? mediaUrl("characters", c.id, c.portraitPath.slice(characterDir(c.id).length + 1), characterDir(c.id)) : null;
}

/** Finished videos in render/, newest first. The render result's main file comes first when present. */
function renders(store: ProjectStore): { name: string; url: string }[] {
  const dir = store.path(LAYOUT.renderDir);
  if (!existsSync(dir)) return [];
  const result = readJson<{ outFile?: string } | null>(join(dir, "result.json"), null);
  const files = readdirSync(dir)
    .filter((f) => isVideo(f))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .map((x) => x.f);
  const main = result?.outFile ? result.outFile.split(/[\\/]/).pop() : null;
  const ordered = main && files.includes(main) ? [main, ...files.filter((f) => f !== main)] : files;
  return ordered.map((f) => ({ name: f, url: projectMedia(store, `${LAYOUT.renderDir}/${f}`)! }));
}

type Stage = "running" | "failed" | "review" | "waiting" | "done" | "draft";

function stageOf(store: ProjectStore, p: Project): { stage: Stage; note: string | null } {
  if (runs.isRunning(p.id)) return { stage: "running", note: null };
  const steps = store.steps();
  const bad = STEPS.find((s) => steps[s].status === "failed" || steps[s].status === "cancelled");
  if (bad) return { stage: "failed", note: `${bad}: ${steps[bad].error ?? steps[bad].status}` };
  if (p.approved && steps.avatar.status === "done" && steps.render.status !== "done") {
    const waiting = manualWaiting(store, loadSettings());
    if (waiting.length) return { stage: "waiting", note: `waiting for the HeyGen video${waiting.length === 1 ? "" : "s"} of ${waiting.join(", ")}` };
  }
  if (steps.render.status === "done") return { stage: "done", note: null };
  const autoDone = (["tts", "timing", "research", "beats", "sourcing"] as StepName[]).every((s) => steps[s].status === "done" || steps[s].status === "skipped");
  if (autoDone && !p.approved) return { stage: "review", note: "waiting for your approval" };
  return { stage: "draft", note: null };
}

function beatView(store: ProjectStore, b: Beat) {
  const asset = b.assetPath ? projectMedia(store, b.assetPath) : null;
  const still = b.sourceRef.stillPath ? projectMedia(store, String(b.sourceRef.stillPath)) : null;
  const shot = b.shotPath ? projectMedia(store, b.shotPath) : null;
  const video = asset && isVideo(b.assetPath!) ? asset : null;
  const image = asset && isImage(b.assetPath!) ? asset : still ?? shot;
  return {
    id: b.id,
    idx: b.idx,
    startMs: b.startMs,
    endMs: b.endMs,
    text: b.text,
    intent: b.intent,
    kind: b.kind,
    status: b.status,
    error: b.error,
    image,
    video,
    review: b.sourceRef.review ?? null,
    chapter: b.sourceRef.chapter ?? null,
    source: b.sourceRef.pageUrl ?? b.sourceRef.url ?? (b.sourceRef.assigned ? b.sourceRef.assigned.title : null) ?? null,
    model: b.sourceRef.model ?? b.sourceRef.motionModel ?? null,
  };
}

function projectSummary(p: Project, chars: Map<string, Character>) {
  const store = new ProjectStore(p.id);
  const beats = store.beats();
  const thumbs = beats
    .filter((b) => b.kind !== "avatar" && b.assetPath)
    .map((b) => beatView(store, b).image)
    .filter((u): u is string => !!u)
    .slice(0, 3);
  const c = chars.get(p.characterId);
  const portrait = c ? characterPortrait(c) : null;
  const { stage, note } = stageOf(store, p);
  return {
    id: p.id,
    title: p.title,
    aspect: p.aspect,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    scenes: beats.length,
    character: c ? { id: c.id, name: c.name, portrait } : null,
    thumbs: thumbs.length ? thumbs : portrait ? [portrait] : [],
    stage,
    note,
    video: renders(store)[0]?.url ?? null,
  };
}

function projectDetail(id: string) {
  const store = new ProjectStore(id);
  const p = store.project();
  const settings = loadSettings();
  const steps = store.steps();
  let character: { id: string; name: string; portrait: string | null } | null = null;
  try {
    const c = loadCharacter(p.characterId);
    character = { id: c.id, name: c.name, portrait: characterPortrait(c) };
  } catch {}
  const budget = projectBudgetUsd(p, store.timing(), settings);
  const guard = checkBudget(store, settings);
  const timing = store.timing();
  const { stage, note } = stageOf(store, p);
  return {
    project: { ...p, voiceUrl: projectMedia(store, p.voicePath ?? (store.exists(LAYOUT.voice) ? LAYOUT.voice : null)) },
    character,
    steps: STEPS.map((s) => ({ name: s, ...steps[s] })),
    beats: store.beats().map((b) => beatView(store, b)),
    story: readJson<{ story?: string | null }>(store.path(`${LAYOUT.beatsDir}/story.json`), {}).story ?? null,
    renders: renders(store),
    durationMs: timing?.durationMs ?? null,
    money: { spentTotalUsd: store.spentUsd(), spentRunUsd: guard.spentUsd, budgetUsd: budget, ceilingUsd: guard.ceilingUsd },
    avatarMode: avatarModeOf(p, settings),
    avatarPacks: avatarPacksView(store, settings),
    running: runs.isRunning(id),
    stage,
    note,
    log: runs.log(id),
  };
}

function avatarPacksView(store: ProjectStore, settings: ReturnType<typeof loadSettings>) {
  const st = packStatus(store, settings);
  if (!st) return null;
  return {
    waiting: st.waiting,
    packs: st.packs.map((p) => ({
      id: p.id,
      aspect: p.aspect,
      durationMs: p.durationMs,
      scenes: p.scenes,
      preview: p.preview,
      audioUrl: projectMedia(store, p.audio),
      clipUrl: projectMedia(store, p.clip),
      clipMs: p.clipMs,
    })),
  };
}

/** A HeyGen video made from one avatar pack: cut it into the scenes' presenter clips, then render once all are in. */
async function uploadPackClip(c: Context) {
  const id = c.req.param("id")!;
  const packId = c.req.param("pack")!;
  if (!/^pack-\d+$/.test(packId)) throw new HttpError(400, "unknown pack");
  if (runs.isRunning(id)) throw new HttpError(409, "wait for the current run to finish");
  const store = new ProjectStore(id);
  const settings = loadSettings();
  const f = await c.req.parseBody();
  const tmp = await saveUpload(f.clip, CLIP_EXT, (ext) => store.path(`${LAYOUT.avatarPacksDir}/upload-${newId()}${ext}`));
  if (!tmp) throw new HttpError(400, "choose the video HeyGen made");
  try {
    const llm = getLlm(settings, { store, step: "avatar" });
    const r = await importPackClip(store, packId, tmp, { llm, ext: extname(tmp) }).catch((e) => {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    });
    const render = !r.waiting.length && str(f.render) !== "false" && store.project().approved;
    if (render) runs.start(id, { from: "render" });
    return { ok: true, assembled: r.assembled, waiting: r.waiting, rendering: render };
  } finally {
    rmSync(tmp, { force: true });
  }
}

function costs(id: string) {
  const rows = new ProjectStore(id).ledger();
  const by = new Map<string, { step: string; model: string; usd: number; calls: number }>();
  for (const r of rows) {
    const k = `${r.step} ${r.model}`;
    const v = by.get(k) ?? { step: String(r.step), model: r.model, usd: 0, calls: 0 };
    v.usd += r.usd;
    v.calls++;
    by.set(k, v);
  }
  return { rows: [...by.values()].sort((a, b) => b.usd - a.usd), totalUsd: rows.reduce((s, r) => s + r.usd, 0) };
}

// ---------- settings ----------

const ENV_KEYS: Record<string, string> = {
  openRouter: "OPENROUTER_API_KEY",
  ai33: "AI33_API_KEY",
  elevenLabs: "ELEVENLABS_API_KEY",
  genaipro: "GENAIPRO_API_KEY",
  xai: "XAI_API_KEY",
  fishAudio: "FISH_AUDIO_API_KEY",
  serper: "SERPER_API_KEY",
  assemblyAi: "ASSEMBLYAI_API_KEY",
};

function rawSettingsFile(): Record<string, any> {
  return existsSync(settingsPath()) ? JSON.parse(readFileSync(settingsPath(), "utf8")) : {};
}

/** Settings as stored in the file (no env overrides), with every secret masked. */
function settingsView() {
  const file = SettingsSchema.parse(rawSettingsFile());
  const effective = loadSettings();
  const keys = Object.fromEntries(
    Object.keys(ENV_KEYS).map((k) => {
      const v = (effective.keys as Record<string, string | undefined>)[k];
      return [k, { set: !!v, hint: v ? `${v.slice(0, 4)}...` : null, fromEnv: !!process.env[ENV_KEYS[k]]?.trim() }];
    }),
  );
  const { keys: _k, ...rest } = file;
  if (rest.hosting.s3.secretAccessKey) rest.hosting.s3.secretAccessKey = MASK;
  if (rest.hosting.s3.accessKeyId) rest.hosting.s3.accessKeyId = MASK;
  return { path: settingsPath(), keys, settings: rest };
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Merge `patch` into `base`; masked placeholders keep the stored value. */
function merge(base: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === MASK) continue;
    out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

function updateSettings(body: { settings?: Record<string, any>; keys?: Record<string, string | null> }) {
  let raw = rawSettingsFile();
  if (isObj(body.settings)) {
    const { keys: _ignored, ...s } = body.settings;
    raw = merge(raw, s);
  }
  if (isObj(body.keys)) {
    raw.keys = { ...(raw.keys ?? {}) };
    for (const [k, v] of Object.entries(body.keys)) {
      if (!(k in ENV_KEYS)) continue;
      if (v === null || v === "") delete raw.keys[k];
      else if (typeof v === "string") raw.keys[k] = v.trim();
    }
  }
  saveSettings(raw);
  return settingsView();
}

// ---------- uploads ----------

async function saveUpload(file: unknown, allowed: string[], dest: (ext: string) => string): Promise<string | null> {
  if (!(file instanceof File) || !file.size) return null;
  const ext = extname(file.name).toLowerCase();
  if (!allowed.includes(ext)) throw new HttpError(400, `${file.name}: expected ${allowed.join(", ")}`);
  const path = dest(ext);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, Buffer.from(await file.arrayBuffer()));
  return path;
}

class HttpError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | null => {
  const s = str(v);
  if (s == null) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `not a number: ${s}`);
  return n;
};
const avatarModeField = (v: unknown): Project["avatarMode"] => {
  const s = str(v);
  if (s == null) return null;
  if (s !== "api" && s !== "manual") throw new HttpError(400, "avatarMode must be api or manual");
  return s;
};
const productUrl = (v: string | undefined): string | null => {
  const problem = productUrlProblem(v);
  if (problem) throw new HttpError(400, problem);
  return v ?? null;
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

async function createProject(c: Context) {
  const f = await c.req.parseBody({ all: true });
  const settings = loadSettings();
  const script = str(f.script);
  if (!script) throw new HttpError(400, "the script is empty");
  const characterId = str(f.characterId);
  if (!characterId || !listCharacters().some((x) => x.id === characterId)) throw new HttpError(400, "pick a character");
  const aspect = (str(f.aspect) ?? settings.defaults.aspect) as Aspect;
  if (aspect !== "16:9" && aspect !== "9:16") throw new HttpError(400, "aspect must be 16:9 or 9:16");
  const title = str(f.title);
  const productTitle = str(f.productTitle);
  const store = ProjectStore.create({
    title: title ?? script.split(/\s+/).slice(0, 6).join(" "),
    titleImplicit: !title,
    script,
    characterId,
    aspect,
    footageSearch: str(f.footageSearch) !== "false" && settings.defaults.footageSearch,
    textOnScreen: false,
    budgetUsd: num(f.budgetUsd),
    budgetPerMinuteUsd: num(f.budgetPerMinuteUsd),
    maxAvatarSeconds: num(f.maxAvatarSeconds) != null ? Math.round(num(f.maxAvatarSeconds)!) : null,
    avatarMode: avatarModeField(f.avatarMode),
    product: productTitle ? { title: productTitle, url: productUrl(str(f.productUrl)), imagePath: null } : null,
    approved: false,
  });
  const voice = await saveUpload(f.voice, AUDIO_EXT, (ext) => store.path(`${LAYOUT.audioDir}/upload${ext}`));
  if (voice) store.updateProject({ voicePath: store.rel(voice) });
  const productImage = await saveUpload(f.productImage, IMAGE_EXT, (ext) => store.path(`product${ext}`));
  // stored relative: the Lambda upload refuses absolute paths
  if (productImage && productTitle) store.updateProject({ product: { ...store.project().product!, imagePath: store.rel(productImage) } });
  if (!productTitle) applyDefaultProduct(store, settings);
  if (str(f.start) === "true") runs.start(store.id, {});
  return { id: store.id };
}

async function createCharacter(c: Context) {
  const f = await c.req.parseBody({ all: true });
  const name = str(f.name);
  if (!name) throw new HttpError(400, "the character needs a name");
  if (!(f.portrait instanceof File) || !f.portrait.size) throw new HttpError(400, "the character needs a portrait");
  const id = newId("c");
  const dir = characterDir(id);
  const portrait = await saveUpload(f.portrait, IMAGE_EXT, (ext) => join(dir, `portrait${ext}`));
  const roomNames = list(f.roomName);
  const roomFiles = list(f.roomImage);
  const rooms: Character["rooms"] = [];
  for (let i = 0; i < roomFiles.length; i++) {
    const saved = await saveUpload(roomFiles[i], IMAGE_EXT, (ext) => join(dir, `room-${i}${ext}`));
    if (saved) rooms.push({ id: `r${i}`, name: str(roomNames[i]) ?? `Room ${i + 1}`, imagePath: saved.slice(dir.length + 1) });
  }
  const voiceId = str(f.voiceId);
  const services: VoiceService[] = ["fishaudio", "ai33", "genaipro", "elevenlabs", "xai", "windows"];
  const service = (str(f.voiceService) ?? "fishaudio") as VoiceService;
  if (!services.includes(service)) throw new HttpError(400, `unknown voice service ${service}`);
  const character: Character = {
    id,
    name,
    description: str(f.niche) ?? "",
    persona: {},
    styleText: str(f.style),
    voice: voiceId ? { service, id: voiceId, provider: str(f.voiceProvider) ?? null, model: str(f.voiceModel) ?? null, speed: num(f.voiceSpeed) ?? 1 } : null,
    portraitPath: portrait!.slice(dir.length + 1),
    rooms,
    people: [],
  };
  saveCharacter(character);
  return { id };
}

function characterView(c: Character) {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    styleText: c.styleText ?? null,
    voice: c.voice,
    portrait: characterPortrait(c),
    rooms: c.rooms.map((r) => ({ id: r.id, name: r.name, image: mediaUrl("characters", c.id, r.imagePath.slice(characterDir(c.id).length + 1), characterDir(c.id)) })),
    projects: ProjectStore.list().filter((p) => p.characterId === c.id).length,
  };
}

// ---------- app ----------

const parseStep = (v: unknown): StepName | undefined => {
  if (v == null || v === "") return undefined;
  if (!(STEPS as readonly unknown[]).includes(v)) throw new HttpError(400, `unknown step ${String(v)}`);
  return v as StepName;
};

export function createApp(opts: { port: number }) {
  const app = new Hono();
  const allowedHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);

  // Only answer requests addressed to this machine (blocks DNS rebinding), and require a custom header on
  // writes so another website open in the browser cannot post to the local server.
  app.use("*", async (c, next) => {
    if (!allowedHosts.has(c.req.header("host") ?? "")) return c.text("forbidden host", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("x-avatarcut") !== "1") return c.text("missing x-avatarcut header", 403);
    await next();
  });

  app.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status);
    if (e instanceof ProjectBusyError) return c.json({ error: e.message }, 409);
    const msg = e instanceof Error ? e.message : String(e);
    return c.json({ error: msg }, /not found/.test(msg) ? 404 : 500);
  });

  const api = new Hono();
  api.get("/overview", (c) => {
    const chars = new Map(listCharacters().map((x) => [x.id, x]));
    return c.json({ projects: ProjectStore.list().reverse().map((p) => projectSummary(p, chars)), characters: [...chars.values()].map(characterView), running: runs.running() });
  });
  api.post("/projects", bodyLimit({ maxSize: 300 * 1024 * 1024 }), async (c) => c.json(await createProject(c)));
  api.get("/projects/:id", (c) => c.json(projectDetail(c.req.param("id"))));
  api.get("/projects/:id/costs", (c) => c.json(costs(c.req.param("id"))));
  api.post("/projects/:id/run", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ from?: string; to?: string; approve?: boolean }>().catch(() => ({}) as { from?: string; to?: string; approve?: boolean });
    if (runs.isRunning(id)) throw new HttpError(409, "this project is already running");
    runs.start(id, { from: parseStep(body.from), to: parseStep(body.to), approve: !!body.approve });
    return c.json({ ok: true });
  });
  api.post("/projects/:id/stop", (c) => c.json({ ok: runs.stop(c.req.param("id")) }));
  api.post("/projects/:id/approve", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ run?: boolean }>().catch(() => ({}) as { run?: boolean });
    if (runs.isRunning(id)) throw new HttpError(409, "wait for the current run to finish");
    const store = new ProjectStore(id);
    store.updateProject({ approved: true });
    store.updateStep("review", { status: "done", message: "approved" });
    if (body.run !== false) runs.start(id, { from: "avatar" });
    return c.json({ ok: true });
  });
  api.post("/projects/:id/avatar-packs/:pack/clip", bodyLimit({ maxSize: 1024 * 1024 * 1024 }), async (c) => c.json(await uploadPackClip(c)));
  api.patch("/projects/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ title?: string; reviewFeedback?: string | null; avatarMode?: string | null }>();
    const store = new ProjectStore(id);
    const patch: Partial<Project> = {};
    if (body.avatarMode !== undefined) patch.avatarMode = avatarModeField(body.avatarMode ?? undefined);
    if (str(body.title)) Object.assign(patch, { title: str(body.title), titleImplicit: false });
    if (body.reviewFeedback !== undefined) patch.reviewFeedback = str(body.reviewFeedback) ?? null;
    store.updateProject(patch);
    return c.json({ ok: true });
  });
  api.get("/projects/:id/events", (c) => {
    const id = c.req.param("id");
    new ProjectStore(id).project();
    return streamSSE(c, async (stream) => {
      const unsub = runs.subscribe(id, (e) => {
        void stream.writeSSE({ event: e.type, data: JSON.stringify(e.type === "log" ? e.log : { running: e.running }) });
      });
      const beat = setInterval(() => void stream.writeSSE({ event: "ping", data: "{}" }), 20_000);
      await stream.writeSSE({ event: "state", data: JSON.stringify({ running: runs.isRunning(id) }) });
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(beat);
      unsub();
    });
  });
  api.get("/characters", (c) => c.json(listCharacters().map(characterView)));
  api.post("/characters", bodyLimit({ maxSize: 100 * 1024 * 1024 }), async (c) => c.json(await createCharacter(c)));
  api.get("/settings", (c) => c.json(settingsView()));
  api.put("/settings", async (c) => {
    try {
      return c.json(updateSettings(await c.req.json()));
    } catch (e) {
      if (e instanceof SyntaxError || (e instanceof Error && e.name === "ZodError")) throw new HttpError(400, e.message);
      throw e;
    }
  });
  app.route("/api", api);

  // Media: only files with a media extension inside a project or character folder. settings.json and the
  // other JSON files never leave the server.
  app.use(
    "/media/*",
    async (c, next) => {
      const m = /^\/media\/(projects|characters)\/[a-z0-9]+\/(.+)$/.exec(c.req.path);
      if (!m || !MEDIA_EXT.includes(extname(m[2]).toLowerCase())) return c.text("not found", 404);
      c.header("Cache-Control", "no-cache");
      await next();
    },
    serveStatic({ root: workspaceRoot(), rewriteRequestPath: (p) => p.replace(/^\/media/, "") }),
  );
  app.get("/media/*", (c) => c.text("not found", 404));

  // The built web app, with index.html for every other path so client routes work on reload.
  app.use("/*", serveStatic({ root: UI_DIST }));
  app.get("*", (c) => {
    const index = join(UI_DIST, "index.html");
    if (!existsSync(index)) return c.text("The web app is not built. Run `npm run ui:build`.", 500);
    return c.html(readFileSync(index, "utf8"));
  });
  return app;
}

export function startServer(port: number): Promise<{ server: ServerType; url: string }> {
  const app = createApp({ port });
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => resolve({ server, url: `http://127.0.0.1:${port}` }));
    server.once("error", reject);
  });
}

import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Beat } from "../src/core/types.js";
import { GESTURE_TAKE_MS, LEAD_IN_MAX_MS, MAX_TAKE_MS, MIN_CLIP_MS, clipAspectFor, planTakes, splitProRata } from "../src/avatar/takes.js";
import { clampFace } from "../src/avatar/shot.js";
import {
  AvatarRefused,
  withAvatarChain,
  type AvatarEngine,
  type AvatarInput,
  type CanTake,
} from "../src/avatar/engines.js";
import {
  HeygenEngine,
  deepFind,
  findTool,
  fitArgsToSchema,
  matchPlan,
  normaliseTimestamp,
  parseAccount,
  unwrapToolResult,
  usdPerCredit,
  type ToolCaller,
} from "../src/avatar/heygen.js";
import { AuthStore, FileOAuthProvider, startLoopback } from "../src/avatar/oauth.js";
import { SettingsSchema } from "../src/core/settings.js";

let n = 0;
function beat(startMs: number, endMs: number, o: Partial<Beat> & { ref?: Beat["sourceRef"] } = {}): Beat {
  const { ref, ...rest } = o;
  const idx = n++;
  return {
    id: `b${idx}`,
    idx,
    startMs,
    endMs,
    text: "",
    intent: "",
    kind: "avatar",
    needsFace: 1,
    avatarLocked: false,
    styleId: null,
    settingId: null,
    shotPath: null,
    overlayPath: null,
    sourceType: null,
    sourceRef: ref ?? {},
    assetPath: null,
    status: "pending",
    error: null,
    createdAt: "",
    updatedAt: "",
    ...rest,
  };
}
const fresh = () => void (n = 0);

describe("planTakes", () => {
  it("merges adjacent avatar beats with the same room, style and aspect", () => {
    fresh();
    const t = planTakes([beat(0, 5000), beat(5000, 12000)], { projectAspect: "16:9" });
    expect(t).toHaveLength(1);
    expect(t[0].beatIds).toEqual(["b0", "b1"]);
  });
  it("splits on a different room, style or aspect", () => {
    fresh();
    expect(planTakes([beat(0, 5000, { settingId: "a" }), beat(5000, 9000, { settingId: "b" })], { projectAspect: "16:9" })).toHaveLength(2);
    fresh();
    expect(planTakes([beat(0, 5000, { styleId: "a" }), beat(5000, 9000, { styleId: "b" })], { projectAspect: "16:9" })).toHaveLength(2);
  });
  it("caps a take at 30 s counted from the first beat start", () => {
    fresh();
    const t = planTakes([beat(0, 20000), beat(20000, MAX_TAKE_MS), beat(MAX_TAKE_MS, MAX_TAKE_MS + 1000)], { projectAspect: "16:9" });
    expect(t.map((x) => x.beatIds.length)).toEqual([2, 1]);
  });
  it("caps a take at 15 s when any beat has a gesture", () => {
    fresh();
    const t = planTakes([beat(0, 8000), beat(8000, 16000, { ref: { gesture: "points up" } })], { projectAspect: "16:9" });
    expect(t).toHaveLength(2);
    fresh();
    const ok = planTakes([beat(0, 8000), beat(8000, GESTURE_TAKE_MS, { ref: { gesture: "points up" } })], { projectAspect: "16:9" });
    expect(ok).toHaveLength(1);
    expect(ok[0].gesture).toBe("points up");
  });
  it("does not merge across a picture beat in between", () => {
    fresh();
    const t = planTakes([beat(0, 4000), beat(4000, 8000, { kind: "ai_image" }), beat(8000, 12000)], { projectAspect: "16:9" });
    expect(t).toHaveLength(2);
  });
  it("starts the audio up to 1500 ms early, never before the previous scene ends", () => {
    fresh();
    const t = planTakes([beat(0, 5000, { kind: "ai_image" }), beat(10000, 14000)], { projectAspect: "16:9" });
    expect(t[0].fromMs).toBe(10000 - LEAD_IN_MAX_MS);
    fresh();
    const t2 = planTakes([beat(0, 9800, { kind: "ai_image" }), beat(10000, 14000)], { projectAspect: "16:9" });
    expect(t2[0].fromMs).toBe(9800);
    fresh();
    expect(planTakes([beat(0, 3000)], { projectAspect: "16:9" })[0].fromMs).toBe(0);
  });
  it("keeps clips at least 1 s and no longer than the voice track", () => {
    fresh();
    const [a] = planTakes([beat(5000, 5200)], { projectAspect: "16:9" });
    expect(a.toMs - a.fromMs).toBeGreaterThanOrEqual(MIN_CLIP_MS);
    fresh();
    const [b] = planTakes([beat(0, 9000)], { projectAspect: "16:9", voiceMs: 8500 });
    expect(b.toMs).toBe(8500);
  });
  it("skips poster plugs and beats that already have a clip", () => {
    fresh();
    const poster = beat(0, 4000, { ref: { plug: true, plugStyle: "poster" } });
    const done = beat(4000, 8000, { assetPath: "avatar/x.mp4", sourceType: "avatar" });
    const todo = beat(8000, 12000);
    const t = planTakes([poster, done, todo], { projectAspect: "16:9", hasClip: (b) => !!b.assetPath });
    expect(t).toHaveLength(1);
    expect(t[0].beatIds).toEqual([todo.id]);
    expect(t[0].fromMs).toBe(8000); // the previous beat ends exactly where this one starts
  });
  it("uses a wide clip for a stacked split in a 9:16 project, but not for a presenter beat", () => {
    fresh();
    const split = beat(0, 4000, { overlayPath: "o.png" });
    const presenter = beat(4000, 8000, { overlayPath: "o.png", ref: { presenter: true } });
    expect(clipAspectFor(split, "9:16")).toBe("16:9");
    expect(clipAspectFor(presenter, "9:16")).toBe("9:16");
    expect(clipAspectFor(split, "16:9")).toBe("16:9");
    const t = planTakes([split, presenter, beat(8000, 9000)], { projectAspect: "9:16" });
    expect(t.map((x) => x.aspect)).toEqual(["16:9", "9:16"]);
  });
  it("splits a cost pro rata and the shares add up", () => {
    const m = splitProRata(1, [
      { id: "a", startMs: 0, endMs: 1000 },
      { id: "b", startMs: 1000, endMs: 4000 },
      { id: "c", startMs: 4000, endMs: 5000 },
    ]);
    expect(m.get("b")).toBeCloseTo(0.6, 5);
    expect([...m.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  });
});

describe("clampFace", () => {
  it("keeps a box that fits", () => {
    expect(clampFace({ found: true, x: 0.3, y: 0.1, w: 0.2, h: 0.3 })).toEqual({ x: 0.3, y: 0.1, w: 0.2, h: 0.3 });
  });
  it("pulls a box back inside the image", () => {
    expect(clampFace({ found: true, x: 0.9, y: 0.95, w: 0.2, h: 0.3 })).toEqual({ x: 0.8, y: 0.7, w: 0.2, h: 0.3 });
    expect(clampFace({ found: true, x: -0.2, y: -1, w: 0.2, h: 0.3 })).toEqual({ x: 0, y: 0, w: 0.2, h: 0.3 });
  });
  it("returns null when not found, empty or not a number", () => {
    expect(clampFace({ found: false, x: 0.1, y: 0.1, w: 0.2, h: 0.2 })).toBeNull();
    expect(clampFace({ found: true, x: 0.1, y: 0.1, w: 0, h: 0.2 })).toBeNull();
    expect(clampFace({ found: true, x: 0.1, y: 0.1, w: 0.2, h: -1 })).toBeNull();
    expect(clampFace({ found: true, x: NaN, y: 0.1, w: 0.2, h: 0.2 })).toBeNull();
  });
  it("shrinks a box wider than the image", () => {
    expect(clampFace({ found: true, x: 0, y: 0, w: 2, h: 0.5 })).toEqual({ x: 0, y: 0, w: 1, h: 0.5 });
  });
});

const input: AvatarInput = { model: "heygen/avatar-iv", prompt: "", imagePath: "i.png", audioPath: "a.mp3", seconds: 5, aspectRatio: "16:9", resolution: "720p" };
const okResult = (engine: string) => ({ bytes: Buffer.from("x"), jobId: engine, usd: 0.1, estimated: false, model: "m", engine });
function fake(name: string, can: CanTake, run: () => Promise<any>): AvatarEngine & { runs: number } {
  const e = {
    name,
    runs: 0,
    canTake: async () => can,
    quote: async () => ({ usd: name === "a" ? 1 : 2, estimated: true }),
    run: async () => {
      e.runs++;
      return run();
    },
  };
  return e;
}

describe("withAvatarChain", () => {
  it("moves on after a refusal", async () => {
    const a = fake("a", { ok: true }, async () => { throw new AvatarRefused("no"); });
    const b = fake("b", { ok: true }, async () => okResult("b"));
    const r = await withAvatarChain([a, b]).run(input);
    expect(r.jobId).toBe("b");
    expect(a.runs).toBe(1);
  });
  it("moves on when canTake says no, and throws the last reason when nobody can", async () => {
    const a = fake("a", { ok: false, reason: "plan not connected" }, async () => okResult("a"));
    const b = fake("b", { ok: true }, async () => okResult("b"));
    expect((await withAvatarChain([a, b]).run(input)).jobId).toBe("b");
    expect(a.runs).toBe(0);
    const c = fake("c", { ok: false, reason: "no hosting" }, async () => okResult("c"));
    await expect(withAvatarChain([a, c]).run(input)).rejects.toThrow("no hosting");
  });
  it("does not retry a timeout on the next engine", async () => {
    const a = fake("a", { ok: true }, async () => { throw new Error("video job timed out"); });
    const b = fake("b", { ok: true }, async () => okResult("b"));
    await expect(withAvatarChain([a, b]).run(input)).rejects.toThrow("timed out");
    expect(b.runs).toBe(0);
  });
  it("does not move on after a refusal when the job was aborted", async () => {
    const ctl = new AbortController();
    const a = fake("a", { ok: true }, async () => { ctl.abort(); throw new AvatarRefused("gone"); });
    const b = fake("b", { ok: true }, async () => okResult("b"));
    await expect(withAvatarChain([a, b]).run({ ...input, signal: ctl.signal })).rejects.toThrow("gone");
    expect(b.runs).toBe(0);
  });
  it("throws the last engine's refusal", async () => {
    const a = fake("a", { ok: true }, async () => { throw new AvatarRefused("first"); });
    const b = fake("b", { ok: true }, async () => { throw new AvatarRefused("second"); });
    await expect(withAvatarChain([a, b]).run(input)).rejects.toThrow("second");
  });
  it("quotes with the first engine that can take the job, else the last", async () => {
    const a = fake("a", { ok: true }, async () => okResult("a"));
    const b = fake("b", { ok: true }, async () => okResult("b"));
    expect((await withAvatarChain([a, b]).quote(input)).usd).toBe(1);
    const a2 = fake("a", { ok: false, reason: "x" }, async () => okResult("a"));
    expect((await withAvatarChain([a2, b]).quote(input)).usd).toBe(2);
  });
});

describe("MCP results", () => {
  it("prefers structuredContent and unwraps a lone data key", () => {
    expect(unwrapToolResult({ structuredContent: { data: { id: "1" } }, content: [{ type: "text", text: "{}" }] })).toEqual({ id: "1" });
    expect(unwrapToolResult({ structuredContent: { id: "1", data: 2 } })).toEqual({ id: "1", data: 2 });
  });
  it("parses JSON text and tolerates plain text", () => {
    expect(unwrapToolResult({ content: [{ type: "text", text: '{"data":{"video_id":"v"}}' }] })).toEqual({ video_id: "v" });
    expect(unwrapToolResult({ content: [{ type: "text", text: "hello" }] })).toEqual({ text: "hello" });
  });
  it("throws a readable message for error results", () => {
    expect(() => unwrapToolResult({ isError: true, content: [{ type: "text", text: '{"message":"no credits"}' }] })).toThrow("no credits");
    expect(() => unwrapToolResult({ isError: true, content: [{ type: "text", text: "boom" }] })).toThrow("boom");
  });
  it("reads fields in snake or camel case from nested objects", () => {
    const o = { data: { video: { video_id: "v1", Status: "x" } }, upload: { uploadUrl: "u" } };
    expect(deepFind(o, ["videoId"])).toBe("v1");
    expect(deepFind(o, ["upload_url"])).toBe("u");
    expect(deepFind(o, ["missing"])).toBeUndefined();
  });
  it("looks tools up by exact name, else by suffix", () => {
    const tools = [{ name: "heygen_get_video" }, { name: "get_video" }, { name: "x_create_asset_upload" }];
    expect(findTool(tools, "get_video")?.name).toBe("get_video");
    expect(findTool(tools, "create_asset_upload")?.name).toBe("x_create_asset_upload");
    expect(findTool(tools, ["nope", "create_asset_upload"])?.name).toBe("x_create_asset_upload");
    expect(findTool(tools, "nothing")).toBeUndefined();
  });
  it("renames arguments to the spelling in the tool schema", () => {
    const schema = { properties: { asset_id: {}, content_type: {} } };
    expect(fitArgsToSchema({ assetId: "a", contentType: "t", other: 1 }, schema)).toEqual({ asset_id: "a", content_type: "t", other: 1 });
    expect(fitArgsToSchema({ assetId: "a" }, undefined)).toEqual({ assetId: "a" });
  });
  it("reads account credits from subscription pots, with the plan and reset time", () => {
    const a = parseAccount({
      email: "me@x.com",
      subscription: { plan: { name: "Creator" }, credits: [{ remaining: 100, resets_at: 1800000000 }, { remaining: 50.5 }] },
    });
    expect(a).toMatchObject({ email: "me@x.com", plan: "Creator", creditsLeft: 150.5 });
    expect(a.resetsAt).toBe(1800000000_000);
    expect(parseAccount({ user: { remaining_credits: 77 }, plan_name: "Pro" })).toMatchObject({ creditsLeft: 77, plan: "Pro" });
    expect(parseAccount({}).creditsLeft).toBeNull();
  });
  it("normalises seconds, milliseconds and ISO times", () => {
    expect(normaliseTimestamp(1800000000)).toBe(1800000000_000);
    expect(normaliseTimestamp(1800000000_000)).toBe(1800000000_000);
    expect(normaliseTimestamp("2030-01-01T00:00:00Z")).toBe(Date.parse("2030-01-01T00:00:00Z"));
    expect(normaliseTimestamp("nonsense")).toBeNull();
  });
  it("converts plan credits to dollars", () => {
    expect(matchPlan("HeyGen Creator Monthly")?.name).toBe("creator");
    expect(usdPerCredit("creator")).toBeCloseTo(29 / 600, 6);
    expect(usdPerCredit("free")).toBe(0);
    expect(usdPerCredit(null)).toBe(0);
  });
});

describe("HeygenEngine with a fake connection", () => {
  // parse twice: a missing section comes out as {} the first time, the second parse fills the inner defaults (see runAvatar)
  const settings = SettingsSchema.parse(SettingsSchema.parse({}));
  function connection() {
    const calls: { name: string; args: any }[] = [];
    let polls = 0;
    const caller: ToolCaller = {
      tools: async () => [{ name: "create_video_from_image" }],
      close: async () => undefined,
      call: async (wanted, args) => {
        const name = [wanted].flat()[0];
        calls.push({ name, args });
        if (name === "get_current_user") return { subscription: { plan: "creator", credits: [{ remaining: 500 }] } };
        if (name === "create_asset_upload") return { data: { asset_id: `asset${calls.length}`, upload_url: "https://up.test/x", upload_headers: { "Content-Type": "image/png" } } };
        if (name === "complete_asset_upload") return {};
        if (name === "create_video_from_image") return { data: { video_id: "vid1" } };
        if (name === "get_video") return ++polls < 2 ? { status: "Processing" } : { status: "Completed", video_url: "https://dl.test/v.mp4" };
        throw new Error(`unexpected ${name}`);
      },
    };
    return { caller, calls };
  }
  const dir = mkdtempSync(join(tmpdir(), "rs-heygen-"));
  const png = join(dir, "p.png");
  const mp3 = join(dir, "a.mp3");
  writeFileSync(png, Buffer.from("png-bytes"));
  writeFileSync(mp3, Buffer.from("mp3-bytes"));
  const fetchFn = vi.fn(async (url: any) => (String(url).startsWith("https://up.test") ? new Response("", { status: 200 }) : new Response(Buffer.from("video")))) as unknown as typeof fetch;

  it("uploads, creates, polls and downloads; omits the motion prompt without a gesture", async () => {
    const { caller, calls } = connection();
    const eng = new HeygenEngine({ settings, connect: async () => caller, pollMs: 1, fetchFn });
    const r = await eng.run({ ...input, imagePath: png, audioPath: mp3 });
    expect(r.jobId).toBe("vid1");
    expect(Buffer.from(r.bytes).toString()).toBe("video");
    const create = calls.find((c) => c.name === "create_video_from_image")!;
    expect(create.args.motionPrompt).toBeUndefined();
    expect(create.args.expressiveness).toBe("high");
    expect(create.args.image.type).toBe("asset_id");
    expect(calls.filter((c) => c.name === "create_asset_upload")).toHaveLength(2);
    expect(calls.filter((c) => c.name === "create_asset_upload")[0].args.sizeBytes).toBe(9);
  });
  it("sends the gesture as the motion prompt and quotes the dearer rate", async () => {
    const { caller, calls } = connection();
    const eng = new HeygenEngine({ settings, connect: async () => caller, pollMs: 1, fetchFn });
    const withGesture = { ...input, imagePath: png, audioPath: mp3, gesture: "waves hello", seconds: 60 };
    await eng.run(withGesture);
    expect(calls.find((c) => c.name === "create_video_from_image")!.args.motionPrompt).toBe("waves hello");
    expect((await eng.quote(withGesture)).credits).toBe(56);
    expect((await eng.quote({ ...withGesture, gesture: null })).credits).toBe(16);
  });
  it("refuses when credits are short and for non-HeyGen models", async () => {
    const { caller } = connection();
    const eng = new HeygenEngine({ settings, connect: async () => caller });
    expect((await eng.canTake({ ...input, seconds: 3000 })).ok).toBe(false);
    expect((await eng.canTake({ ...input, model: "bytedance/seedance-2.0" })).ok).toBe(false);
    expect((await eng.canTake(input)).ok).toBe(true);
  });
  it("turns a failed render into a refusal", async () => {
    const { caller } = connection();
    const failing: ToolCaller = {
      ...caller,
      call: async (w, a, o) => ([w].flat()[0] === "get_video" ? { status: "failed", error: "bad audio" } : caller.call(w, a, o)),
    };
    const eng = new HeygenEngine({ settings, connect: async () => failing, pollMs: 1, fetchFn });
    await expect(eng.run({ ...input, imagePath: png, audioPath: mp3 })).rejects.toThrow(/render failed: bad audio/);
    await expect(eng.run({ ...input, imagePath: png, audioPath: mp3 })).rejects.toBeInstanceOf(AvatarRefused);
  });
});

describe("OAuth provider storage", () => {
  const mk = () => new AuthStore(join(mkdtempSync(join(tmpdir(), "rs-auth-")), "heygen-auth.json"));
  it("round-trips tokens, client info and the verifier through the file", async () => {
    const store = mk();
    const p = new FileOAuthProvider({ store, redirectUrl: "http://127.0.0.1:48217/callback" });
    expect(p.tokens()).toBeUndefined();
    expect(store.hasLogin()).toBe(false);
    p.saveTokens({ access_token: "at", refresh_token: "rt", token_type: "Bearer" });
    p.saveClientInformation({ client_id: "cid", redirect_uris: ["http://127.0.0.1:48217/callback"] } as any);
    p.saveCodeVerifier("ver");
    const again = new FileOAuthProvider({ store, redirectUrl: "http://127.0.0.1:48217/callback" });
    expect(again.tokens()?.access_token).toBe("at");
    expect(again.clientInformation()?.client_id).toBe("cid");
    expect(again.codeVerifier()).toBe("ver");
    expect(store.hasLogin()).toBe(true);
  });
  it("keeps the refresh token when a refresh response omits it", () => {
    const p = new FileOAuthProvider({ store: mk() });
    p.saveTokens({ access_token: "a1", refresh_token: "r1", token_type: "Bearer" });
    p.saveTokens({ access_token: "a2", token_type: "Bearer" });
    expect(p.tokens()).toMatchObject({ access_token: "a2", refresh_token: "r1" });
  });
  it("forgets a client registered for another redirect URL", () => {
    const store = mk();
    new FileOAuthProvider({ store, redirectUrl: "http://127.0.0.1:48217/callback" }).saveClientInformation({ client_id: "cid", redirect_uris: ["http://127.0.0.1:48217/callback"] } as any);
    expect(new FileOAuthProvider({ store, redirectUrl: "http://127.0.0.1:50000/callback" }).clientInformation()).toBeUndefined();
  });
  it("describes itself as a public avatarcut client and never opens a browser by itself", async () => {
    const p = new FileOAuthProvider({ store: mk() });
    expect(p.clientMetadata).toMatchObject({ client_name: "avatarcut", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] });
    await expect(p.redirectToAuthorization(new URL("https://example.com"))).rejects.toThrow(/not connected/i);
  });
  it("clears parts on invalidate", () => {
    const p = new FileOAuthProvider({ store: mk() });
    p.saveTokens({ access_token: "a", token_type: "Bearer" });
    p.saveCodeVerifier("v");
    p.invalidateCredentials("tokens");
    expect(p.tokens()).toBeUndefined();
    expect(p.codeVerifier()).toBe("v");
  });
});

describe("loopback listener", () => {
  it("falls back to another port when the preferred one is busy, and returns the code", async () => {
    const a = await startLoopback(0);
    const b = await startLoopback(a.port);
    expect(b.port).not.toBe(a.port);
    b.expectState("s1");
    const wait = b.waitForCode(5000);
    const res = await fetch(`${b.redirectUrl}?code=abc&state=s1`);
    expect(res.status).toBe(200);
    expect(await wait).toBe("abc");
    a.close();
    b.close();
  });
  it("rejects a callback with the wrong state", async () => {
    const l = await startLoopback(0);
    l.expectState("right");
    const wait = l.waitForCode(5000);
    const assertion = expect(wait).rejects.toThrow(/state/);
    await fetch(`${l.redirectUrl}?code=abc&state=wrong`);
    await assertion;
    l.close();
  });
});

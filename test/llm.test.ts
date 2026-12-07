import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getLlm } from "../src/llm/chain.js";
import { RETRY, openRouterLink } from "../src/llm/openrouter.js";
import { extractJson, prepareSchema, strictSchema, toJsonSchema, validateAgainst } from "../src/llm/json.js";
import { classifyPlanError, clampEffort, ladderFor, parseResetMs, resetPlanState, runLadder } from "../src/llm/plans.js";
import { parseEvents, plainMessage } from "../src/llm/codex.js";
import { parseTranscription, wordsFromSegments } from "../src/core/stt.js";
import { SettingsSchema } from "../src/core/settings.js";
import { UserAbortError, type PlanLink } from "../src/llm/types.js";
import type { ProbedPlanLink } from "../src/llm/plans.js";

const settings = () => {
  const s = SettingsSchema.parse({ keys: {}, claude: {}, codex: {}, models: {}, prices: {}, defaults: {}, heygen: {}, hosting: {} });
  s.keys.openRouter = "sk-test";
  return s;
};

const chatBody = (content: string, usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 5, cost: 0.002 }) =>
  JSON.stringify({ choices: [{ message: { content } }], usage });

function mockFetch(responses: { status?: number; body: string }[]) {
  const calls: { url: string; body: any }[] = [];
  const fn = vi.fn(async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(r.body, { status: r.status ?? 200 });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

const Schema = z.object({ answer: z.string(), n: z.number().optional() });
const call = { role: "textCheap" as const, schema: Schema, system: "s", prompt: "p" };

beforeEach(() => {
  RETRY.backoffUnitMs = 0;
  resetPlanState();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("openrouter link", () => {
  it("sends json_schema response_format, usage accounting and reads usage.cost", async () => {
    const calls = mockFetch([{ body: chatBody('{"answer":"hi"}') }]);
    const r = await openRouterLink(settings()).object(call);
    expect(r.object).toEqual({ answer: "hi" });
    expect(r.usage.usd).toBe(0.002);
    expect(r.usage.estimated).toBe(false);
    const b = calls[0].body;
    expect(calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(b.model).toBe("z-ai/glm-5.3-flash");
    expect(b.usage).toEqual({ include: true });
    expect(b.response_format.type).toBe("json_schema");
    expect(b.response_format.json_schema.strict).toBe(true);
    expect(b.response_format.json_schema.schema.additionalProperties).toBe(false);
    expect(b.temperature).toBe(0.4);
  });

  it("estimates cost from the price table when usage.cost is missing", async () => {
    mockFetch([{ body: chatBody('{"answer":"x"}', { prompt_tokens: 1000, completion_tokens: 1000 }) }]);
    const r = await openRouterLink(settings()).object(call);
    expect(r.usage.estimated).toBe(true);
    expect(r.usage.usd).toBeCloseTo(1000 * 1.5e-7 + 1000 * 5e-7, 10);
  });

  it("attaches images and extraParts to the user content", async () => {
    const calls = mockFetch([{ body: chatBody("ok") }]);
    await openRouterLink(settings()).text({
      role: "visionCheap",
      system: "s",
      prompt: "look",
      images: [{ mediaType: "image/png", data: Buffer.from("abc") }],
      extraParts: [{ type: "video_url", video_url: { url: "https://youtube.com/watch?v=x" } }],
    });
    const content = calls[0].body.messages[1].content;
    expect(content[0]).toEqual({ type: "text", text: "look" });
    expect(content[1].image_url.url).toBe(`data:image/png;base64,${Buffer.from("abc").toString("base64")}`);
    expect(content[2].type).toBe("video_url");
  });

  it("retries on 429 then succeeds", async () => {
    const calls = mockFetch([{ status: 429, body: '{"error":"slow down"}' }, { body: chatBody('{"answer":"ok"}') }]);
    const notes: string[] = [];
    const r = await openRouterLink(settings(), { note: (t) => notes.push(t) }).object({ ...call, temperature: 0.9 });
    expect(r.object.answer).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(calls[0].body.temperature).toBe(0.9);
    expect(calls[1].body.temperature).toBe(0);
    expect(notes.some((n) => /attempt 1 failed/.test(n))).toBe(true);
  });

  it("retries malformed JSON at temperature 0 with the JSON reminder", async () => {
    const calls = mockFetch([{ body: chatBody("sorry, no json here") }, { body: chatBody('{"answer":"fixed"}') }]);
    const r = await openRouterLink(settings()).object(call);
    expect(r.object.answer).toBe("fixed");
    expect(calls[1].body.temperature).toBe(0);
    expect(calls[1].body.messages[1].content).toMatch(/valid JSON/);
    expect(calls[0].body.messages[1].content).toBe("p");
    // usage is summed over both attempts
    expect(r.usage.tokensIn).toBe(20);
  });

  it("retries on a schema mismatch", async () => {
    const calls = mockFetch([{ body: chatBody('{"wrong":1}') }, { body: chatBody('{"answer":"y"}') }]);
    const r = await openRouterLink(settings()).object(call);
    expect(r.object.answer).toBe("y");
    expect(calls).toHaveLength(2);
  });

  it("throws a non-retryable 400 at once", async () => {
    const calls = mockFetch([{ status: 400, body: '{"error":"bad request"}' }]);
    await expect(openRouterLink(settings()).object(call)).rejects.toThrow(/400/);
    expect(calls).toHaveLength(1);
  });

  it("gives up after 3 attempts and annotates the error", async () => {
    const calls = mockFetch([{ status: 503, body: "overloaded" }]);
    await expect(openRouterLink(settings()).object(call)).rejects.toThrow(/after 3 attempts in [\d.]+ s/);
    expect(calls).toHaveLength(3);
  });

  it("drops response_format and still works when a model rejects it", async () => {
    const calls = mockFetch([{ status: 400, body: '{"error":"response_format json_schema not supported"}' }, { body: chatBody('```json\n{"answer":"fenced"}\n```') }]);
    const r = await openRouterLink(settings()).object(call);
    expect(r.object.answer).toBe("fenced");
    expect(calls[1].body.response_format).toBeUndefined();
  });

  it("fails with the key message only when called without a key", async () => {
    const s = settings();
    s.keys.openRouter = undefined;
    mockFetch([{ body: chatBody("x") }]);
    await expect(openRouterLink(s).text({ role: "textCheap", system: "s", prompt: "p" })).rejects.toThrow(/No OpenRouter key/);
  });

  it("raises UserAbortError when the caller aborts", async () => {
    const ctl = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init: any) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))))
    );
    const p = openRouterLink(settings()).object({ ...call, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 10);
    await expect(p).rejects.toBeInstanceOf(UserAbortError);
  });
});

const fakePlan = (name: "claude-code" | "codex", impl: () => Promise<any>, usable = true): ProbedPlanLink => ({
  name,
  usableFor: () => usable,
  object: vi.fn(impl) as any,
  text: vi.fn(impl) as any,
});

describe("chain", () => {
  it("falls back from a failing plan link to OpenRouter and notes it", async () => {
    mockFetch([{ body: chatBody('{"answer":"from-or"}') }]);
    const plan = fakePlan("claude-code", async () => {
      throw new Error("boom");
    });
    const notes: string[] = [];
    const rows: any[] = [];
    const llm = getLlm(settings(), {
      planLinks: [plan],
      note: (t) => notes.push(t),
      step: "beats",
      beatId: "b1",
      store: { addCost: (r: any) => rows.push(r) } as any,
    });
    const r = await llm.object(call);
    expect(r.object.answer).toBe("from-or");
    expect(plan.object).toHaveBeenCalledTimes(1);
    expect(notes.some((n) => /claude-code failed for textCheap.*falling back to openrouter/.test(n))).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ step: "beats", beatId: "b1", model: "z-ai/glm-5.3-flash", usd: 0.002, coveredBy: null });
  });

  it("uses the plan link first and records coveredBy", async () => {
    const calls = mockFetch([{ body: chatBody("unused") }]);
    const usage = { model: "claude-opus-5-5", tokensIn: 3, tokensOut: 4, usd: 0, estimated: true, provider: "claude-code", coveredBy: "claude-plan" };
    const plan = fakePlan("claude-code", async () => ({ object: { answer: "plan" }, usage }));
    const rows: any[] = [];
    const llm = getLlm(settings(), { planLinks: [plan], store: { addCost: (r: any) => rows.push(r) } as any, step: "research" });
    expect((await llm.object(call)).object.answer).toBe("plan");
    expect(calls).toHaveLength(0);
    expect(rows[0]).toMatchObject({ coveredBy: "claude-plan", usd: 0 });
  });

  it("skips plan links that are not usable for the role", async () => {
    mockFetch([{ body: chatBody('{"answer":"or"}') }]);
    const plan = fakePlan("codex", async () => ({}), false);
    const llm = getLlm(settings(), { planLinks: [plan] });
    expect((await llm.object(call)).object.answer).toBe("or");
    expect(plan.object).not.toHaveBeenCalled();
  });

  it("tries plan links in order, then OpenRouter", async () => {
    mockFetch([{ body: chatBody('{"answer":"or"}') }]);
    const order: string[] = [];
    const a = fakePlan("claude-code", async () => {
      order.push("claude");
      throw new Error("x");
    });
    const b = fakePlan("codex", async () => {
      order.push("codex");
      throw new Error("y");
    });
    const llm = getLlm(settings(), { planLinks: [a, b] });
    await llm.object(call);
    expect(order).toEqual(["claude", "codex"]);
  });

  it("does not fall back after a user abort", async () => {
    const calls = mockFetch([{ body: chatBody('{"answer":"or"}') }]);
    const ctl = new AbortController();
    const plan = fakePlan("claude-code", async () => {
      ctl.abort();
      throw new UserAbortError();
    });
    const llm = getLlm(settings(), { planLinks: [plan], signal: ctl.signal });
    await expect(llm.object(call)).rejects.toBeInstanceOf(UserAbortError);
    expect(calls).toHaveLength(0);
  });

  it("works with plan links only when there is no OpenRouter key", async () => {
    const s = settings();
    s.keys.openRouter = undefined;
    const usage = { model: "m", tokensIn: 1, tokensOut: 1, usd: 0, estimated: true };
    const plan = fakePlan("claude-code", async () => ({ object: { answer: "plan" }, usage }));
    const llm = getLlm(s, { planLinks: [plan] });
    expect((await llm.object(call)).object.answer).toBe("plan");
  });

  it("throws the no-key error only when the call reaches OpenRouter", async () => {
    const s = settings();
    s.keys.openRouter = undefined;
    const plan = fakePlan("claude-code", async () => {
      throw new Error("plan down");
    });
    const llm = getLlm(s, { planLinks: [plan] });
    await expect(llm.object(call)).rejects.toThrow(/No OpenRouter key/);
  });

  it("logs a note with model, tokens and seconds for planner calls", async () => {
    mockFetch([{ body: chatBody('{"answer":"x"}') }]);
    const notes: string[] = [];
    await getLlm(settings(), { planLinks: [], note: (t) => notes.push(t) }).object({ ...call, role: "textPlanner" });
    expect(notes.some((n) => /^planner: deepseek\/deepseek-chat, 10 in \/ 5 out, [\d.]+ s$/.test(n))).toBe(true);
  });

  it("transcriptCheap never uses plan links by setting (no model mapped)", async () => {
    const { planUsableFor, setPlanStatus } = await import("../src/llm/plans.js");
    setPlanStatus("claude", { state: "ready" });
    expect(planUsableFor("claude", settings(), "transcriptCheap")).toBe(false);
    expect(planUsableFor("claude", settings(), "textCheap")).toBe(true);
  });
});

describe("json helpers", () => {
  it("makes a strict schema: all properties required, no extras, optional become nullable", () => {
    const s = z.object({ a: z.string().min(2), b: z.number().optional(), c: z.array(z.object({ d: z.string().optional() })) });
    const strict = strictSchema(toJsonSchema(s)) as any;
    expect(strict.additionalProperties).toBe(false);
    expect(strict.required.sort()).toEqual(["a", "b", "c"]);
    expect(strict.properties.a.minLength).toBeUndefined();
    expect(strict.properties.b.type).toEqual(["number", "null"]);
    expect(strict.properties.c.items.required).toEqual(["d"]);
    expect(strict.properties.c.items.additionalProperties).toBe(false);
    expect(strict.$schema).toBeUndefined();
  });

  it("wraps a non-object root and unwraps it on parse", () => {
    const prep = prepareSchema(z.array(z.string()));
    expect(prep.wrapped).toBe(true);
    expect((prep.json as any).required).toEqual(["value"]);
  });

  it("validates strict output where optional keys came back null", () => {
    expect(validateAgainst(Schema, { answer: "a", n: null })).toEqual({ answer: "a" });
  });

  it("extracts JSON leniently", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here you go:\n```json\n{"a":[1,2]}\n```\nbye')).toEqual({ a: [1, 2] });
    expect(extractJson('Sure! {"a":"has } brace","b":{"c":2}} trailing')).toEqual({ a: "has } brace", b: { c: 2 } });
    expect(extractJson("answer: [1, 2, 3] done")).toEqual([1, 2, 3]);
    expect(extractJson("no json")).toBeUndefined();
    expect(extractJson("")).toBeUndefined();
  });
});

describe("plans", () => {
  it("classifies errors", () => {
    expect(classifyPlanError("You've hit your usage limit. Try again in 12 min").kind).toBe("limit");
    expect(classifyPlanError("Not logged in. Please run codex login").kind).toBe("auth");
    expect(classifyPlanError("The model `gpt-6-astra` does not exist or you do not have access").kind).toBe("model");
    expect(classifyPlanError("segfault").kind).toBe("other");
  });

  it("parses reset times", () => {
    expect(parseResetMs("try again in 12 min", 0)).toBe(12 * 60_000);
    expect(parseResetMs("retry in 30 sec", 0)).toBe(30_000);
    expect(parseResetMs("nothing", 0)).toBeNull();
  });

  it("builds ladders from the picked model and steps down on a refused model", async () => {
    expect(ladderFor("claude", "claude-fable-5-1")).toEqual(["claude-fable-5-1", "claude-opus-5-5"]);
    expect(ladderFor("claude", "claude-sonnet-5")).toEqual(["claude-sonnet-5"]);
    const notes: string[] = [];
    const seen: string[] = [];
    const out = await runLadder(
      "claude",
      "claude-fable-5-1",
      async (m) => {
        seen.push(m);
        if (m === "claude-fable-5-1") throw new Error("model claude-fable-5-1 is not available for this account");
        return "ok";
      },
      { note: (t) => notes.push(t) },
    );
    expect(out).toBe("ok");
    expect(seen).toEqual(["claude-fable-5-1", "claude-opus-5-5"]);
    expect(notes[0]).toMatch(/trying claude-opus-5-5/);
    // the refused model stays benched
    expect(ladderFor("claude", "claude-fable-5-1")).toEqual(["claude-opus-5-5"]);
  });

  it("rethrows unrelated errors without stepping down", async () => {
    const seen: string[] = [];
    await expect(
      runLadder("codex", "gpt-6-astra", async (m) => {
        seen.push(m);
        throw new Error("segfault");
      }),
    ).rejects.toThrow("segfault");
    expect(seen).toHaveLength(1);
  });

  it("keeps an unknown effort when no catalog is loaded", () => {
    expect(clampEffort("unknown-model", "ultra")).toBe("ultra");
  });
});

describe("codex output parsing", () => {
  it("reads the last agent message, token counts and failures", () => {
    const out = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"item.completed","item":{"id":"1","type":"agent_message","text":"{\\"answer\\":\\"hi\\"}"}}',
      '{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":9}}',
      "not json",
    ].join("\n");
    expect(parseEvents(out)).toMatchObject({ lastAgentMessage: '{"answer":"hi"}', tokensIn: 120, tokensOut: 9, failure: null });
    expect(parseEvents('{"type":"turn.failed","error":{"message":"{\\"error\\":{\\"message\\":\\"bad model\\"}}"}}').failure).toBe("bad model");
  });

  it("extracts plain messages from embedded JSON", () => {
    expect(plainMessage('{"error":{"message":"nope"}}')).toBe("nope");
    expect(plainMessage('unexpected status 400: {"detail":"The model is not supported"}')).toBe("The model is not supported");
    expect(plainMessage("plain")).toBe("plain");
  });
});

describe("stt parsing", () => {
  it("reads word times and cost", () => {
    const r = parseTranscription({
      text: "hello world",
      duration: 2,
      words: [
        { word: " hello", start: 0, end: 0.5 },
        { word: "world", start: 0.6, end: 1 },
        { word: "", start: 1, end: 1.1 },
      ],
      usage: { seconds: 2, cost: 0.0003 },
    });
    expect(r.words).toEqual([
      { text: "hello", start: 0, end: 0.5 },
      { text: "world", start: 0.6, end: 1 },
    ]);
    expect(r.cost).toBe(0.0003);
    expect(r.synthesised).toBe(false);
  });

  it("spreads segment words evenly when the provider returns no words", () => {
    expect(wordsFromSegments([{ start: 1, end: 3, text: "a b c d" }]).map((w) => [w.text, w.start, w.end])).toEqual([
      ["a", 1, 1.5],
      ["b", 1.5, 2],
      ["c", 2, 2.5],
      ["d", 2.5, 3],
    ]);
    const r = parseTranscription({ text: "a b", segments: [{ start: 0, end: 1, text: "a b" }] });
    expect(r.synthesised).toBe(true);
    expect(r.durationS).toBe(1);
  });
});

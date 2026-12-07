import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSEMBLYAI_POLL, STT_RETRY, transcribeAssemblyAi, transcribeFile } from "../src/core/stt.js";
import { SettingsSchema } from "../src/core/settings.js";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

describe("AssemblyAI speech to text", () => {
  const dir = mkdtempSync(join(tmpdir(), "avatarcut-stt-"));
  const file = join(dir, "a.mp3");
  writeFileSync(file, "fake");
  afterEach(() => vi.unstubAllGlobals());

  it("uploads, submits, polls and returns words in ms", async () => {
    Object.assign(ASSEMBLYAI_POLL, { intervalMs: 0 });
    Object.assign(STT_RETRY, { backoffMs: 0 });
    const calls: string[] = [];
    let polls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      expect((init?.headers as Record<string, string>).authorization).toBe("k");
      if (url.endsWith("/upload")) return json({ upload_url: "https://cdn/x" });
      if (url.endsWith("/transcript")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ audio_url: "https://cdn/x", language_detection: true });
        return json({ id: "t1", status: "queued" });
      }
      if (polls++ === 0) return json({ id: "t1", status: "processing" });
      if (polls === 2) return json({ error: "busy" }, 503);
      return json({ id: "t1", status: "completed", text: "Hi there.", audio_duration: 3600, language_code: "en", speech_model_used: "universal-3-5-pro",
        words: [{ text: "Hi", start: 250, end: 600 }, { text: "there.", start: 650, end: 1100 }] });
    }));
    const r = await transcribeAssemblyAi("k", file);
    expect(r.words).toEqual([{ text: "Hi", startMs: 250, endMs: 600 }, { text: "there.", startMs: 650, endMs: 1100 }]);
    expect(r).toMatchObject({ text: "Hi there.", model: "assemblyai/universal-3-5-pro", estimated: true, language: "en" });
    expect(r.usd).toBeCloseTo(0.27);
    expect(calls.slice(0, 2)).toEqual(["POST https://api.assemblyai.com/v2/upload", "POST https://api.assemblyai.com/v2/transcript"]);
  });

  it("reports a failed transcript", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("/upload") ? json({ upload_url: "u" }) : json({ id: "t", status: "error", error: "no speech" })));
    await expect(transcribeAssemblyAi("k", file)).rejects.toThrow(/no speech/);
  });

  it("is used by transcribeFile when its key is set", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("/upload") ? json({ upload_url: "u" }) : json({ id: "t", status: "completed", text: "", words: [] })));
    const r = await transcribeFile(SettingsSchema.parse({ keys: { assemblyAi: "k" } }), file);
    expect(r.model).toMatch(/^assemblyai\//);
    rmSync(dir, { recursive: true, force: true });
  });
});

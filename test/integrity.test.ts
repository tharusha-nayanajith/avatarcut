import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageProblem } from "../src/core/media.js";
import { loadSettings, saveSettings } from "../src/core/settings.js";
import { ProjectStore, readJson, writeJson } from "../src/core/store.js";

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TAIL = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const png = (body = 3000) => Buffer.concat([PNG_HEAD, Buffer.alloc(body, 7), PNG_TAIL]);
const jpeg = (end = true) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, 7), end ? Buffer.from([0xff, 0xd9]) : Buffer.alloc(0)]);
function webp(cut = 0) {
  const b = Buffer.alloc(3000);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WEBP", 8, "latin1");
  return b.subarray(0, b.length - cut);
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "avatarcut-integrity-test-"));
  vi.stubEnv("AVATARCUT_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("imageProblem", () => {
  it("passes whole pictures and names cut-short ones", () => {
    expect(imageProblem(png())).toBeNull();
    expect(imageProblem(png().subarray(0, 2000))).toContain("PNG is cut short");
    expect(imageProblem(jpeg())).toBeNull();
    expect(imageProblem(jpeg(false))).toContain("JPEG is cut short");
    expect(imageProblem(webp())).toBeNull();
    expect(imageProblem(webp(100))).toContain("WebP is cut short");
    expect(imageProblem(Buffer.from("not a picture"))).toBeNull();
  });

  it("catches the truncated Pattaya side picture", () => {
    const real = join(process.cwd(), "workspace", "projects", "p69cb52323563", "media", "bc409df884a80.overlay.png");
    if (!existsSync(real)) return;
    expect(imageProblem(readFileSync(real))).toContain("PNG is cut short");
  });
});

describe("state files survive a crash", () => {
  it("keeps a backup and reads it when the file is zero bytes or garbage", () => {
    const p = join(home, "steps.json");
    writeJson(p, { a: 1 });
    writeJson(p, { a: 2 });
    expect(JSON.parse(readFileSync(`${p}.bak`, "utf8"))).toEqual({ a: 1 });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(p, Buffer.alloc(40));
    expect(readJson(p, null)).toEqual({ a: 1 });
    writeFileSync(p, '{"a": 3');
    expect(readJson(p, null)).toEqual({ a: 1 });
    // A damaged file never replaces a good backup.
    writeJson(p, { a: 4 });
    expect(JSON.parse(readFileSync(`${p}.bak`, "utf8"))).toEqual({ a: 1 });
    expect(readJson(p, null)).toEqual({ a: 4 });
  });

  it("fails clearly when neither the file nor its backup can be read", () => {
    const p = join(home, "beats.json");
    writeFileSync(p, Buffer.alloc(10));
    expect(() => readJson(p, [])).toThrow("damaged and has no usable backup");
  });

  it("skips zero bytes and half-written lines in the cost ledger", () => {
    const store = ProjectStore.create({ title: "T", titleImplicit: false, script: "x", characterId: "none", aspect: "16:9", footageSearch: false, textOnScreen: false, approved: false });
    store.addCost({ step: "sourcing", model: "a", usd: 0.5, tokensIn: 0, tokensOut: 0, estimated: false });
    const ledger = store.path("ledger.jsonl");
    writeFileSync(ledger, Buffer.concat([readFileSync(ledger), Buffer.alloc(64), Buffer.from('{"step":"sourc')]));
    store.addCost({ step: "sourcing", model: "b", usd: 0.25, tokensIn: 0, tokensOut: 0, estimated: false });
    expect(store.ledger().map((r) => r.model)).toEqual(["a", "b"]);
    expect(store.spentUsd()).toBeCloseTo(0.75);
  });
});

describe("Muse settings", () => {
  it("lets saved settings win over a leftover MUSE_EMAIL variable", () => {
    vi.stubEnv("MUSE_EMAIL", "old@example.com");
    expect(loadSettings().muse.email).toBe("old@example.com");
    saveSettings({ muse: { email: "owner@example.com" } });
    expect(loadSettings().muse.email).toBe("owner@example.com");
  });
});

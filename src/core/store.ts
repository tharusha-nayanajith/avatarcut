import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, readdirSync, copyFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";
import type { Beat, Character, CostRow, CtaSlot, Project, StepName, StepState, Timing } from "./types.js";
import { STEPS } from "./types.js";
import { LAYOUT, characterDir, charactersDir, projectDir, projectsDir } from "./paths.js";

export const newId = (prefix = "") => prefix + randomBytes(6).toString("hex");
export const nowIso = () => new Date().toISOString();

/** Parsed JSON, or undefined when the file is unreadable (a crash can leave it empty or full of zero bytes). */
function parseJsonFile<T>(path: string): T | undefined {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim() || text.includes("\0")) return undefined;
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Read a JSON file, falling back to the `.bak` copy writeJson keeps when the file itself is damaged. */
export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  const value = parseJsonFile<T>(path);
  if (value !== undefined) return value;
  const backup = existsSync(`${path}.bak`) ? parseJsonFile<T>(`${path}.bak`) : undefined;
  if (backup !== undefined) {
    console.warn(`${path} is damaged; using its backup ${path}.bak`);
    return backup;
  }
  throw new Error(`${path} is damaged and has no usable backup`);
}

/**
 * Write via a flushed temp file and rename so a crash never leaves half a file or zero bytes.
 * The previous version is kept as `.bak` (only while it is still valid) for readJson to recover from.
 */
export function writeJson(path: string, value: unknown, indent = 2): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, indent), { flush: true });
  if (existsSync(path) && parseJsonFile(path) !== undefined) copyFileSync(path, `${path}.bak`);
  renameSync(tmp, path);
}

function endsMidLine(path: string): boolean {
  if (!existsSync(path)) return false;
  const size = statSync(path).size;
  if (!size) return false;
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

export function emptyStep(): StepState {
  return { status: "pending", progressDone: 0, progressTotal: 0, message: null, error: null, startedAt: null, finishedAt: null };
}

/** File-backed store for one project. All beat paths are relative to `dir`. */
export class ProjectStore {
  readonly dir: string;
  constructor(readonly id: string) {
    this.dir = projectDir(id);
  }

  path(rel: string): string {
    return isAbsolute(rel) ? rel : join(this.dir, rel);
  }
  /** Project-relative path with forward slashes, for storing on beats. */
  rel(abs: string): string {
    return relative(this.dir, abs).split("\\").join("/");
  }
  ensureDir(rel: string): string {
    const p = this.path(rel);
    mkdirSync(p, { recursive: true });
    return p;
  }
  exists(rel: string): boolean {
    return existsSync(this.path(rel));
  }

  project(): Project {
    const p = readJson<Project | null>(this.path(LAYOUT.project), null);
    if (!p) throw new Error(`project ${this.id} not found`);
    return p;
  }
  updateProject(patch: Partial<Project>): Project {
    const next = { ...this.project(), ...patch, updatedAt: nowIso() };
    writeJson(this.path(LAYOUT.project), next);
    return next;
  }

  steps(): Record<StepName, StepState> {
    const saved = readJson<Partial<Record<StepName, StepState>>>(this.path(LAYOUT.steps), {});
    return Object.fromEntries(STEPS.map((s) => [s, { ...emptyStep(), ...saved[s] }])) as Record<StepName, StepState>;
  }
  updateStep(step: StepName, patch: Partial<StepState>): StepState {
    const all = this.steps();
    all[step] = { ...all[step], ...patch };
    writeJson(this.path(LAYOUT.steps), all);
    return all[step];
  }

  timing(): Timing | null {
    return readJson<Timing | null>(this.path(LAYOUT.timing), null);
  }
  saveTiming(t: Timing): void {
    writeJson(this.path(LAYOUT.timing), t);
  }

  ctaSlots(): CtaSlot[] {
    return readJson<CtaSlot[]>(this.path(LAYOUT.ctaSlots), []);
  }
  saveCtaSlots(slots: CtaSlot[]): void {
    writeJson(this.path(LAYOUT.ctaSlots), slots);
  }

  beats(): Beat[] {
    return readJson<Beat[]>(this.path(LAYOUT.beats), []).sort((a, b) => a.idx - b.idx);
  }
  saveBeats(beats: Beat[]): void {
    writeJson(this.path(LAYOUT.beats), beats.map((b, i) => ({ ...b, idx: i })));
  }
  /**
   * Read-modify-write one beat. Sourcing runs jobs in parallel inside one process, and this is synchronous,
   * so updates never interleave.
   */
  updateBeat(id: string, patch: Partial<Beat> | ((b: Beat) => Partial<Beat>)): Beat | null {
    const beats = this.beats();
    const i = beats.findIndex((b) => b.id === id);
    if (i < 0) return null;
    const p = typeof patch === "function" ? patch(beats[i]) : patch;
    beats[i] = { ...beats[i], ...p, sourceRef: { ...beats[i].sourceRef, ...(p.sourceRef ?? {}) }, updatedAt: nowIso() };
    writeJson(this.path(LAYOUT.beats), beats);
    return beats[i];
  }
  beat(id: string): Beat | null {
    return this.beats().find((b) => b.id === id) ?? null;
  }

  addCost(row: Omit<CostRow, "at">): void {
    mkdirSync(this.dir, { recursive: true });
    const p = this.path(LAYOUT.ledger);
    // After a crash the file can end mid-line; start a new line so this row is not glued onto the broken one.
    const lead = endsMidLine(p) ? "\n" : "";
    appendFileSync(p, lead + JSON.stringify({ at: nowIso(), ...row }) + "\n", { flush: true });
  }
  ledger(): CostRow[] {
    const p = this.path(LAYOUT.ledger);
    if (!existsSync(p)) return [];
    // A crash can leave zero bytes or half a line; skip what can't be read instead of failing every cost check.
    return readFileSync(p, "utf8")
      .split("\n")
      .flatMap((l) => {
        const line = l.replace(/\0/g, "").trim();
        if (!line) return [];
        try {
          return [JSON.parse(line) as CostRow];
        } catch {
          return [];
        }
      });
  }
  spentUsd(since?: string | null): number {
    return this.ledger()
      .filter((r) => !since || r.at >= since)
      .reduce((s, r) => s + (r.usd || 0), 0);
  }

  character(): Character {
    return loadCharacter(this.project().characterId);
  }

  static create(p: Omit<Project, "id" | "createdAt" | "updatedAt">): ProjectStore {
    const id = newId("p");
    const store = new ProjectStore(id);
    mkdirSync(store.dir, { recursive: true });
    const at = nowIso();
    writeJson(store.path(LAYOUT.project), { ...p, id, createdAt: at, updatedAt: at });
    return store;
  }
  static list(): Project[] {
    if (!existsSync(projectsDir())) return [];
    return readdirSync(projectsDir())
      .map((id) => readJson<Project | null>(join(projectsDir(), id, LAYOUT.project), null))
      .filter((p): p is Project => !!p)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

export function loadCharacter(id: string): Character {
  const c = readJson<Character | null>(join(characterDir(id), "character.json"), null);
  if (!c) throw new Error(`character ${id} not found`);
  const resolveP = (p: string | null) => (p && !isAbsolute(p) ? join(characterDir(id), p) : p);
  return {
    ...c,
    portraitPath: resolveP(c.portraitPath),
    rooms: c.rooms.map((r) => ({ ...r, imagePath: resolveP(r.imagePath)! })),
    people: c.people.map((x) => ({ ...x, picturePath: resolveP(x.picturePath)! })),
  };
}

export function saveCharacter(c: Character): void {
  writeJson(join(characterDir(c.id), "character.json"), c);
}

export function listCharacters(): Character[] {
  if (!existsSync(charactersDir())) return [];
  return readdirSync(charactersDir()).flatMap((id) => {
    try {
      return [loadCharacter(id)];
    } catch {
      return [];
    }
  });
}

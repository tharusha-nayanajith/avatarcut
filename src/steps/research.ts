// Footage research (spec 1 section 9): find reference videos on YouTube and catalogue the moments worth using.
import { z } from "zod";
import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { pool } from "../core/pool.js";
import { LAYOUT } from "../core/paths.js";
import { writeJson } from "../core/store.js";
import type { Catalog, CatalogVideo, Sentence } from "../core/types.js";
import { isAbort } from "../source/tools.js";
import { errText } from "../source/vision.js";
import {
  catalogTask,
  searchYouTube,
  usable,
  watchVideo,
  type Moment,
  type YtVideo,
} from "../source/youtube.js";

export const RESEARCH_MIN_SECONDS = 20;
export const RESEARCH_MAX_SECONDS = 720;
export const MAX_TRANSCRIPT_CHARS = 12000;

/** Cataloguing budget by runtime: 6 videos under 5 minutes, 10 under 15, else 14. */
export function maxVideosFor(runtimeMinutes: number): number {
  return runtimeMinutes < 5 ? 6 : runtimeMinutes < 15 ? 10 : 14;
}

/** Sentences joined with spaces; over 12000 characters, every Nth sentence where N = ceil(length / 12000). */
export function transcriptText(sentences: Pick<Sentence, "text">[]): string {
  const full = sentences.map((s) => s.text).join(" ");
  if (full.length <= MAX_TRANSCRIPT_CHARS) return full;
  const n = Math.ceil(full.length / MAX_TRANSCRIPT_CHARS);
  return sentences.filter((_, i) => i % n === 0).map((s) => s.text).join(" ");
}

const clean = (list: string[], max: number) => [...new Set(list.map((s) => s.trim().slice(0, max)).filter(Boolean))];

const PlanSchema = z.object({ subjects: z.array(z.string()), queries: z.array(z.string()) });
const PicksSchema = z.object({ picks: z.array(z.object({ query: z.string(), index: z.number().int() })), reason: z.string().default("") });

export interface Candidate extends YtVideo {
  query: string;
}

/** Keep videos of 20 s to 12 min; the first query wins per video id. */
export function collectCandidates(results: { query: string; videos: YtVideo[] }[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const r of results)
    for (const v of r.videos) {
      if (seen.has(v.id) || !(v.duration >= RESEARCH_MIN_SECONDS && v.duration <= RESEARCH_MAX_SECONDS)) continue;
      seen.add(v.id);
      out.push({ ...v, query: r.query });
    }
  return out;
}

/** Budget = max(2, min(maxVideos, queries x 2)). Round-robin over queries, up to 4 rounds, until the budget is full. */
export function selectVideos(candidates: Candidate[], picks: { query: string; index: number }[], queries: string[], maxVideos: number): Candidate[] {
  const budget = Math.max(2, Math.min(maxVideos, queries.length * 2));
  const byQuery = new Map<string, Candidate[]>();
  for (const p of picks) {
    const c = candidates[p.index];
    if (!c) continue;
    const list = byQuery.get(c.query) ?? [];
    if (!list.includes(c)) list.push(c);
    byQuery.set(c.query, list);
  }
  const chosen: Candidate[] = [];
  for (let round = 0; round < 4 && chosen.length < budget; round++)
    for (const q of queries) {
      const c = byQuery.get(q)?.[round];
      if (c && !chosen.includes(c)) {
        chosen.push(c);
        if (chosen.length >= budget) break;
      }
    }
  return chosen;
}

export interface ResearchDeps {
  search?: typeof searchYouTube;
  watch?: typeof watchVideo;
}

export async function runResearch(ctx: StepContext, deps: ResearchDeps = {}): Promise<void> {
  const project = ctx.store.project();
  if (!project.footageSearch) {
    ctx.skip("Footage search is off for this video.");
    return;
  }
  const timing = ctx.store.timing();
  if (!timing || !timing.sentences.length) throw new StepError("No spoken sentences yet, run the timing step first.");
  const search = deps.search ?? searchYouTube;
  const watch = deps.watch ?? watchVideo;

  let niche = project.title;
  try {
    niche = ctx.store.character().description || niche;
  } catch {
    /* no character yet */
  }
  const sentences = timing.sentences;
  const runtime = (sentences[sentences.length - 1].endMs - sentences[0].startMs) / 60000;
  const maxVideos = maxVideosFor(runtime);
  const transcript = transcriptText(sentences);
  const cookiesPath = ctx.settings.youtubeCookiesPath || null;
  const write = (c: Catalog) => writeJson(ctx.store.path(LAYOUT.catalog), c, 1);
  const empty: Catalog = { queries: [], subjects: [], videos: [] };

  // 1. Queries and subjects.
  ctx.note("working out what footage the script could use");
  const { object: plan } = await ctx.llm.object({
    role: "textCheap",
    schema: PlanSchema,
    system: "You plan stock-footage research for a short video.",
    prompt: [
      `Channel or niche: ${niche}`,
      `Script:\n${transcript.slice(0, MAX_TRANSCRIPT_CHARS)}`,
      "",
      "Return subjects: concrete physical things, processes, places, tools, events or people that footage could show. Not the speaker's own life. Each at most 80 characters.",
      "Return queries: 3 to 6 generic YouTube searches of 2 to 5 words, phrased the way people title videos, each at most 60 characters, covering different subjects.",
    ].join("\n"),
    temperature: 0.3,
    signal: ctx.signal,
    name: "research-plan",
  });
  const subjects = clean(plan.subjects, 80).slice(0, 12);
  const queries = clean(plan.queries, 60).slice(0, 6);
  if (!queries.length || !subjects.length) {
    write({ queries, subjects, videos: [] });
    ctx.note("the script gave nothing to search for");
    return;
  }

  // 2. Search, three queries at a time.
  ctx.note(`searching YouTube for ${queries.length} topics`);
  const found = await pool(queries, 3, async (query) => ({ query, videos: await search(query, 6, { cookiesPath, signal: ctx.signal }) }));
  if (ctx.signal.aborted) throw new Error("cancelled");
  const results: { query: string; videos: YtVideo[] }[] = [];
  found.forEach((r, i) => {
    if (r.status === "fulfilled") results.push(r.value);
    else ctx.note(`search "${queries[i]}" failed (${errText(r.reason)})`);
  });
  const candidates = collectCandidates(results);
  if (!candidates.length) {
    write({ queries, subjects, videos: [] });
    ctx.note("no suitable videos found");
    return;
  }

  // 3. Rank.
  let picks: { query: string; index: number }[] = [];
  try {
    const list = candidates.map((c, i) => `${i}. [${c.query}] "${c.title}" by ${c.channel}, ${Math.round(c.duration)} s`).join("\n");
    const { object } = await ctx.llm.object({
      role: "textCheap",
      schema: PicksSchema,
      system: "You choose YouTube videos to use as reference footage.",
      prompt: [
        "Candidates, numbered, grouped by the search that found them:",
        list,
        "",
        "Judge by title, channel and length only. Prefer demonstrations, walkthroughs, documentaries and b-roll. Avoid talking heads, news desks, reactions, shorts and compilations.",
        "For each search pick the best video first, and a second only if the first might not be enough: at most 2 per search. Give query (copied from the brackets) and index. Skip searches with nothing real.",
      ].join("\n"),
      temperature: 0,
      signal: ctx.signal,
      name: "research-rank",
    });
    picks = object.picks;
  } catch (e) {
    if (isAbort(e, ctx.signal)) throw e;
    ctx.note(`could not rank the videos (${errText(e)}); taking the first of each search`);
  }
  let chosen = selectVideos(candidates, picks, queries, maxVideos);
  if (!chosen.length) {
    const budget = Math.max(2, Math.min(maxVideos, queries.length * 2));
    chosen = candidates.slice(0, budget);
  }

  // 4. Catalogue three at a time.
  ctx.progress(0, chosen.length);
  let finished = 0;
  const cat = await pool(chosen, 3, async (v): Promise<CatalogVideo | null> => {
    try {
      const moments: Moment[] = await watch(ctx.llm, ctx.signal, v.id, catalogTask(subjects), 20);
      const kept = usable(moments, (t) => ctx.note(`${v.title.slice(0, 40)}: ${t}`)).filter((m) => m.confidence >= 0.5);
      if (!kept.length) return null;
      return {
        id: v.id,
        title: v.title,
        channel: v.channel,
        duration: v.duration,
        query: v.query,
        moments: kept.map((m) => ({ startS: m.startS, endS: m.endS, onScreen: m.onScreen, confidence: m.confidence, clean: m.clean, moving: m.moving })),
      };
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      ctx.note(`could not catalogue "${v.title.slice(0, 40)}" (${errText(e)})`);
      return null;
    } finally {
      ctx.progress(++finished, chosen.length);
    }
  });
  if (ctx.signal.aborted) throw new Error("cancelled");
  const videos = cat.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []));
  write({ queries, subjects, videos });
  const total = videos.reduce((n, v) => n + v.moments.length, 0);
  ctx.note(`catalogued ${total} moments from ${videos.length} videos`);
  void empty;
}

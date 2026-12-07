import { existsSync, statSync, writeFileSync } from "node:fs";

import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { LAYOUT } from "../core/paths.js";
import { probeDurationMs } from "../core/media.js";
import { buildTimeline, slugify } from "../render/timeline.js";
import { renderVideo, type RenderQuality } from "../render/render.js";
import { checkBudget } from "../core/budget.js";

/** Render step: beats + timing + voice -> render/<slug>-<aspect>.mp4. */
export async function runRender(ctx: StepContext): Promise<void> {
  const { store, settings } = ctx;
  const project = store.project();
  const beats = store.beats();
  if (!beats.length) throw new StepError("no scenes to render; run the beats step first");
  const timing = store.timing();

  // Voice: the user's recording if given, else the generated track.
  const voiceRel = project.voicePath && store.exists(project.voicePath) ? project.voicePath : store.exists(LAYOUT.voice) ? LAYOUT.voice : null;
  if (!voiceRel) ctx.note("no voice track found; rendering without narration");
  const voiceMs = voiceRel ? await probeDurationMs(store.path(voiceRel)).catch(() => 0) : 0;

  // Probe every referenced clip once so the timeline knows real lengths.
  const lengths = new Map<string, number>();
  const refs = new Set<string>();
  for (const b of beats) {
    for (const p of [b.assetPath, b.shotPath, b.overlayPath, ...(b.sourceRef.overlays ?? []).map((o) => o.path)]) if (p) refs.add(p.split("\\").join("/"));
  }
  for (const rel of refs) {
    if (/\.(mp4|mov|webm|mkv|m4v)$/i.test(rel) && store.exists(rel)) lengths.set(rel, await probeDurationMs(store.path(rel)).catch(() => 0));
  }

  const { timeline, warnings } = buildTimeline({
    project,
    beats,
    timing,
    ctaSlots: store.ctaSlots(),
    voiceRel,
    voiceMs,
    lipOffsetMs: settings.avatarLipOffsetMs,
    captions: settings.defaults.captions,
    mode: "url",
    assetInfo: (rel) => {
      const abs = store.path(rel);
      const ok = existsSync(abs) && statSync(abs).isFile();
      return { exists: ok, durationMs: lengths.get(rel) };
    },
  });
  for (const w of warnings) ctx.note(`warning: ${w}`);

  const quality = settings.defaults.renderQuality as RenderQuality;
  const outRel = `${LAYOUT.renderDir}/${slugify(project.title, project.id)}-${project.aspect.replace(":", "x")}.mp4`;
  store.ensureDir(LAYOUT.renderDir);
  writeFileSync(store.path(`${LAYOUT.renderDir}/timeline.json`), JSON.stringify(timeline, null, 2));

  ctx.note(`rendering ${(timeline.durationMs / 1000).toFixed(1)} s at ${quality}`);
  const renderOptions = {
    timeline,
    projectDir: store.dir,
    outFile: store.path(outRel),
    quality,
    signal: ctx.signal,
    onNote: (t: string) => ctx.note(t),
    onProgress: (d: number, t: number) => ctx.progress(d, t),
  };
  const render = async () => {
    if (settings.render.engine === "local") return renderVideo(renderOptions);
    const { estimateLambdaCost, renderVideoOnLambda } = await import("../render/lambda.js");
    const planned = estimateLambdaCost(timeline, settings.render.lambda);
    const budget = checkBudget(store, settings, planned);
    if (!budget.ok) throw new StepError(budget.message!);
    ctx.note(`Lambda render budget allowance: $${planned.toFixed(2)}`);
    return renderVideoOnLambda({ ...renderOptions, config: settings.render.lambda, projectId: project.id, onCost: (row) => ctx.cost(row) });
  };
  const result = await render().catch((e: Error) => {
    if (ctx.signal.aborted) throw e;
    throw new StepError(`render failed: ${e.message.split("\n")[0]}`);
  });
  ctx.note(`done: ${outRel} (${result.seconds.toFixed(0)} s)`);
}


// The human gate: write the storyboard as text and stop. No model is called here.
import { writeFileSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { projectBudgetUsd } from "../core/budget.js";
import { LAYOUT } from "../core/paths.js";
import { readJson } from "../core/store.js";
import { storyboardText } from "../plan/storyboard.js";

export async function runReview(ctx: StepContext): Promise<void> {
  const { store, settings } = ctx;
  const beats = store.beats();
  if (!beats.length) throw new StepError("There are no scenes yet. Run the beats step first.");
  const project = store.project();
  store.ensureDir(LAYOUT.beatsDir);
  const story = readJson<{ story?: string | null }>(store.path(`${LAYOUT.beatsDir}/story.json`), {}).story ?? null;
  const steps = store.steps();
  const projected = (steps.beats.estimatedCostUsd ?? 0) + (steps.avatar.estimatedCostUsd ?? 0);
  const text = storyboardText({
    title: project.title,
    beats,
    slots: store.ctaSlots(),
    story,
    budgetUsd: projectBudgetUsd(project, store.timing(), settings),
    projectedUsd: projected,
  });
  writeFileSync(store.path(`${LAYOUT.beatsDir}/storyboard.txt`), text);
  ctx.note(`storyboard ready; check it, then run \`avatarcut approve ${store.id}\``);
}

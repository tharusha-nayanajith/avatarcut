import type { Project, Timing } from "./types.js";
import { MIN_BUDGET_PER_MINUTE, type Settings } from "./settings.js";
import type { ProjectStore } from "./store.js";

export const BUDGET_SLACK = 1.2;
export const BUDGET_SLACK_USD = 0.5;

/** Minutes of spoken video: last phrase end, or words/150 with a floor of 1 before timing exists. */
export function videoMinutes(project: Project, timing: Timing | null): number {
  if (timing && timing.sentences.length) return timing.sentences[timing.sentences.length - 1].endMs / 60000;
  const words = project.script.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, words / 150);
}

/** Budget in USD for the project, or null for unlimited. */
export function projectBudgetUsd(project: Project, timing: Timing | null, settings: Settings): number | null {
  const perMinute =
    project.budgetPerMinuteUsd ??
    (project.budgetUsd == null && settings.defaults.budgetMode === "perMinute" ? settings.defaults.budgetPerMinuteUsd : null);
  if (perMinute != null) return Math.max(MIN_BUDGET_PER_MINUTE, perMinute) * videoMinutes(project, timing);
  const total = project.budgetUsd ?? settings.defaults.budgetUsd;
  return total ? total : null;
}

export interface BudgetCheck {
  ok: boolean;
  budgetUsd: number | null;
  spentUsd: number;
  ceilingUsd: number | null;
  message: string | null;
}

/** Guard: spent + planned must stay under budget x 1.2 + $0.50. */
export function checkBudget(store: ProjectStore, settings: Settings, plannedUsd = 0): BudgetCheck {
  const project = store.project();
  const budget = projectBudgetUsd(project, store.timing(), settings);
  const spent = store.spentUsd(project.budgetFrom);
  if (!budget) return { ok: true, budgetUsd: null, spentUsd: spent, ceilingUsd: null, message: null };
  const ceiling = budget * BUDGET_SLACK + BUDGET_SLACK_USD;
  if (spent + plannedUsd <= ceiling) return { ok: true, budgetUsd: budget, spentUsd: spent, ceilingUsd: ceiling, message: null };
  return {
    ok: false,
    budgetUsd: budget,
    spentUsd: spent,
    ceilingUsd: ceiling,
    message:
      `Stopped to protect your budget: $${spent.toFixed(2)} spent` +
      (plannedUsd ? ` and $${plannedUsd.toFixed(2)} about to be spent` : "") +
      ` is more than 20% over the $${budget.toFixed(2)} budget. Raise the budget and run again.`,
  };
}

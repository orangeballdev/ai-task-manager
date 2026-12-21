/**
 * Smart Model & Effort Picker — pure half (unit-tested in __tests__/smart-model.test.ts).
 *
 * A task opts in per field — Model "Smart model" / Effort "Smart effort" in Advanced Options,
 * stored as "smart" in `Task.model` / `Task.effort` (`SMART_CHOICE`) — or globally: with the
 * `smart_model_picker` Setting on (Settings → AI), a task that leaves Model/Effort unset is
 * treated as smart too, like the Smart Provider Picker. The worker then works out how hard the
 * task is and runs it on the lightest model / lowest effort that should still do it well:
 *
 *  1. `classifyTask()` sizes the task up from what we already know — its description and
 *     context, how many repos it touches, the workload, earlier failed attempts, whether it's a
 *     rebase / PR review — with **no model call**, so the triage itself costs zero tokens.
 *  2. `planSmartRun()` turns that into one model and effort. Only clearly small tasks step down
 *     to a lighter model; standard and complex work runs on the strongest tier, because a
 *     weaker model rarely *fails* a task it's under-powered for — it finishes with a worse
 *     result, which costs more to review and redo than the tokens saved.
 *  3. `pickTeamStage()` does the same per team member: planners/architects/reviewers get the
 *     stronger tier, implementers the task's tier, and summarising/docs members a lighter one.
 *
 * Model and effort are independent: a task can pin a model and let the effort be picked, or
 * the other way round. A connection pinned to a model we don't recognise (gateway alias, self-hosted deployment) is left alone too, since
 * swapping in a stock model id there would likely break it.
 */

import { EFFORT_LEVELS, normalizeEffort, SMART_CHOICE, type TaskEffort } from "./effort";
import { ANTHROPIC_MODELS, CODEX_MODELS, OPENAI_MODELS, SUPERSEDED_ANTHROPIC_MODEL_IDS } from "./models";

export const SMART_MODEL_PICKER_SETTING = "smart_model_picker";

/** Missing = off. On = tasks that leave Model/Effort unset are picked smartly too. */
export function parseSmartModelSettings(picker: string | null | undefined): { enabled: boolean } {
  return { enabled: picker === "true" };
}

export interface SmartChoices {
  /** Pick the model for this run. */
  smartModel: boolean;
  /** Pick the effort for this run. */
  smartEffort: boolean;
  /** The task's own model, with "smart" removed (undefined = none pinned). */
  taskModel?: string;
  /** The task's own effort level, with "smart" removed. */
  taskEffort?: TaskEffort;
}

/** Which of a task's model/effort the picker decides: "smart", or unset while the global setting is on. */
export function resolveSmartChoices(
  task: { model?: string | null; effort?: string | null },
  globalEnabled: boolean,
): SmartChoices {
  const model = task.model?.trim() || "";
  const effort = normalizeEffort(task.effort) ?? undefined;
  return {
    smartModel: model === SMART_CHOICE || (globalEnabled && !model),
    smartEffort: task.effort === SMART_CHOICE || (globalEnabled && !effort),
    taskModel: model && model !== SMART_CHOICE ? model : undefined,
    taskEffort: effort,
  };
}

export const COMPLEXITY_LEVELS = ["trivial", "simple", "standard", "complex"] as const;
export type TaskComplexity = (typeof COMPLEXITY_LEVELS)[number];

export const COMPLEXITY_LABELS: Record<TaskComplexity, string> = {
  trivial: "Trivial",
  simple: "Simple",
  standard: "Standard",
  complex: "Complex",
};

export interface ClassifyInput {
  title?: string | null;
  /** Only the request itself is read — not `context`, which carries per-repo default context
   *  and follow-up history and would make every task on a well-documented repo look bigger. */
  description?: string | null;
  repoCount?: number;
  workload?: string | null;
  /** How many times the task has already run (resumes, retries). */
  retryCount?: number;
  /** Number of earlier failed / timed-out attempts we know of. */
  failedAttempts?: number;
  attachmentCount?: number;
  isRebaseOnly?: boolean;
  isReviewPr?: boolean;
}

export interface Classification {
  complexity: TaskComplexity;
  /** Raw score (useful in logs and tests). */
  score: number;
  /** Short human-readable reasons, for the task log. */
  reasons: string[];
}

// Phrases that mark small, mechanical changes. Kept narrow on purpose: a false match sends real
// work to a lighter model, which finishes with a worse result rather than failing.
const LIGHT_PATTERNS: RegExp[] = [
  /\btypos?\b/, /\bspelling\b/, /\bmisspell/,
  /\bbump (the )?(version|dependency|dependencies|deps)\b/, /\bupgrade (the )?version\b/,
  /\bupdate (the )?(readme|changelog|copy|wording)\b/,
  /\brename (the |a )?(variable|label|title|button|heading|file)\b/,
  /\bchange (the )?(colou?r|text|label|title|wording|copy)\b/,
  /\b(fix|resolve) (the )?lint (errors?|warnings?)\b/, /\brun (the )?formatter\b/,
  /\bone[- ]liner?\b/, /\bsmall (fix|change|tweak)\b/, /\bminor (fix|change|tweak)\b/,
  /\bremove (unused|dead) (code|imports?)\b/,
];

// Phrases that mark work needing real reasoning. Words most tasks contain ("implement",
// "system", "plugin", "auth", "schema") are deliberately left out — they said nothing.
const HEAVY_PATTERNS: RegExp[] = [
  /\barchitect(ure)?\b/, /\bre-?design\b/, /\brefactor/, /\bmigrat(e|ion)\b/, /\brewrite\b/,
  /\bsecurity\b/, /\bvulnerab/, /\bconcurren(t|cy)\b/, /\brace condition\b/, /\bdeadlock\b/,
  /\bperformance\b/, /\boptimi[sz]/, /\bmemory leak\b/, /\binvestigat/, /\broot cause\b/,
  /\bintermittent(ly)?\b/, /\bflaky\b/, /\bend[- ]to[- ]end\b/, /\balgorithm/,
  /\bfrom scratch\b/, /\bacross (the )?(whole )?(codebase|repo|app|project)\b/,
  /\b(work|figure) out (why|how)\b/,
];

// "Don't refactor anything" must not count as refactoring.
const NEGATED = /\b(?:don'?t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,2}\w+/g;

/** Workloads whose runs are mostly tool driving / prose rather than deep code reasoning. */
const LIGHT_WORKLOADS = new Set(["general"]);

function countMatches(text: string, patterns: RegExp[]): number {
  const affirmed = text.replace(NEGATED, " ");
  return patterns.reduce((n, p) => n + (p.test(affirmed) ? 1 : 0), 0);
}

/**
 * Sizes a task up from what we know before it runs. Deliberately cheap and deterministic: it
 * runs on every pick-up and must never spend tokens or fail.
 */
export function classifyTask(input: ClassifyInput): Classification {
  const reasons: string[] = [];
  if (input.isRebaseOnly) return { complexity: "simple", score: 0, reasons: ["rebase-only run"] };

  const text = [input.title, input.description].filter(Boolean).join("\n").toLowerCase();
  const words = text.split(/\s+/).filter(Boolean).length;
  let score = 0;

  // A short brief is *not* a sign of a small task — "Fix the exam simulator showing 500
  // questions instead of 65" is ten words and real debugging. Brevity only counts alongside
  // small-change wording (below); on its own it sent most tasks to the lightest model.
  if (words > 600) { score += 3; reasons.push("very long brief"); }
  else if (words > 250) { score += 2; reasons.push("long brief"); }
  else if (words > 150) { score += 1; reasons.push("detailed brief"); }

  // Bullet / numbered lists = several distinct requirements.
  const listItems = (text.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) ?? []).length;
  if (listItems >= 8) { score += 2; reasons.push(`${listItems} listed requirements`); }
  else if (listItems >= 4) { score += 1; reasons.push(`${listItems} listed requirements`); }

  const light = countMatches(text, LIGHT_PATTERNS);
  const heavy = countMatches(text, HEAVY_PATTERNS);
  if (light > 0) {
    score -= 1;
    reasons.push("small-change wording");
    // A one-line request that says it's a small change is the one case brevity confirms.
    if (words < 25 && heavy === 0) { score -= 1; reasons.push("very short brief"); }
  }
  if (heavy > 0) { score += Math.min(3, heavy); reasons.push("design/debugging wording"); }

  const repos = input.repoCount ?? 0;
  if (repos >= 3) { score += 2; reasons.push(`${repos} repos`); }
  else if (repos === 2) { score += 1; reasons.push("2 repos"); }

  if ((input.attachmentCount ?? 0) > 0) { score += 1; reasons.push("attachments to interpret"); }
  if (input.isReviewPr) { score += 1; reasons.push("PR review"); }
  if (input.workload && LIGHT_WORKLOADS.has(input.workload)) { score -= 1; reasons.push(`${input.workload} workload`); }

  // A task that already failed needs more care, not less.
  const failed = input.failedAttempts ?? 0;
  if (failed > 0) { score += Math.min(2, failed) * 2; reasons.push(`${failed} earlier failed attempt(s)`); }

  // Standard (strong tier) is the default: nothing but explicit small-change wording, or a
  // light workload, steps a task down.
  const complexity: TaskComplexity = score <= -2 ? "trivial" : score <= -1 ? "simple" : score <= 3 ? "standard" : "complex";
  return { complexity, score, reasons };
}

/** Which model list a provider type picks from. */
export type ModelVendor = "anthropic" | "openai" | "codex";

export function vendorForProvider(providerType: string | null | undefined): ModelVendor {
  if (providerType === "codex-cli") return "codex";
  if (providerType === "openai") return "openai";
  return "anthropic";
}

/** Model tiers, lightest first. Only exact ids from src/lib/models.ts. */
export type ModelTier = "light" | "balanced" | "strong";
const TIER_ORDER: ModelTier[] = ["light", "balanced", "strong"];

export const TIER_MODELS: Record<ModelVendor, Record<ModelTier, string>> = {
  anthropic: { light: "claude-haiku-5-5", balanced: "claude-sonnet-5-6", strong: "claude-opus-5-6" },
  // Sol is Codex's flagship (and our default), Terra the mid-size, Luna the small/fast one.
  codex: { light: "gpt-5.6-luna", balanced: "gpt-5.6-terra", strong: "gpt-5.6-sol" },
  openai: { light: "gpt-4.1-mini", balanced: "gpt-4.1", strong: "o3" },
};

const KNOWN_MODEL_IDS: Record<ModelVendor, Set<string>> = {
  anthropic: new Set([...ANTHROPIC_MODELS.map((m) => m.id), ...SUPERSEDED_ANTHROPIC_MODEL_IDS]),
  codex: new Set(CODEX_MODELS.map((m) => m.id)),
  openai: new Set(OPENAI_MODELS.map((m) => m.id)),
};

function shiftTier(tier: ModelTier, by: number): ModelTier {
  const i = Math.max(0, Math.min(TIER_ORDER.length - 1, TIER_ORDER.indexOf(tier) + by));
  return TIER_ORDER[i];
}

function shiftEffort(effort: TaskEffort, by: number): TaskEffort {
  // Never go past "xhigh" automatically: "max" is for a human to ask for.
  const cap = EFFORT_LEVELS.indexOf("xhigh");
  const i = Math.max(0, Math.min(cap, EFFORT_LEVELS.indexOf(effort) + by));
  return EFFORT_LEVELS[i];
}

/** Model tier and effort for a task of each size. Only clearly small work steps down. */
const TASK_PROFILE: Record<TaskComplexity, { tier: ModelTier; effort: TaskEffort }> = {
  trivial: { tier: "light", effort: "low" },
  simple: { tier: "balanced", effort: "medium" },
  standard: { tier: "strong", effort: "medium" },
  complex: { tier: "strong", effort: "high" },
};

/** Team members whose job is planning/design get the strongest tier; effort scales with size. */
const PLANNER_PROFILE: Record<TaskComplexity, { tier: ModelTier; effort: TaskEffort }> = {
  trivial: { tier: "balanced", effort: "low" },
  simple: { tier: "strong", effort: "medium" },
  standard: { tier: "strong", effort: "high" },
  complex: { tier: "strong", effort: "xhigh" },
};

export interface SmartPick {
  classification: Classification;
  /** Undefined = leave the provider's own model (couldn't / shouldn't swap). */
  model?: string;
  effort?: TaskEffort;
  /** Why the picker left something alone (explicit model, custom connection model, …). */
  notes: string[];
}

export interface PlanSmartRunInput {
  classification: Classification;
  providerType: string;
  /** Whether to pick the model / the effort (see resolveSmartChoices()). */
  smartModel: boolean;
  smartEffort: boolean;
  /** The connection's pinned model (Settings → AI), if any. */
  connectionModel?: string | null;
}

/**
 * Whether the picker may replace the connection's model: only when it isn't pinned, or is
 * pinned to a stock model we know (a custom id may be the only thing that endpoint serves).
 */
export function canSwapModel(providerType: string, connectionModel?: string | null): boolean {
  const pinned = connectionModel?.trim();
  if (!pinned) return true;
  return KNOWN_MODEL_IDS[vendorForProvider(providerType)].has(pinned);
}

/** The model/effort for a task of the given size (`planner` = a team's planning member). */
export function pickForSize(
  complexity: TaskComplexity,
  providerType: string,
  opts: { planner?: boolean; tierShift?: number } = {},
): { model: string; effort: TaskEffort } {
  const profile = (opts.planner ? PLANNER_PROFILE : TASK_PROFILE)[complexity];
  const shift = opts.tierShift ?? 0;
  const tier = shiftTier(profile.tier, shift);
  return { model: TIER_MODELS[vendorForProvider(providerType)][tier], effort: shiftEffort(profile.effort, shift) };
}

export function planSmartRun(input: PlanSmartRunInput): SmartPick {
  const { classification, providerType } = input;
  const notes: string[] = [];
  const swappable = input.smartModel && canSwapModel(providerType, input.connectionModel);
  if (input.smartModel && !swappable) notes.push(`connection is pinned to a custom model (${input.connectionModel}), so it's kept`);
  const pick = pickForSize(classification.complexity, providerType);
  return {
    classification,
    model: swappable ? pick.model : undefined,
    effort: input.smartEffort ? pick.effort : undefined,
    notes,
  };
}

/** What a team member mostly does, judged from its name and instructions. */
export type MemberRole = "planning" | "review" | "execution" | "light";

const PLANNING_ROLE = /\b(plan(ner|ning)?|architect|design(er)?|lead|strateg|research(er)?|analy[sz](t|e|is)|spec)/;
const REVIEW_ROLE = /\b(review(er)?|qa|critic|audit(or)?|verif(y|ier)|tester|validat)/;
const LIGHT_ROLE = /\b(summar|docs?|documentation|writer|copy|format|changelog|release notes|publish|notif)/;

export function classifyMemberRole(name: string, instructions?: string | null): MemberRole {
  const n = name.toLowerCase();
  // The name is the strongest signal; instructions only break a tie when the name says nothing.
  for (const text of [n, (instructions ?? "").toLowerCase().slice(0, 400)]) {
    if (PLANNING_ROLE.test(text)) return "planning";
    if (REVIEW_ROLE.test(text)) return "review";
    if (LIGHT_ROLE.test(text)) return "light";
  }
  return "execution";
}

/** Model/effort for one team member, or undefined fields where the picker must not override. */
export function pickTeamStage(input: {
  classification: Classification;
  providerType: string;
  memberName: string;
  memberInstructions?: string | null;
  smartModel: boolean;
  smartEffort: boolean;
  connectionModel?: string | null;
}): { role: MemberRole; model?: string; effort?: TaskEffort } {
  const role = classifyMemberRole(input.memberName, input.memberInstructions);
  const { complexity } = input.classification;
  const pick = role === "planning"
    ? pickForSize(complexity, input.providerType, { planner: true })
    : role === "review"
      ? pickForSize(complexity, input.providerType, { tierShift: complexity === "trivial" ? 0 : 1 })
      : role === "light"
        ? pickForSize(complexity, input.providerType, { tierShift: -1 })
        : pickForSize(complexity, input.providerType);
  const swappable = input.smartModel && canSwapModel(input.providerType, input.connectionModel);
  return {
    role,
    model: swappable ? pick.model : undefined,
    effort: input.smartEffort ? pick.effort : undefined,
  };
}

/** One log line describing the decision. */
export function describeSmartPick(pick: SmartPick, actual: { model?: string | null; effort?: string | null } = {}): string {
  const c = pick.classification;
  const model = pick.model ?? actual.model ?? "provider default";
  const effort = pick.effort ?? actual.effort;
  const run = `run with ${model}${pick.model ? " (picked)" : ""}${effort ? ` @ ${effort} effort${pick.effort ? " (picked)" : ""}` : ""}`;
  const why = c.reasons.length ? ` (${c.reasons.join(", ")})` : "";
  const notes = pick.notes.length ? ` — ${pick.notes.join("; ")}` : "";
  return `Smart model picker: ${COMPLEXITY_LABELS[c.complexity].toLowerCase()} task${why} → ${run}${notes}.`;
}

/**
 * The model for small one-shot helpers (suggest a title / budget / context, duplicate check,
 * cron from text, workload estimate): the lightest model of the provider's family. Their answers
 * are a few dozen tokens and don't need the strong tier, which a connection with no pinned model
 * (the CLI's own default) would otherwise use. A connection pinned to a custom model keeps it,
 * since that may be the only model its endpoint serves.
 */
export function lightHelperModel(providerType: string, connectionModel?: string | null): string {
  const pinned = connectionModel?.trim();
  if (pinned && !canSwapModel(providerType, pinned)) return pinned;
  return TIER_MODELS[vendorForProvider(providerType)].light;
}

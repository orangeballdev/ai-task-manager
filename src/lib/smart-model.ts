/**
 * Smart Model & Effort Picker — pure half (unit-tested in __tests__/smart-model.test.ts).
 *
 * When the `smart_model_picker` Setting is on (Settings → AI), the worker works out how
 * hard a task is and runs it on the cheapest model / lowest effort that should still do it
 * well, instead of always running every task on the connection's (usually biggest) model:
 *
 *  1. `classifyTask()` sizes the task up from what we already know — its description and
 *     context, how many repos it touches, the workload, earlier failed attempts, whether it's a
 *     rebase / PR review — with **no model call**, so the triage itself costs zero tokens.
 *  2. `planSmartRun()` turns that into phases. Small tasks run as one phase on a light model.
 *     Bigger ones are split: a short **planning** phase on a stronger model at higher effort
 *     (reads the code, writes a plan, changes nothing), then an **execution** phase on a
 *     cheaper model at lower effort that follows the plan. Most of a run's tokens are spent
 *     executing, so that's where the cheaper model saves the most.
 *  3. `pickTeamStage()` does the same per team member: planners/architects/reviewers get the
 *     stronger tier, implementers the task's tier, and summarising/docs members a lighter one.
 *
 * Anything the user chose explicitly wins: a task with a model set is left alone entirely
 * (no swap, no split), and an explicit effort is kept for every phase. A connection pinned to
 * a model we don't recognise (gateway alias, self-hosted deployment) is left alone too, since
 * swapping in a stock model id there would likely break it.
 */

import { EFFORT_LEVELS, normalizeEffort, type TaskEffort } from "./effort";
import { ANTHROPIC_MODELS, CODEX_MODELS, OPENAI_MODELS } from "./models";

export const SMART_MODEL_PICKER_SETTING = "smart_model_picker";
/** "false" turns off the plan-then-execute split (each task still gets a sized model). */
export const SMART_MODEL_SPLIT_SETTING = "smart_model_split_planning";

/** Missing = off for the picker itself; the split defaults to on once the picker is. */
export function parseSmartModelSettings(picker: string | null | undefined, split: string | null | undefined): {
  enabled: boolean;
  splitPlanning: boolean;
} {
  return { enabled: picker === "true", splitPlanning: split !== "false" };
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
  description?: string | null;
  context?: string | null;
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

// Words that mark small, mechanical changes.
const LIGHT_PATTERNS: RegExp[] = [
  /\btypos?\b/, /\bspelling\b/, /\brename\b/, /\bbump\b/, /\bupgrade (the )?version\b/,
  /\bupdate (the )?(readme|changelog|copy|text|wording|label|docs?)\b/, /\bformat(ting)?\b/,
  /\blint\b/, /\bcomment(s)?\b/, /\bchange (the )?(colou?r|text|label|title|wording)\b/,
  /\bone[- ]liner?\b/, /\bsmall (fix|change|tweak)\b/, /\btweak\b/, /\bremove (unused|dead)\b/,
];

// Words that mark work needing real reasoning: design, many moving parts, hard debugging.
const HEAVY_PATTERNS: RegExp[] = [
  /\barchitect(ure)?\b/, /\bre-?design\b/, /\brefactor\b/, /\bmigrat(e|ion)\b/, /\brewrite\b/,
  /\bsecurity\b/, /\bvulnerab/, /\bconcurren(t|cy)\b/, /\brace condition\b/, /\bperformance\b/,
  /\boptimi[sz]/, /\binvestigat/, /\broot cause\b/, /\bdebug\b/, /\bintermittent\b/, /\bflaky\b/,
  /\bnew feature\b/, /\bimplement\b/, /\bintegrat(e|ion)\b/, /\bscal(e|ing|ability)\b/,
  /\bauth(entication|orization)?\b/, /\bschema\b/, /\bend[- ]to[- ]end\b/, /\bsystem\b/,
  /\bplugin\b/, /\bpipeline\b/, /\balgorithm\b/, /\bwork out\b/, /\bfigure out\b/,
];

/** Workloads whose runs are mostly tool driving / prose rather than deep code reasoning. */
const LIGHT_WORKLOADS = new Set(["general"]);

function countMatches(text: string, patterns: RegExp[]): number {
  return patterns.reduce((n, p) => n + (p.test(text) ? 1 : 0), 0);
}

/**
 * Sizes a task up from what we know before it runs. Deliberately cheap and deterministic: it
 * runs on every pick-up and must never spend tokens or fail.
 */
export function classifyTask(input: ClassifyInput): Classification {
  const reasons: string[] = [];
  if (input.isRebaseOnly) return { complexity: "simple", score: 0, reasons: ["rebase-only run"] };

  const text = [input.title, input.description, input.context].filter(Boolean).join("\n").toLowerCase();
  const words = text.split(/\s+/).filter(Boolean).length;
  let score = 0;

  if (words < 25) { score -= 2; reasons.push("very short brief"); }
  else if (words < 80) { score -= 1; reasons.push("short brief"); }
  else if (words > 600) { score += 3; reasons.push("very long brief"); }
  else if (words > 250) { score += 2; reasons.push("long brief"); }
  else if (words > 150) { score += 1; reasons.push("detailed brief"); }

  // Bullet / numbered lists = several distinct requirements.
  const listItems = (text.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) ?? []).length;
  if (listItems >= 8) { score += 2; reasons.push(`${listItems} listed requirements`); }
  else if (listItems >= 4) { score += 1; reasons.push(`${listItems} listed requirements`); }

  const light = countMatches(text, LIGHT_PATTERNS);
  const heavy = countMatches(text, HEAVY_PATTERNS);
  if (light > 0) { score -= Math.min(2, light); reasons.push("small-change wording"); }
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

  const complexity: TaskComplexity = score <= -2 ? "trivial" : score <= 0 ? "simple" : score <= 3 ? "standard" : "complex";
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
  anthropic: { light: "claude-haiku-5-5", balanced: "claude-sonnet-5-5", strong: "claude-opus-5-5" },
  // Sol is Codex's flagship (and our default), Terra the mid-size, Luna the small/fast one.
  codex: { light: "gpt-5.6-luna", balanced: "gpt-5.6-terra", strong: "gpt-5.6-sol" },
  openai: { light: "gpt-4.1-mini", balanced: "gpt-4.1", strong: "o3" },
};

const KNOWN_MODEL_IDS: Record<ModelVendor, Set<string>> = {
  anthropic: new Set(ANTHROPIC_MODELS.map((m) => m.id)),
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

/** Base model tier and effort for executing a task of each size. */
const EXECUTION_PROFILE: Record<TaskComplexity, { tier: ModelTier; effort: TaskEffort }> = {
  trivial: { tier: "light", effort: "low" },
  simple: { tier: "balanced", effort: "low" },
  standard: { tier: "balanced", effort: "medium" },
  complex: { tier: "balanced", effort: "high" },
};

/** Planning gets the strongest tier; the effort scales with the size of the task. */
const PLANNING_PROFILE: Record<TaskComplexity, { tier: ModelTier; effort: TaskEffort }> = {
  trivial: { tier: "balanced", effort: "low" },
  simple: { tier: "strong", effort: "medium" },
  standard: { tier: "strong", effort: "high" },
  complex: { tier: "strong", effort: "xhigh" },
};

/** Complexities worth a separate planning phase when the split is on. */
const SPLIT_COMPLEXITIES = new Set<TaskComplexity>(["standard", "complex"]);

export type SmartPhaseKind = "plan" | "execute";

export interface SmartPhase {
  kind: SmartPhaseKind;
  /** Undefined = leave the provider's own model (couldn't / shouldn't swap). */
  model?: string;
  effort?: TaskEffort;
}

export interface SmartRunPlan {
  classification: Classification;
  /** One phase (execute) or two (plan → execute). */
  phases: SmartPhase[];
  /** Why the picker left something alone (explicit model, custom connection model, …). */
  notes: string[];
}

export interface PlanSmartRunInput {
  classification: Classification;
  providerType: string;
  /** The task's own model (explicit choice, always wins). */
  taskModel?: string | null;
  /** The task's own effort (explicit choice, always wins). */
  taskEffort?: string | null;
  /** The connection's pinned model (Settings → AI), if any. */
  connectionModel?: string | null;
  splitPlanning: boolean;
  /** Runs where a planning phase makes no sense (team pipelines, rebase, PR review). */
  allowSplit: boolean;
  /** A plan from an earlier attempt already exists in the workspace — don't plan again. */
  hasExistingPlan?: boolean;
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

/** The model/effort to use for one phase of a task of the given size. */
export function pickForPhase(
  complexity: TaskComplexity,
  kind: SmartPhaseKind,
  providerType: string,
  tierShift = 0,
): { model: string; effort: TaskEffort } {
  const profile = (kind === "plan" ? PLANNING_PROFILE : EXECUTION_PROFILE)[complexity];
  const tier = shiftTier(profile.tier, tierShift);
  return { model: TIER_MODELS[vendorForProvider(providerType)][tier], effort: shiftEffort(profile.effort, tierShift) };
}

export function planSmartRun(input: PlanSmartRunInput): SmartRunPlan {
  const { classification, providerType } = input;
  const notes: string[] = [];
  const explicitModel = input.taskModel?.trim() || null;
  const explicitEffort = normalizeEffort(input.taskEffort);
  const swappable = !explicitModel && canSwapModel(providerType, input.connectionModel);
  if (explicitModel) notes.push(`model ${explicitModel} was chosen for this task, so it's kept`);
  else if (!swappable) notes.push(`connection is pinned to a custom model (${input.connectionModel}), so it's kept`);
  if (explicitEffort) notes.push(`effort ${explicitEffort} was chosen for this task, so it's kept`);

  const phase = (kind: SmartPhaseKind): SmartPhase => {
    const pick = pickForPhase(classification.complexity, kind, providerType);
    return {
      kind,
      model: swappable ? pick.model : undefined,
      effort: explicitEffort ?? pick.effort,
    };
  };

  // Splitting only pays off when the two phases can actually use different models.
  const split = input.splitPlanning && input.allowSplit && swappable
    && SPLIT_COMPLEXITIES.has(classification.complexity) && !input.hasExistingPlan;
  if (input.hasExistingPlan && input.allowSplit && swappable) notes.push("reusing the plan from an earlier attempt");
  return { classification, phases: split ? [phase("plan"), phase("execute")] : [phase("execute")], notes };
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
  taskModel?: string | null;
  taskEffort?: string | null;
  connectionModel?: string | null;
}): SmartPhase & { role: MemberRole } {
  const role = classifyMemberRole(input.memberName, input.memberInstructions);
  const { complexity } = input.classification;
  const pick = role === "planning"
    ? pickForPhase(complexity, "plan", input.providerType)
    : role === "review"
      ? pickForPhase(complexity, "execute", input.providerType, complexity === "trivial" ? 0 : 1)
      : role === "light"
        ? pickForPhase(complexity, "execute", input.providerType, -1)
        : pickForPhase(complexity, "execute", input.providerType);
  const swappable = !input.taskModel?.trim() && canSwapModel(input.providerType, input.connectionModel);
  return {
    kind: role === "planning" ? "plan" : "execute",
    role,
    model: swappable ? pick.model : undefined,
    effort: normalizeEffort(input.taskEffort) ?? pick.effort,
  };
}

/** File (workspace root, outside every repo) where the planning phase's plan is kept for resumes. */
export const SMART_PLAN_FILE = ".smart-plan.md";
/** Upper bound on the plan carried into the execution prompt. */
export const SMART_PLAN_MAX_CHARS = 20_000;

/**
 * Fingerprint of what a plan was written for. A follow-up re-queues the task in the same
 * workspace with a new request in its context, and must not inherit the previous plan.
 */
export function smartPlanFingerprint(description: string | null | undefined, context: string | null | undefined): string {
  const text = `${description ?? ""}\u0000${context ?? ""}`;
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

const PLAN_HEADER = /^<!-- smart-plan:([0-9a-f]+) -->\n/;

/** File contents for SMART_PLAN_FILE: the plan, tagged with what it was written for. */
export function serializeSmartPlan(plan: string, fingerprint: string): string {
  return `<!-- smart-plan:${fingerprint} -->\n${plan}`;
}

/** The saved plan, or "" when there is none or it was written for a different request. */
export function readSavedSmartPlan(fileContents: string | null | undefined, fingerprint: string): string {
  const m = fileContents?.match(PLAN_HEADER);
  if (!m || m[1] !== fingerprint) return "";
  return fileContents!.slice(m[0].length);
}

/** Extra system-prompt section for the planning phase. */
export function planningPhasePrompt(): string {
  return [
    "## Planning Phase",
    "This run is split in two to save tokens: you are the **planning** phase. A separate, cheaper model will carry out the work afterwards, following your plan exactly — it will not redo your investigation.",
    "",
    "- Read whatever code, files and docs you need to understand the task. **Do not modify any files, commit, or push** — only investigate.",
    "- Then write a concrete, step-by-step implementation plan as your final answer: the files to change (with paths), what to change in each, any new files, edge cases, and how to verify the result (commands/tests to run).",
    "- Be specific enough that an engineer who hasn't seen the code could follow it without re-investigating. Keep it concise — no code dumps beyond short snippets where precision matters.",
    "- Do not output the task completion marker; the execution phase finishes the task.",
  ].join("\n");
}

/** Extra system-prompt section for the execution phase, carrying the plan forward. */
export function executionPhasePrompt(plan: string): string {
  const trimmed = plan.trim();
  const body = trimmed.length > SMART_PLAN_MAX_CHARS ? `${trimmed.slice(0, SMART_PLAN_MAX_CHARS)}\n\n*(plan truncated)*` : trimmed;
  return [
    "## Implementation Plan",
    "A planning phase has already investigated this task and written the plan below. Follow it to carry out the task — don't repeat the investigation. If a step turns out to be wrong once you're in the code, adapt sensibly and say so in your summary.",
    "",
    body || "(the planning phase produced no plan — work from the task description)",
  ].join("\n");
}

/** One log line describing the decision. */
export function describeSmartPlan(plan: SmartRunPlan, fallbackModel?: string | null): string {
  const c = plan.classification;
  const fmt = (p: SmartPhase) => `${p.model ?? fallbackModel ?? "provider default"}${p.effort ? ` @ ${p.effort} effort` : ""}`;
  const phases = plan.phases.length > 1
    ? `plan with ${fmt(plan.phases[0])}, then execute with ${fmt(plan.phases[1])}`
    : `run with ${fmt(plan.phases[0])}`;
  const why = c.reasons.length ? ` (${c.reasons.join(", ")})` : "";
  const notes = plan.notes.length ? ` — ${plan.notes.join("; ")}` : "";
  return `Smart model picker: ${COMPLEXITY_LABELS[c.complexity].toLowerCase()} task${why} → ${phases}${notes}.`;
}

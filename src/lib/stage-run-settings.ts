/**
 * Which model and effort one team stage runs with — pure, unit-tested in
 * __tests__/stage-run-settings.test.ts; the worker's team pipeline calls it per stage.
 *
 * Model, in order:
 *  1. the task's own pinned model (a model the user chose on the task always wins);
 *  2. the stage's `modelTier`, mapped through the connection running the task
 *     (AIProvider.tierModels, or the built-in suggestion — see effectiveTierModels());
 *     a tier the connection has no mapping for falls back to the default, and says so;
 *  3. the Smart Model Picker's per-role pick, when the task's model is "smart";
 *  4. the connection's (or provider's) default model.
 *
 * Effort, in order: the stage's own `effort` (a level, or "smart" = the picker sizes it for this
 * stage), the task's smart pick, the task's effort, else the provider's own default. The result
 * is then fitted to what the provider/model can take (closest supported level, logged) — the
 * level itself still goes through createProvider(), so the existing effort → provider-setting
 * translation (CLI `--effort`, API `output_config.effort`, Codex `model_reasoning_effort`) is
 * the only mapping there is.
 */

import { EFFORT_LEVELS, SMART_CHOICE, normalizeEffort, type TaskEffort } from "./effort";
import { modelSupportsEffort } from "./models";
import { codexReasoningEffort } from "./providers/codex-exec";
import { MODEL_TIER_LABELS, normalizeModelTier, type StageModelTier, type TierMapSource, type TierModelMap } from "./model-tiers";

export type StageModelSource = "task" | "tier" | "tier-fallback" | "smart" | "default";
export type StageEffortSource = "stage" | "stage-smart" | "smart" | "inherited" | "default";

export interface StageRunSettings {
  /** Model to run the stage with; undefined = the provider's own default. */
  model?: string;
  modelSource: StageModelSource;
  /** The stage's tier, when it has one. */
  modelTier?: StageModelTier;
  /** Effort level to pass to createProvider(); undefined = the provider's own default. */
  effort?: TaskEffort;
  /** The level asked for before fitting it to the provider (differs only when adjusted). */
  requestedEffort?: TaskEffort;
  effortSource: StageEffortSource;
  /** One human-readable line per decision, for the task log and the stage details. */
  modelReason: string;
  effortReason: string;
  /** Fallbacks and adjustments worth flagging (a tier with no mapping, a clamped effort). */
  notes: string[];
}

export interface ResolveStageRunInput {
  providerType: string;
  providerName?: string;
  /** The task's pinned model, already checked to fit this provider ("smart" removed). */
  taskModel?: string;
  /** The connection's own model (Settings → AI), if pinned. */
  connectionModel?: string;
  /** The connection's tier mapping, and where it came from (see effectiveTierModels()). */
  tierModels: TierModelMap;
  tierSource: TierMapSource | null;
  /** The task's effort level ("smart" removed). */
  taskEffort?: TaskEffort;
  member: { effort?: string | null; modelTier?: string | null };
  /** The Smart Model Picker's pick for this stage (only the fields it was asked to pick). */
  smartPick?: { model?: string; effort?: TaskEffort; role?: string } | null;
}

/** Whether the member asks the picker to size its effort. */
export function memberWantsSmartEffort(member: { effort?: string | null }): boolean {
  return member.effort === SMART_CHOICE;
}

/**
 * The closest effort level a provider/model can take. Codex tops out at `high` (its own scale
 * has no `xhigh`/`max`); the OpenAI chat connection takes no effort setting; Claude models
 * from before effort existed ignore it. Returns the level to pass on (undefined = none) and a
 * note when it differs from what was asked.
 */
export function fitEffortToProvider(
  providerType: string,
  model: string | undefined,
  effort: TaskEffort | undefined,
): { effort?: TaskEffort; note?: string } {
  if (!effort) return {};
  if (providerType === "codex-cli") {
    const codex = codexReasoningEffort(effort);
    const level = normalizeEffort(codex);
    if (!level) return { note: `Codex can't take "${effort}" effort — running with its default.` };
    return level === effort ? { effort } : { effort: level, note: `Codex has no "${effort}" effort — using the closest level it supports, "${level}".` };
  }
  if (providerType === "openai") {
    return { note: `OpenAI connections don't take an effort setting — "${effort}" is ignored and the model's default applies.` };
  }
  if (!modelSupportsEffort(model)) {
    return { note: `Model ${model} doesn't take an effort setting — "${effort}" is ignored and the model's default applies.` };
  }
  return { effort };
}

export function resolveStageRun(input: ResolveStageRunInput): StageRunSettings {
  const notes: string[] = [];
  const tier = normalizeModelTier(input.member.modelTier);
  const smart = input.smartPick ?? null;
  const conn = input.providerName ? `connection "${input.providerName}"` : "this connection";
  const fallbackModel = input.connectionModel || undefined;
  const fallbackLabel = fallbackModel ? `${conn}'s default (${fallbackModel})` : `${conn}'s default`;

  // ---- model ----
  let model: string | undefined;
  let modelSource: StageModelSource;
  let modelReason: string;
  if (input.taskModel) {
    model = input.taskModel;
    modelSource = "task";
    modelReason = tier
      ? `pinned on the task (wins over the stage's "${MODEL_TIER_LABELS[tier]}" tier)`
      : "pinned on the task";
  } else if (tier && input.tierModels[tier]) {
    model = input.tierModels[tier];
    modelSource = "tier";
    modelReason = `stage tier "${MODEL_TIER_LABELS[tier]}" → ${input.tierSource === "built-in" ? `built-in ${input.providerType} mapping` : `${conn}'s tier mapping`}`;
  } else if (tier) {
    model = smart?.model ?? fallbackModel;
    modelSource = "tier-fallback";
    modelReason = `stage tier "${MODEL_TIER_LABELS[tier]}" has no mapping on ${conn} — fell back to ${smart?.model ? "the smart pick" : fallbackLabel}`;
    notes.push(`${conn} has no model mapped to the "${MODEL_TIER_LABELS[tier]}" tier; set one in Settings → AI.`);
  } else if (smart?.model) {
    model = smart.model;
    modelSource = "smart";
    modelReason = `smart pick${smart.role ? ` for a ${smart.role} role` : ""}`;
  } else {
    model = fallbackModel;
    modelSource = "default";
    modelReason = `inherited — ${fallbackLabel}`;
  }

  // ---- effort ----
  const stageLevel = normalizeEffort(input.member.effort);
  let requested: TaskEffort | undefined;
  let effortSource: StageEffortSource;
  let effortReason: string;
  if (stageLevel) {
    requested = stageLevel;
    effortSource = "stage";
    effortReason = "stage override";
  } else if (memberWantsSmartEffort(input.member) && smart?.effort) {
    requested = smart.effort;
    effortSource = "stage-smart";
    effortReason = `stage override (smart pick${smart.role ? ` for a ${smart.role} role` : ""})`;
  } else if (smart?.effort) {
    requested = smart.effort;
    effortSource = "smart";
    effortReason = `inherited — task's smart pick${smart.role ? ` for a ${smart.role} role` : ""}`;
  } else if (input.taskEffort) {
    requested = input.taskEffort;
    effortSource = "inherited";
    effortReason = "inherited from the task";
  } else {
    effortSource = "default";
    effortReason = "provider default";
  }
  const fitted = fitEffortToProvider(input.providerType, model, requested);
  if (fitted.note) {
    notes.push(fitted.note);
    effortReason = `${effortReason}; ${fitted.effort ? `adjusted to "${fitted.effort}"` : "not supported, provider default"}`;
  }

  return {
    model,
    modelSource,
    ...(tier && { modelTier: tier }),
    effort: fitted.effort,
    ...(requested && requested !== fitted.effort && { requestedEffort: requested }),
    effortSource,
    modelReason,
    effortReason,
    notes,
  };
}

/** One log line for the stage: what it runs with and why. */
export function describeStageRun(s: StageRunSettings): string {
  const effort = s.effort ? `${s.effort} effort` : "default effort";
  const notes = s.notes.length ? ` Note: ${s.notes.join(" ")}` : "";
  return `Stage runs with model ${s.model ?? "provider default"} (${s.modelReason}) @ ${effort} (${s.effortReason}).${notes}`;
}

/** Sanity check used by tests and callers: effort levels the stage form offers. */
export const STAGE_EFFORT_CHOICES = [...EFFORT_LEVELS, SMART_CHOICE] as const;

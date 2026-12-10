// Applies a saved repo's task defaults (src/lib/repos.ts → resolveRepoDefaults()) to
// the fields a task-creation caller sent. Pure, so every create path — the UI's
// POST /api/tasks, the public POST /api/v1/tasks and MCP create_task (both via
// createTaskFromInput() in src/lib/task-actions.ts) — resolves defaults the same way
// and the rules are unit-tested (src/lib/__tests__/repo-task-defaults.test.ts).
//
// The one rule: a field the caller left out (`undefined`) gets the repo default; an
// explicit value — including `null` / `""` / `[]`, which the new-task form sends for
// options the user deliberately cleared — always wins. Two exceptions, kept from the
// original POST /api/tasks behaviour:
// - priority treats `null`/`""` as "unspecified" too;
// - "after task completes" and the provider are each one choice spread over several
//   fields, so setting any one of them counts as making the whole choice.
//
// Not resolved here: the per-repo clone branch (resolveRepoBranches()), the workload
// (resolveTaskWorkload()), whether a default team still exists (existingTeamId()) and
// the repo's default context, which is never copied onto the task — the prompt builder
// injects it at run time (buildRepoContextSection() in src/lib/prompt-builder.ts).
import { normalizePriority } from "@/lib/priority";
import { normalizeEffortChoice } from "@/lib/effort";
import { gitFieldsForMode, type RepoTaskDefaults } from "@/lib/repos";
import type { TaskPriority } from "@/lib/priority";
import type { TaskEffortChoice } from "@/lib/effort";

export interface RepoDefaultableFields {
  priority?: string | null;
  effort?: string | null;
  model?: string | null;
  labels?: string[] | null;
  tokenBudget?: number | string | null;
  costBudget?: number | string | null;
  createValidationTask?: boolean | null;
  allowSubtasks?: boolean | null;
  pushToMain?: boolean | null;
  createPR?: boolean | null;
  targetBranch?: string | null;
  aiProviderId?: string | null;
  useSmartProvider?: boolean | null;
  teamId?: string | null;
}

export interface ResolvedTaskDefaults {
  priority: TaskPriority;
  effort: TaskEffortChoice | null;
  model: string | null;
  /** JSON-encoded label list, or null for none (the Task.labels column format). */
  labels: string | null;
  tokenBudget: number | null;
  costBudget: number | null;
  createValidationTask: boolean;
  allowSubtasks: boolean;
  pushToMain: boolean;
  createPR: boolean;
  targetBranch: string | null;
  aiProviderId: string | null;
  useSmartProvider: boolean;
  /**
   * The team to use. When it came from the repo default (`teamFromDefault`), the
   * caller should still check it exists — a team deleted after being saved as a
   * default is dropped rather than failing the insert (existingTeamId()).
   */
  teamId: string | null;
  teamFromDefault: boolean;
}

function fromCaller<T>(value: T | undefined, repoDefault: T | undefined): T | undefined {
  return value === undefined ? repoDefault : value;
}

function positiveNumber(v: unknown): number | null {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : null;
}

export function applyRepoTaskDefaults(input: RepoDefaultableFields, defaults: RepoTaskDefaults): ResolvedTaskDefaults {
  const priority = input.priority !== undefined && input.priority !== null && input.priority !== ""
    ? normalizePriority(input.priority)
    : normalizePriority(defaults.defaultPriority);

  const labels = fromCaller<string[] | null>(input.labels, defaults.defaultLabels);
  const cleanLabels = Array.isArray(labels) ? labels.map((l) => String(l).trim()).filter(Boolean) : [];

  const model = fromCaller<string | null>(input.model, defaults.defaultModel);

  const gitChosen = input.pushToMain !== undefined || input.createPR !== undefined || input.targetBranch !== undefined;
  const git = !gitChosen && defaults.defaultGitMode
    ? gitFieldsForMode(defaults.defaultGitMode, defaults.defaultTargetBranch)
    : {
      pushToMain: Boolean(input.pushToMain),
      createPR: Boolean(input.createPR),
      targetBranch: (typeof input.targetBranch === "string" && input.targetBranch.trim()) || null,
    };

  const providerChosen = input.aiProviderId !== undefined || input.useSmartProvider !== undefined;
  const useSmartProvider = Boolean(providerChosen ? input.useSmartProvider : defaults.defaultUseSmartProvider);
  const aiProviderId = useSmartProvider
    ? null
    : ((providerChosen ? input.aiProviderId : defaults.defaultAiProviderId) || null);

  const teamFromDefault = input.teamId === undefined;
  const teamId = teamFromDefault ? (defaults.defaultTeamId || null) : (input.teamId || null);

  return {
    priority,
    effort: normalizeEffortChoice(fromCaller<string | null>(input.effort, defaults.defaultEffort)),
    model: (typeof model === "string" && model.trim()) || null,
    labels: cleanLabels.length > 0 ? JSON.stringify(cleanLabels) : null,
    tokenBudget: positiveNumber(fromCaller<number | string | null>(input.tokenBudget, defaults.defaultTokenBudget)),
    costBudget: positiveNumber(fromCaller<number | string | null>(input.costBudget, defaults.defaultCostBudget)),
    createValidationTask: Boolean(fromCaller(input.createValidationTask, defaults.defaultCreateValidationTask)),
    allowSubtasks: Boolean(fromCaller(input.allowSubtasks, defaults.defaultAllowSubtasks)),
    ...git,
    aiProviderId,
    useSmartProvider,
    teamId,
    teamFromDefault,
  };
}

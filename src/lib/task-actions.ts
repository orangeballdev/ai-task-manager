// Task mutations shared by more than one entry point.
//
// The public REST API (src/app/api/v1/*), the internal UI routes and the MCP server
// (src/lib/mcp/tools.ts) all create, start, cancel, message and request changes on
// tasks. Each of those used to be written inline in a route; they live here so the MCP
// tools behave exactly like the buttons and endpoints they mirror. Every function
// returns a result object instead of an HTTP response so each caller can shape its own
// error envelope.
import { resolveConnectorsForNewTask } from "@/lib/connectors/defaults-runtime";
import { activeConnectors, parseConnectorsInput, serializeConnectors } from "@/lib/connectors/registry";
import { recordTaskReview } from "./task-evaluation";
import { recordAgentFeedback } from "./agent-self-review-store";
import { triggerMemoryExtraction } from "./repo-memory-runtime";
import { triggerPreferenceLearning } from "./user-preferences-runtime";
import { triggerFeedbackSignal } from "./rule-suggestions-runtime";
import { triggerVoiceLearning } from "./voice-runtime";
import { isExplicitPreferenceStatement } from "./user-preferences";
import { buildFollowUpContext } from "./follow-up-context";
import { latestRunStart } from "./run-history-runtime";
import { prisma } from "@/lib/db";
import { immediateRequestMessage, isDependencyFinished, waitsCleared } from "@/lib/immediate-start";
import { normalizePriority } from "@/lib/priority";
import { revalidateThrottledProviders } from "@/lib/provider-throttle";
import { serializeToolAccess } from "@/lib/agent-tools";
import { normalizeOutputType } from "@/lib/output-type";
import { resolveRepoDefaults } from "@/lib/repos";
import { copyTaskRepo, type AgentBranches } from "@/lib/task-branches";
import { agentBranches, resolveBranchesForTask } from "@/lib/task-branches-store";
import { applyRepoTaskDefaults } from "@/lib/repo-task-defaults";
import { existingTeamId } from "@/lib/teams";
import { AWAITING_APPROVAL_STATUS, addressFollowUpToMember, approveStage, liveMessageBlocker, parseTeamProgress, requestStageRestartByName, requestStageRevision, serializeTeamProgress } from "@/lib/team-progress";
import { applyFileReviews, fileChangesContext, parseFileReviews, resumeStageForChanges, type FileReviewInput } from "@/lib/file-review";
import { readStoredManifest } from "@/lib/output-manifest";
import { planReviewDecision } from "@/lib/review-only";
import { resolveRunFlagById, resolveTaskRunFlags, type RunFlagResolution } from "@/lib/run-flags-store";
import {
  REVIEW_ONLY_CHANGES_REFUSAL,
  REVIEW_ONLY_RUN_REFUSAL,
  parseReviewMetadata,
  planReviewOnlyCreate,
} from "@/lib/review-only";
import type { Task, TaskRepo } from "@/generated/prisma/client";
import { templateWorkloadFields, validateWorkloadTask, type ValidatedWorkloadTask } from "@/lib/workloads";
import { loadWorkloadContext } from "@/lib/workload-settings";
import { parseToolRequestState, type ToolRequestState } from "@/lib/agent-packages";
import { approveToolRequest } from "@/lib/tool-request-approval";
import { MAX_RULE_NOTE_CHARS, alwaysAllowTarget, decisionWord, evaluateRules, outcomeAfterDecision } from "@/lib/approval-rules";
import { createApprovalRule, deleteApprovalRule, loadRulesForTask, toPublicRequest, type ApprovalRequestRow, type PublicApprovalRequest } from "@/lib/approval-rules-store";
import { SMART_CHOICE } from "@/lib/effort";
import { changedFollowUpSettings, describeFollowUpSettings, followUpSettingsData, type FollowUpSettings, type FollowUpSettingsData } from "@/lib/follow-up-settings";
import { modelFitsProvider } from "@/lib/slack-provider";
import { copyAttachmentsToWorkspace, describeMessageAttachments, mergeMessageAttachments, type MessageAttachment } from "@/lib/attachments";
import { cleanWorkspacesInBackground, getWorkspacePath } from "@/lib/workspace";
import { deleteTaskRows } from "@/lib/task-delete-store";
import { deleteOutputRows, planTaskOutputDeletion, releaseTaskResourcesInBackground, resourcesOfTasks } from "@/lib/task-cleanup-store";

export type ActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): { ok: false; status: number; code: string; message: string } {
  return { ok: false, status, code, message };
}

const FINISHED_STATUSES = new Set(["completed", "no_changes", "failed", "killed", "timedout"]);


export interface WorkloadFieldsInput {
  workload?: unknown;
  outputType?: unknown;
  workloadOptions?: unknown;
  storageInputs?: unknown;
  storageOutput?: unknown;
}

/**
 * The one workload check every create path runs (POST /api/tasks, POST /api/v1/tasks, MCP
 * create_task, webhooks, inbound email, Slack, recurring templates): resolves an omitted
 * workload (the repos' `defaultWorkload`, else inferred from outputType/repos so existing
 * clients keep today's behaviour), rejects disabled plugins with "Enable it in Settings →
 * Workloads", and validates output type, repos, plugin fields, storage and team against
 * the plugin via the pure validateWorkloadTask(). Errors name the field.
 */
export async function resolveTaskWorkload(
  input: WorkloadFieldsInput & {
    repoCount: number;
    repoDefaultWorkload?: string;
    teamId?: string | null;
    reviewOnly?: boolean;
    /** Set on updates: the task's current workload (a disabled plugin doesn't block editing it). */
    existingWorkload?: string | null;
  },
): Promise<ActionResult<ValidatedWorkloadTask>> {
  const team = input.teamId
    ? await prisma.team.findUnique({ where: { id: input.teamId }, select: { id: true, workload: true } })
    : null;
  const ctx = await loadWorkloadContext(prisma, input.existingWorkload);
  const workload = input.workload === undefined || input.workload === null || input.workload === ""
    ? (input.repoDefaultWorkload ?? input.workload)
    : input.workload;
  const v = validateWorkloadTask(
    {
      workload,
      outputType: input.outputType,
      repoCount: input.repoCount,
      workloadOptions: input.workloadOptions,
      storageInputs: input.storageInputs,
      storageOutput: input.storageOutput,
      team: team ? { id: team.id, workload: team.workload ?? null } : null,
      reviewOnly: input.reviewOnly,
    },
    ctx,
  );
  if (!v.ok) return fail(400, "invalid_request", v.message);
  return { ok: true, value: v.value };
}

/** The Task columns a validated workload writes. */
export function workloadColumns(v: ValidatedWorkloadTask) {
  return {
    workload: v.workload,
    outputType: v.outputType,
    workloadOptions: v.workloadOptions,
    storageInputs: v.storageInputs,
    storageOutput: v.storageOutput,
  };
}

export interface CreateTaskInput extends WorkloadFieldsInput {
  /** The account creating it (session, API key or webhook owner); its SSH keys clone the repos. */
  createdByUserId?: string | null;
  title?: string;
  description?: string;
  context?: string;
  repos?: { alias?: string; url?: string; branch?: string }[];
  outputType?: string;
  priority?: string;
  effort?: string;
  model?: string | null;
  labels?: string[];
  pushToMain?: boolean;
  createPR?: boolean;
  targetBranch?: string;
  tokenBudget?: number;
  costBudget?: number;
  autoStart?: boolean;
  toolAccess?: Record<string, boolean>;
  /**
   * Connector types the task may use (e.g. ["gmail","notion"]). Omitted = the saved
   * repo's / workload's default; [] or null = none. See src/lib/connectors/registry.ts.
   */
  connectors?: unknown;
  allowSubtasks?: boolean;
  /** Spawn a follow-up validation task once this one completes. Omit for the repo default. */
  createValidationTask?: boolean;
  /** Not on the public REST contract; used by MCP. */
  dependsOnTaskId?: string;
  /** Omitted = the repo's default team; null/"" = no team. */
  teamId?: string | null;
  scheduledFor?: Date;
  /** Pin a provider connection. Not on the public REST contract; used by MCP. */
  aiProviderId?: string | null;
  /** Let the Smart Provider Picker choose. Not on the public REST contract; used by MCP. */
  useSmartProvider?: boolean;
  /**
   * Creates a recurring template instead of a one-off task: the worker spawns a run
   * each time the schedule fires. Not on the public REST contract; used by MCP.
   * Must already be validated (see validateCron() in src/lib/mcp/task-update.ts).
   */
  cronExpression?: string;
  /** Cap on the template's cron-triggered runs; null/undefined = unlimited. */
  maxRuns?: number | null;
  /**
   * Create a review-only ticket: it goes straight to In Review and never runs an
   * agent (see src/lib/review-only.ts). Repos and run options don't apply.
   */
  reviewOnly?: boolean;
  /** Review metadata { repo?, branch?, commits?, prUrl? } — validated by parseReviewMetadata(). */
  reviewMetadata?: unknown;
  /** Private notes (not shown to an agent). */
  notes?: string;
  /**
   * The Agent that owns the task (its cycle runs and the tasks they create, or a task assigned
   * to it through create_task / POST /api/v1/tasks). Must exist. Its spend counts toward the
   * agent's budgets and its outcome can wake the agent.
   */
  agentId?: string | null;
}

/**
 * Creates a task the way POST /api/v1/tasks does: validates, applies the saved-repo
 * defaults to every field the caller left out (applyRepoTaskDefaults(): priority,
 * effort, budgets, provider/model, labels, validation task, subtasks, team;
 * resolveTaskBranches(): branch per repo and "after task completes" mode, where the settings of
 * the agent it belongs to come before the saved repo's), and appends it to the end
 * of the queue. Shared by POST /api/v1/tasks, MCP create_task and every task an agent gets.
 */
export async function createTaskFromInput(input: CreateTaskInput): Promise<ActionResult<Task & { repos: TaskRepo[] }>> {
  const {
    title, description, context, repos = [], outputType, priority, effort, model, labels,
    pushToMain, createPR, targetBranch, tokenBudget, costBudget, autoStart = true,
    toolAccess, allowSubtasks, createValidationTask, dependsOnTaskId, teamId, scheduledFor,
    aiProviderId, useSmartProvider, cronExpression, maxRuns, reviewOnly, reviewMetadata, notes,
  } = input;
  const recurring = Boolean(cronExpression?.trim());

  if (!description || !description.trim()) {
    return fail(400, "invalid_request", "'description' is required.");
  }

  const meta = parseReviewMetadata(reviewMetadata);
  if (!meta.ok) return fail(400, "invalid_request", meta.message);
  if (reviewOnly) return createReviewOnlyTask(input);
  if (Object.keys(meta.columns).length) {
    return fail(400, "invalid_request", "'reviewMetadata' only applies to review-only tasks. Pass reviewOnly: true.");
  }

  const cleanRepos = (Array.isArray(repos) ? repos : []).filter((r) => r?.url);
  const repoDefaults = await resolveRepoDefaults(cleanRepos.map((r) => r.url));
  const wl = await resolveTaskWorkload({
    workload: input.workload,
    outputType: outputType === undefined || outputType === null || outputType === "" ? undefined : normalizeOutputType(outputType),
    workloadOptions: input.workloadOptions,
    storageInputs: input.storageInputs,
    storageOutput: input.storageOutput,
    repoCount: cleanRepos.length,
    repoDefaultWorkload: repoDefaults.defaultWorkload,
    teamId: teamId || null,
  });
  if (!wl.ok) {
    // Keep the long-standing message for the classic "repository output without repos" case.
    if (/Git repositor/.test(wl.message) && (input.workload === undefined || input.workload === "coding")) {
      return fail(400, "invalid_request", "At least one repo (`repos: [{ alias, url }]`) is required unless `outputType` is 'file', 'design' or 'result'.");
    }
    return wl;
  }

  if (dependsOnTaskId) {
    const dep = await prisma.task.findUnique({ where: { id: dependsOnTaskId }, select: { id: true } });
    if (!dep) return fail(404, "not_found", `No task found with id '${dependsOnTaskId}' (dependsOnTaskId).`);
  }
  if (teamId) {
    const team = await prisma.team.findUnique({ where: { id: teamId }, select: { id: true } });
    if (!team) return fail(404, "not_found", `No team found with id '${teamId}'.`);
  }
  // An agent's task that names no connectors gets the agent's (e.g. an accepted agent proposal).
  let agentConnectors: string[] | undefined;
  let agentSettings: AgentBranches | null = null;
  if (input.agentId) {
    const agent = await prisma.agent.findUnique({ where: { id: input.agentId }, select: { id: true, name: true, connectors: true, repos: true } });
    if (!agent) return fail(404, "not_found", `No agent found with id '${input.agentId}' (agentId).`);
    agentConnectors = activeConnectors(agent.connectors);
    agentSettings = agentBranches(agent);
  }
  if (aiProviderId) {
    const providerError = await checkProviderUsable(aiProviderId);
    if (providerError) return providerError;
  }
  if (recurring && scheduledFor) {
    return fail(400, "invalid_request", "A recurring task runs on its cron schedule; 'scheduledFor' can't be combined with it.");
  }

  // Saved-repo defaults (Repositories page) for every field the caller left out —
  // the same applyRepoTaskDefaults() POST /api/tasks uses, so MCP create_task and
  // POST /api/v1/tasks inherit priority, effort, budgets, provider/model, labels,
  // validation task, subtasks and team. The base branch per repo and the "after task
  // completes" mode go through resolveTaskBranches(), which also knows the settings of the
  // agent the task belongs to: the task's own value, else the agent's, else the saved repo's.
  const branches = await resolveBranchesForTask({
    repos: cleanRepos,
    choice: { pushToMain, createPR, targetBranch },
    agent: agentSettings,
  });
  const d = applyRepoTaskDefaults(
    { priority, effort, model, labels, tokenBudget, costBudget, createValidationTask, allowSubtasks,
      ...branches.git, aiProviderId, useSmartProvider, teamId },
    repoDefaults,
  );
  // Connectors: the task's own choice, else its agent's, else the workload default. Saved repos
  // have no connector default.
  const conn = await resolveConnectorsForNewTask(input.connectors !== undefined ? input.connectors : agentConnectors, wl.value.workload);
  if (!conn.ok) return fail(400, "invalid_request", conn.message);
  // A default team deleted since it was saved is dropped (the task runs as a single agent).
  const resolvedTeamId = d.teamFromDefault ? await existingTeamId(d.teamId) : d.teamId;

  const maxPos = await prisma.task.aggregate({ _max: { position: true } });
  const position = (maxPos._max.position ?? -1) + 1;

  const task = await prisma.task.create({
    data: {
      createdByUserId: input.createdByUserId ?? null,
      agentId: input.agentId ?? null,
      title: (title?.trim() || description.trim().slice(0, 80)),
      description: description.trim(),
      context: context?.trim() || null,
      position,
      priority: d.priority,
      effort: d.effort,
      toolAccess: serializeToolAccess(toolAccess),
      connectors: conn.value,
      allowSubtasks: d.allowSubtasks,
      createValidationTask: d.createValidationTask,
      ...workloadColumns(wl.value),
      pushToMain: d.pushToMain,
      targetBranch: d.targetBranch,
      createPR: d.createPR,
      tokenBudget: d.tokenBudget,
      costBudget: d.costBudget,
      model: d.model,
      labels: d.labels,
      notes: notes?.trim() ? notes : null,
      dependsOnTaskId: dependsOnTaskId || null,
      teamId: resolvedTeamId,
      scheduledFor: scheduledFor ?? null,
      aiProviderId: d.aiProviderId,
      useSmartProvider: d.useSmartProvider,
      // A recurring template never runs itself; the worker spawns an instance each
      // time the cron fires, so `autoStart` means "schedule active" for one.
      isRecurringTemplate: recurring,
      cronExpression: recurring ? cronExpression!.trim() : null,
      maxRuns: recurring ? (maxRuns ?? null) : null,
      // `autoStart: false` creates the task "parked" — isEnabled=false keeps the worker
      // from ever picking it up until it's started explicitly. Default is true so a
      // single create call behaves like every other task-creation path.
      isEnabled: Boolean(autoStart),
      repos: {
        create: branches.repos.map((r) => ({
          alias: r.alias?.trim() || (r.url!.split("/").pop()?.replace(/\.git$/, "") || "repo"),
          url: r.url!.trim(),
          branch: r.branch,
          branchAgent: r.branchAgent,
          targetBranchAgent: r.targetBranchAgent,
        })),
      },
    },
    include: { repos: true },
  });

  return { ok: true, value: task };
}

/**
 * A review-only ticket: straight into In Review, never picked up by the worker.
 * Validation and columns come from the pure planReviewOnlyCreate() (unit-tested).
 */
async function createReviewOnlyTask(input: CreateTaskInput): Promise<ActionResult<Task & { repos: TaskRepo[] }>> {
  const plan = planReviewOnlyCreate(input);
  if (!plan.ok) return fail(400, "invalid_request", plan.message);

  const maxPos = await prisma.task.aggregate({ _max: { position: true } });
  const task = await prisma.task.create({
    data: {
      ...plan.data,
      createdByUserId: input.createdByUserId ?? null,
      position: (maxPos._max.position ?? -1) + 1,
      priority: normalizePriority(input.priority),
    },
    include: { repos: true },
  });
  return { ok: true, value: task };
}

/**
 * Why a task can't be pinned to this provider connection, or null when it can.
 * Disabled connections are never used by anything (see CLAUDE.md), so pinning one
 * would only look like a choice.
 */
export async function checkProviderUsable(id: string): Promise<{ ok: false; status: number; code: string; message: string } | null> {
  const provider = await prisma.aIProvider.findUnique({ where: { id }, select: { name: true, isEnabled: true } });
  if (!provider) return fail(404, "not_found", `No provider found with id '${id}'. Use list_providers to see them.`);
  if (!provider.isEnabled) {
    return fail(400, "invalid_request", `Provider '${provider.name}' is disabled, so it would never run the task. Enable it in Settings → AI, or pick another.`);
  }
  return null;
}

type TaskWithRepos = Task & { repos: TaskRepo[] };

/** The most runs one "Run now" request may create (the UI's run-count box). */
export const MAX_RUNS_PER_REQUEST = 50;

/** What a run copies from its recurring template (a Task row with its repos). */
export type RunTemplate = Pick<
  Task,
  | "id" | "title" | "description" | "context" | "provider" | "model" | "pushToMain" | "targetBranch" | "createPR"
  | "aiProviderId" | "useSmartProvider" | "contextFiles" | "priority" | "effort" | "toolAccess" | "connectors"
  | "allowSubtasks" | "workload" | "outputType" | "workloadOptions" | "storageInputs" | "storageOutput"
> & { repos: Pick<TaskRepo, "alias" | "url" | "branch" | "branchAgent" | "targetBranchAgent">[] };

/**
 * The columns of one run of a recurring template. Every path that spawns a run — the
 * worker's cron, "Run now", start_task / POST /api/v1/tasks/[id]/start — writes exactly
 * these, so a manual run behaves like a scheduled one: same instructions, repos, provider,
 * reference files, priority, effort, tools and workload. Pure (unit-tested).
 */
export function templateRunData(t: RunTemplate, position: number) {
  return {
    title: t.title,
    description: t.description,
    context: t.context,
    provider: t.provider,
    model: t.model,
    pushToMain: t.pushToMain,
    targetBranch: t.targetBranch,
    createPR: t.createPR,
    aiProviderId: t.aiProviderId || null,
    useSmartProvider: Boolean(t.useSmartProvider),
    contextFiles: t.contextFiles ?? null,
    priority: t.priority,
    effort: t.effort ?? null,
    toolAccess: t.toolAccess ?? null,
    connectors: t.connectors ?? null,
    allowSubtasks: Boolean(t.allowSubtasks),
    position,
    recurringTemplateId: t.id,
    ...templateWorkloadFields(t),
    repos: { create: t.repos.map((r) => copyTaskRepo(r)) },
  };
}

/**
 * Creates `count` runs (1–50) of a recurring template, queued as pending at the end of the
 * board. This only creates runs: it never touches the template, so a paused schedule stays
 * paused and `lastScheduledAt`, the next scheduled time, `runCount` and `maxRuns` are left
 * alone. The worker's cron updates those itself after calling this (a scheduled run counts;
 * a manual one doesn't).
 */
export async function createRunsFromTemplate(
  template: RunTemplate,
  count = 1,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any = prisma,
): Promise<TaskWithRepos[]> {
  const n = Math.max(1, Math.min(Math.floor(Number.isFinite(count) ? count : 1), MAX_RUNS_PER_REQUEST));
  const maxPos = await db.task.aggregate({ _max: { position: true } });
  let pos = (maxPos._max.position ?? -1) + 1;
  const runs: TaskWithRepos[] = [];
  for (let i = 0; i < n; i++) {
    runs.push(await db.task.create({ data: templateRunData(template, pos++), include: { repos: true } }));
  }
  return runs;
}

/** Same as the "Run now" button (POST /api/tasks/[id]/run-now): runs of the template with this id. */
export async function runTemplateNow(id: string, count = 1): Promise<ActionResult<{ template: TaskWithRepos; runs: TaskWithRepos[] }>> {
  const template = await prisma.task.findUnique({ where: { id }, include: { repos: true } });
  if (!template || !template.isRecurringTemplate) return fail(404, "not_found", "Recurring template not found");
  const runs = await createRunsFromTemplate(template, count);
  return { ok: true, value: { template, runs } };
}

/** Whether startTask(id) would create a task: `id` is a recurring template (webhook guardrails count it). */
export async function startCreatesRun(id: unknown): Promise<boolean> {
  if (typeof id !== "string" || !id) return false;
  const t = await prisma.task.findUnique({ where: { id }, select: { isRecurringTemplate: true } });
  return Boolean(t?.isRecurringTemplate);
}

export interface StartedTask {
  /** The task that was queued: the task itself, or the new run when `id` was a recurring template. */
  task: TaskWithRepos;
  /** Set when `id` was a recurring template: the schedule `task` is a new run of. */
  template: { id: string; title: string } | null;
}

export interface StartTaskOptions {
  /** Runs only for a template, before anything is written — MCP's agent-run restriction on creating tasks. */
  beforeCreatingRun?: (template: Task) => Promise<void>;
  /**
   * "Start immediately": the next run skips the queue and every start limit, once. It never skips
   * a safeguard — see src/lib/immediate-start.ts.
   */
  immediate?: boolean;
  /**
   * With `immediate`: carry on from a failed, stopped or timed-out run's work instead of starting
   * over, as the task page's Retry does. The buttons set it; the API starts the way it always has.
   */
  continueWork?: boolean;
}

/**
 * Start a task. A normal task is re-queued as pending + enabled, clearing a schedule or
 * retry backoff so the worker picks it up on its next poll. A recurring template is never
 * run itself: like "Run now", one new run of it is created and queued (each call creates
 * another), and the template's schedule, enabled state and run count are left alone.
 *
 * With `immediate` the run also skips the queue and the start limits, but tasks waiting for an
 * approval, an unfinished dependency or an agent's budget are refused.
 */
export async function startTask(id: string, options: StartTaskOptions = {}): Promise<ActionResult<StartedTask>> {
  const task = await prisma.task.findUnique({ where: { id }, include: { repos: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  if (task.isRecurringTemplate) {
    await options.beforeCreatingRun?.(task);
    if (options.immediate) {
      const blocked = await immediateStartBlocker(task);
      if (blocked) return blocked;
    }
    const [run] = await createRunsFromTemplate(task, 1);
    const template = { id: task.id, title: task.title };
    return { ok: true, value: { task: options.immediate ? await markImmediate(run) : run, template } };
  }
  if (task.status === "running") return fail(409, "already_running", "Task is already running.");
  if (task.reviewOnly) return fail(409, "review_only", REVIEW_ONLY_RUN_REFUSAL);
  if (options.immediate) return startTaskImmediately(task, Boolean(options.continueWork));

  const updated = await prisma.task.update({
    where: { id },
    data: { isEnabled: true, status: "pending", nextRetryAt: null, scheduledFor: null, startImmediatelyAt: null },
    include: { repos: true },
  });
  return { ok: true, value: { task: updated, template: null } };
}

/** The safeguards an immediate start is refused for, rather than queueing a run that would skip or sit behind them. */
async function immediateStartBlocker(task: Task): Promise<ReturnType<typeof fail> | null> {
  if (task.status === AWAITING_APPROVAL_STATUS) {
    return fail(409, "awaiting_approval", "This task is waiting for an approval. Decide that first, then it carries on by itself.");
  }
  if (task.dependsOnTaskId) {
    const dependency = await prisma.task.findUnique({ where: { id: task.dependsOnTaskId }, select: { id: true, title: true, status: true } });
    if (dependency && !isDependencyFinished(dependency.status)) {
      return fail(409, "dependency_unfinished", `This task can't start yet: it depends on "${dependency.title}" (${dependency.id}), which hasn't finished (${dependency.status}).`);
    }
  }
  if (task.agentId) {
    // An agent over its budget has its queued tasks parked (blockAgent()); this mustn't run one before that happens.
    const agent = await prisma.agent.findUnique({ where: { id: task.agentId } });
    if (agent) {
      const [{ agentSpend }, { budgetBlockReason, budgetsOf }] = await Promise.all([import("./agents-store"), import("./agents")]);
      const reason = budgetBlockReason(budgetsOf(agent), await agentSpend(agent.id));
      if (reason) return fail(409, "budget_exceeded", `${agent.name} can't run a task: ${reason} Raise the budget to continue.`);
    }
  }
  return null;
}

/** Marks a queued task for an immediate start, unless a worker has already claimed it. */
async function markImmediate(task: TaskWithRepos): Promise<TaskWithRepos> {
  const marked = await prisma.task.updateMany({ where: { id: task.id, status: "pending" }, data: { startImmediatelyAt: new Date() } });
  if (marked.count > 0) await prisma.taskLog.create({ data: { taskId: task.id, content: immediateRequestMessage([]), level: "system" } });
  return (await prisma.task.findUnique({ where: { id: task.id }, include: { repos: true } })) ?? task;
}

async function startTaskImmediately(task: TaskWithRepos, continueWork: boolean): Promise<ActionResult<StartedTask>> {
  const blocked = await immediateStartBlocker(task);
  if (blocked) return blocked;
  // A provider flagged as rate limited may have recovered since; one that hasn't still holds the task.
  await revalidateThrottledProviders().catch(() => {});

  const now = new Date();
  const waits = waitsCleared(task, now);
  // Asked twice: it's already first in line.
  if (task.startImmediatelyAt && task.status === "pending" && waits.length === 0) return { ok: true, value: { task, template: null } };
  const interrupted = task.status === "failed" || task.status === "killed" || task.status === "timedout";
  // Conditional on the state read above, so a double click or a worker's claim in between can't
  // put the task back in the queue.
  const queued = await prisma.task.updateMany({
    where: { id: task.id, status: task.status, startImmediatelyAt: task.startImmediatelyAt },
    data: {
      isEnabled: true, status: "pending", nextRetryAt: null, scheduledFor: null, startImmediatelyAt: now,
      ...(continueWork && interrupted && task.retryCount === 0 ? { retryCount: 1 } : {}),
    },
  });
  if (queued.count > 0) {
    await prisma.taskLog.create({ data: { taskId: task.id, content: immediateRequestMessage(waits), level: "system" } });
  }
  const current = await prisma.task.findUnique({ where: { id: task.id }, include: { repos: true } });
  if (!current) return fail(404, "not_found", `No task found with id '${task.id}'.`);
  // Not queued by this call: fine if it's already marked (asked twice), otherwise something else got there first.
  if (queued.count === 0 && !current.startImmediatelyAt) {
    return current.status === "running"
      ? fail(409, "already_running", "Task is already running.")
      : fail(409, "invalid_state", "The task changed while it was being started. Try again.");
  }
  return { ok: true, value: { task: current, template: null } };
}

/** Same as the "Kill Task" button: the worker stops the agent once it sees `killed`. */
export async function killTask(id: string, reason = "Task killed by user."): Promise<ActionResult<null>> {
  const task = await prisma.task.findUnique({ where: { id } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  if (task.status === "completed" || task.status === "no_changes" || task.status === "failed" || task.status === "killed") {
    return fail(400, "already_finished", "Task is already finished");
  }
  await prisma.$transaction([
    prisma.task.update({ where: { id }, data: { status: "killed", startImmediatelyAt: null } }),
    prisma.taskLog.create({ data: { taskId: id, content: reason, level: "system" } }),
    // Approval requests waiting on this task have nothing left to decide.
    prisma.approvalRequest.updateMany({ where: { taskId: id, status: "pending" }, data: { status: "cancelled", decidedAt: new Date(), decidedVia: "Task cancelled" } }),
  ]);
  return { ok: true, value: null };
}

export interface DeleteTaskOptions {
  /** Also delete the task's output files in Files (protected ones are kept either way). */
  deleteOutputs?: boolean;
  /**
   * Delete even while the agent is running. The UI's Delete button allows it; the public API
   * and MCP refuse with 409 `task_running` so a script can't pull a task out from under the
   * worker — cancel it first.
   */
  allowRunning?: boolean;
}

/**
 * Same as the Delete button (DELETE /api/tasks/[id]): removes the task, its logs and its
 * workspace, and the uploads/attachments no other task uses. Its output files in Files are
 * kept (labelled "Task deleted") unless `deleteOutputs` is set. Recurring runs of a deleted
 * template and tasks that depended on it are kept, just unlinked.
 */
export async function deleteTask(id: string, options: DeleteTaskOptions = {}): Promise<ActionResult<{ id: string; title: string }>> {
  const task = await prisma.task.findUnique({ where: { id }, select: { id: true, title: true, status: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  if (task.status === "running" && !options.allowRunning) {
    return fail(409, "task_running", "Task is running. Cancel it first, then delete it.");
  }

  const resources = await resourcesOfTasks(prisma, { id });
  if (options.deleteOutputs) await deleteOutputRows(prisma, await planTaskOutputDeletion(prisma, [id]));
  await deleteTaskRows(prisma, [id]);
  // Uploaded inputs and image attachments no other task uses.
  releaseTaskResourcesInBackground(prisma, resources);
  // Don't block on removing the on-disk clone — it can take minutes for big repos.
  cleanWorkspacesInBackground([id]);
  return { ok: true, value: { id: task.id, title: task.title } };
}

export type MessageOutcome =
  /** Injected into the running agent session. */
  | { mode: "sent"; messageId: string }
  /** Task is paused/throttled — folded into its context for the resume. */
  | { mode: "queued" }
  /** Task had finished — re-queued with the message as its new instructions. */
  | { mode: "requeued" };

/**
 * The task-detail chat box. What happens depends on the task's state:
 * running → delivered to the live session; paused/throttled → appended to the context
 * used when it resumes; finished → the message becomes a follow-up run.
 *
 * On a team task `member` (a TeamMember id or name) addresses one member: a live message
 * waits until that member's stage runs, held instructions are labelled for them, and a
 * follow-up re-runs the team from that member onward (earlier members' work is kept —
 * see addressFollowUpToMember()). Without it a follow-up re-runs the whole team.
 */
export async function sendTaskMessage(
  id: string,
  content: string,
  options: { member?: string | null; attachments?: MessageAttachment[]; settings?: FollowUpSettings | null } = {},
): Promise<ActionResult<MessageOutcome>> {
  const files = options.attachments ?? [];
  const typed = content?.trim() ?? "";
  if (!typed && files.length === 0) return fail(400, "invalid_request", "content is required");

  const task = await prisma.task.findUnique({
    where: { id },
    include: { team: { include: { members: { orderBy: { position: "asc" }, select: { id: true, name: true, requiresApproval: true } } } } },
  });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  // A standing style preference stated in a message ("from now on keep summaries short") is
  // learned in the background; ordinary messages cost nothing (regex gate, no model call).
  if (typed && isExplicitPreferenceStatement(typed)) triggerPreferenceLearning({ kind: "chat_statement", text: typed }, { taskId: id });

  const members: { id: string; name: string; requiresApproval: boolean }[] = task.team?.members ?? [];
  const wanted = options.member?.trim();
  let member: { id: string; name: string } | null = null;
  if (wanted) {
    if (members.length === 0) return fail(400, "invalid_request", "This task doesn't run as a team, so a message can't be addressed to a member.");
    member = members.find((m) => m.id === wanted) ?? members.find((m) => m.name.trim().toLowerCase() === wanted.toLowerCase()) ?? null;
    if (!member) {
      return fail(400, "invalid_request", `No member '${wanted}' on team "${task.team!.name}". Members: ${members.map((m) => m.name).join(", ")}.`);
    }
  }
  // Run settings (provider / model / effort) sent with the message: only a follow-up to a
  // finished task can change them — a running or held task is mid-run on its current ones.
  let settingsData: FollowUpSettingsData = {};
  let providerChosen = false;
  let settingsLog: string | null = null;
  if (options.settings) {
    if (!FINISHED_STATUSES.has(task.status)) {
      return fail(409, "invalid_state", "Provider, model and effort can only be changed with a follow-up to a finished task.");
    }
    const parsed = followUpSettingsData(options.settings);
    if (!parsed.ok) return fail(400, "invalid_request", parsed.error);
    providerChosen = parsed.data.aiProviderId !== undefined;
    settingsData = changedFollowUpSettings(
      { aiProviderId: task.aiProviderId, useSmartProvider: task.useSmartProvider, model: task.model, effort: task.effort },
      parsed.data,
    );
    // The connection the follow-up will be pinned to, once the change applies.
    const smart = settingsData.useSmartProvider ?? task.useSmartProvider;
    const pinnedId = smart ? null : (settingsData.aiProviderId !== undefined ? settingsData.aiProviderId : task.aiProviderId);
    let providerName: string | null = null;
    if (pinnedId) {
      if (settingsData.aiProviderId) {
        const unusable = await checkProviderUsable(pinnedId);
        if (unusable) return unusable;
      }
      const provider = await prisma.aIProvider.findUnique({ where: { id: pinnedId }, select: { name: true, type: true } });
      providerName = provider?.name ?? null;
      const model = settingsData.model !== undefined ? settingsData.model : task.model;
      if (provider && model && model !== SMART_CHOICE && !modelFitsProvider(model, provider.type)) {
        return fail(400, "invalid_request", `Provider '${provider.name}' (${provider.type}) can't run model '${model}'. Pick a model it offers, or the provider default.`);
      }
    }
    settingsLog = describeFollowUpSettings(settingsData, providerName);
  }
  // Files sent with the message join the task's attachments (the worker copies every
  // attachment into the workspace when a run starts); the message itself names them so
  // the agent knows which ones are new. A file-only message gets a stock prompt.
  let text = typed || "See the attached file(s).";
  let attachmentsData: { attachments: string } | Record<string, never> = {};
  let addedFiles: MessageAttachment[] = [];
  if (files.length > 0) {
    const merged = mergeMessageAttachments(task.attachments, files);
    addedFiles = merged.added;
    if (addedFiles.length > 0) {
      attachmentsData = { attachments: JSON.stringify(merged.all) };
      text = `${text}\n\n${describeMessageAttachments(addedFiles, task.attachmentsFolder)}`;
    }
  }
  const logText = member ? `To ${member.name}: ${text}` : text;

  if (task.status === "running") {
    if (member) {
      const blocker = liveMessageBlocker(parseTeamProgress(task.teamProgress), members, member.id);
      if (blocker) return fail(409, "invalid_state", blocker);
    }
    if (addedFiles.length > 0) {
      // The run already copied its attachments, so the new files go into the live
      // workspace now (the app and worker share the workspaces volume).
      await prisma.task.update({ where: { id }, data: attachmentsData });
      const copied = copyAttachmentsToWorkspace(addedFiles, getWorkspacePath(id), task.attachmentsFolder);
      for (const miss of copied.missing) {
        await prisma.taskLog.create({ data: { taskId: id, content: `Attached file "${miss.name}" could not be copied into the workspace: ${miss.reason}.`, level: "error" } });
      }
    }
    const message = await prisma.taskMessage.create({ data: { taskId: id, content: text, memberId: member?.id ?? null } });
    // Log immediately so the message shows up right away in the live log/chat
    // view via SSE — don't wait for the worker to pick it up via getNextMessage().
    // The Claude CLI provider writes it into the live session over stdin within a
    // couple of seconds; the API providers add it between tool turns. Either way a
    // message that arrives as the agent finishes is still handed to it before the
    // run ends. Codex can't take live input; the worker says so in the log (see
    // settleUndeliveredMessages() in src/worker/index.ts).
    await prisma.taskLog.create({ data: { taskId: id, content: logText, level: "user" } });
    return { ok: true, value: { mode: "sent", messageId: message.id } };
  }

  if (task.status === "paused" || task.status === "throttled" || task.status === AWAITING_APPROVAL_STATUS) {
    // The task isn't running (the worker isn't attached to a live process for it),
    // so there's nothing to inject a message into right now. Instead, fold the
    // extra instructions into the task's context so they're included the next
    // time the worker builds the resume prompt — which happens automatically
    // once the rate limit / throttle window lifts (see nextRetryAt). Leave
    // status and nextRetryAt untouched so the existing auto-resume keeps working.
    const updatedContext = [
      task.context,
      member
        ? `### Additional instructions for the "${member.name}" member (added while task was ${task.status})\n${text}`
        : `### Additional instructions (added while task was ${task.status})\n${text}`,
    ].filter(Boolean).join("\n\n");
    await prisma.task.update({ where: { id }, data: { context: updatedContext, ...attachmentsData } });
    await prisma.taskLog.create({ data: { taskId: id, content: logText, level: "user" } });
    return { ok: true, value: { mode: "queued" } };
  }

  if (task.reviewOnly) return fail(409, "review_only", REVIEW_ONLY_RUN_REFUSAL);

  if (FINISHED_STATUSES.has(task.status)) {
    // Team tasks: addressed to a member → the next run picks up at that member, in the
    // same workspace (retryCount bumped, as for an approval decision). Otherwise the
    // whole team runs again from the first member — the recorded progress is cleared so
    // an old approval doesn't make the follow-up skip ahead.
    const teamData: Record<string, unknown> = {};
    if (members.length > 0) {
      const addressed = member ? addressFollowUpToMember(parseTeamProgress(task.teamProgress), members, member.id, text) : null;
      if (addressed && !addressed.ok) return fail(409, "invalid_state", addressed.reason);
      if (addressed?.ok && addressed.progress) {
        teamData.teamProgress = serializeTeamProgress(addressed.progress);
        teamData.retryCount = { increment: 1 };
      } else {
        teamData.teamProgress = null;
      }
    }
    // What the run being followed up ended with (its last agent message), kept in the
    // history beside the request so the next run can talk back through earlier results.
    const runStart = await latestRunStart(prisma, id);
    const previousResult = await prisma.taskLog.findFirst({
      where: { taskId: id, level: "info", ...(runStart ? { createdAt: { gte: runStart } } : {}) },
      orderBy: { createdAt: "desc" },
      select: { content: true },
    });
    // Compact history (original task + the last few requests, each trimmed) rather than
    // nesting the whole chain into the context on every round trip — see follow-up-context.ts.
    await prisma.task.update({
      where: { id },
      data: {
        ...teamData,
        ...attachmentsData,
        ...settingsData,
        // A provider picked with the follow-up is the user's choice — a pin, even when it's
        // the same connection the worker had moved the task to.
        ...(providerChosen ? { autoAssignedProviderId: null } : {}),
        description: text,
        context: buildFollowUpContext(task.description, task.context, previousResult?.content),
        agentSessionId: null,
        agentSessionDir: null,
        status: "pending",
        // The follow-up is new work: take the card out of In Review / Done so it goes
        // back to To Do (In Progress once running), and is reviewed afresh when done.
        reviewStatus: null,
        nextRetryAt: null,
        prSummary: null,
      },
    });
    // The reply answers whatever the finished run flagged, so its flag is dealt with.
    await resolveTaskRunFlags(prisma, id, "Replied to the task");
    await prisma.taskLog.create({ data: { taskId: id, content: logText, level: "user" } });
    if (settingsLog) await prisma.taskLog.create({ data: { taskId: id, content: settingsLog, level: "system" } });
    return { ok: true, value: { mode: "requeued" } };
  }

  return fail(409, "invalid_state", "task is not in a state that accepts messages");
}

/**
 * "Request changes": re-runs the task with the change as its new description,
 * continuing on the same branch (and PR) so the change lands as new commits on top
 * of the existing work instead of starting over.
 */
export async function requestTaskChanges(id: string, description: string): Promise<ActionResult<Task & { repos: TaskRepo[] }>> {
  const text = description?.trim();
  if (!text) return fail(400, "invalid_request", "description is required");

  const task = await prisma.task.findUnique({ where: { id }, include: { repos: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  if (task.reviewOnly) return fail(409, "review_only", REVIEW_ONLY_CHANGES_REFUSAL);

  // Tasks with a branch (the normal git-repo flow) continue on that same branch so the
  // change lands as new commits on top of the existing work/PR. Tasks with no branch —
  // e.g. file-output tasks, which never push one — just get a fresh run of the same task
  // with the change folded in; any previously produced output is still on disk in the
  // task's workspace for the agent to build on.
  const contextParts = task.branchName
    ? [
        `Change request continuing on the existing branch \`${task.branchName}\`.`,
        `## Original Task Description`,
        task.description,
      ]
    : [
        `Change request for a follow-up run of this task (no existing branch/PR to continue on).`,
        `## Original Task Description`,
        task.description,
      ];
  if (task.context) contextParts.push(`## Original Context`, task.context);

  const updated = await prisma.task.update({
    where: { id },
    data: {
      description: text,
      context: contextParts.join("\n\n"),
      agentSessionId: null,
      agentSessionDir: null,
      status: "pending",
      reviewStatus: null,
      // Increment (never reset to 0) so the worker treats this as a resume:
      // retryCount > 0 makes it reuse the existing on-disk clone / re-clone the
      // agent's own branch instead of re-cloning fresh from the base branch and
      // force-pushing over the work that's already been done (see rebase-branch
      // route, which follows the same pattern).
      retryCount: { increment: 1 },
      nextRetryAt: null,
      changeRequestCount: { increment: 1 },
    },
    include: { repos: true },
  });
  await resolveTaskRunFlags(prisma, id, "Requested changes");
  recordTaskReview(id, "changes_requested");
  // The owning agent sees the comment in its next cycle and its weekly self-review (never blocks).
  void recordAgentFeedback(id, "changes_requested", "user", text);
  // Repo memory: review feedback is the strongest signal (background, never blocks).
  triggerMemoryExtraction(id, { kind: "changes_requested", feedback: text, previous: { title: task.title, prSummary: task.prSummary } });
  // User preferences: only the style part of the feedback (commit/PR/summary format, tone)
  // is learned; code feedback is dropped before any model call.
  triggerPreferenceLearning({ kind: "review_feedback", text }, { taskId: id });
  // Rule suggestions: repeated feedback becomes a suggested permanent rule (keyword grouping;
  // a model runs only when a group crosses the threshold).
  triggerFeedbackSignal(id, text);
  // Voice: on a task that wrote external communication, feedback about how it sounds becomes a
  // proposed rule for the Voice skill (Inbox, approved before it's saved).
  triggerVoiceLearning(id, text);
  return { ok: true, value: updated };
}

export type ReviewDecision = "approve" | "request_changes" | "reopen";

/**
 * A whole-task review decision (MCP review_task, the Inbox): `approve` marks it reviewed and
 * moves it to Done (it doesn't merge a PR), `reopen` moves a Done task back to In Review — both
 * append `feedback` to the notes, labelled with `via` — and `request_changes` re-runs it with
 * `feedback` as the new instructions (requestTaskChanges()).
 */
export async function reviewTask(
  id: string,
  decision: ReviewDecision,
  feedback?: string | null,
  via = "API",
): Promise<ActionResult<Task & { repos: TaskRepo[] }>> {
  const task = await prisma.task.findUnique({ where: { id }, include: { repos: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  const plan = planReviewDecision(task, decision);
  if (plan.kind === "error") return fail(409, "invalid_state", plan.message);
  const text = feedback?.trim() || null;
  if (plan.kind === "request_changes") {
    if (!text) return fail(400, "invalid_request", "Feedback is required to request changes. It becomes the agent's instructions.");
    return requestTaskChanges(id, text);
  }
  const note = text ? `[${decision === "approve" ? "Approved" : "Reopened"} via ${via}] ${text}` : null;
  // Marking a flagged run done deals with its flag (src/lib/run-flags.ts).
  if (plan.reviewStatus === "done") await resolveTaskRunFlags(prisma, id, `Marked done via ${via}`);
  const updated = await prisma.task.update({
    where: { id },
    data: {
      reviewStatus: plan.reviewStatus,
      ...(note && { notes: [task.notes, note].filter(Boolean).join("\n\n") }),
    },
    include: { repos: true },
  });
  if (decision === "approve" && task.reviewStatus !== "done") {
    recordTaskReview(id, "approved");
    void recordAgentFeedback(id, "approved", "user", text);
    triggerMemoryExtraction(id, { kind: "approved", feedback: text ?? undefined });
    if (text) triggerPreferenceLearning({ kind: "review_feedback", text }, { taskId: id });
  }
  return { ok: true, value: updated };
}

/**
 * Close a flagged run's Inbox item (run_flag): `dealt_with` ("Mark as dealt with") or `dismissed`.
 * Clears the task's flagLevel, so a no_changes run moves on to Done; a run with changes stays in
 * In Review for its own review. Nothing else happens — it doesn't approve, re-run or start anything.
 */
export async function resolveRunFlag(
  id: string,
  resolution: RunFlagResolution,
  opts: { via?: string | null; note?: string | null } = {},
): Promise<ActionResult<{ id: string; taskId: string; status: string }>> {
  const r = await resolveRunFlagById(prisma, id, resolution, opts);
  if (!r) return fail(404, "not_found", `No flagged run found with id '${id}'.`);
  if (r.alreadyClosed) return fail(409, "already_decided", `This flag was already ${r.flag.status === "dismissed" ? "dismissed" : "dealt with"}.`);
  if (opts.note?.trim()) {
    const task = await prisma.task.findUnique({ where: { id: r.flag.taskId }, select: { notes: true } });
    const line = `[Flag ${resolution === "dismissed" ? "dismissed" : "dealt with"} via ${opts.via ?? "Inbox"}] ${opts.note.trim()}`;
    await prisma.task.update({ where: { id: r.flag.taskId }, data: { notes: [task?.notes, line].filter(Boolean).join("\n\n") } }).catch(() => {});
  }
  return { ok: true, value: { id: r.flag.id, taskId: r.flag.taskId, status: r.flag.status } };
}

export type TeamApprovalDecision = "approve" | "revise";

/**
 * Decide on a team stage that is waiting for manual approval (a member with
 * "Require approval" ticked on the Teams page). `approve` lets the pipeline continue
 * with the next member — `feedback` is optional and handed to that member as notes;
 * `revise` re-runs the same member with `feedback` (required) and its previous output.
 * Either way the task is re-queued; retryCount is bumped so the worker reuses the
 * existing workspace and picks up from the recorded progress (see planTeamResume()).
 */
export async function decideTeamApproval(
  id: string,
  decision: TeamApprovalDecision,
  feedback?: string | null,
): Promise<ActionResult<{ stage: string; decision: TeamApprovalDecision }>> {
  if (decision !== "approve" && decision !== "revise") {
    return fail(400, "invalid_request", "decision must be \"approve\" or \"revise\"");
  }
  const task = await prisma.task.findUnique({ where: { id }, select: { id: true, status: true, teamProgress: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  if (task.status !== AWAITING_APPROVAL_STATUS) {
    return fail(409, "invalid_state", "Task is not waiting for approval.");
  }
  const progress = parseTeamProgress(task.teamProgress);
  if (!progress) return fail(409, "invalid_state", "Task has no recorded team progress to approve.");

  const now = new Date();
  const text = feedback?.trim() || null;
  const decided = decision === "approve"
    ? approveStage(progress, now, text)
    : text
      ? requestStageRevision(progress, text)
      : null;
  if (!decided) {
    if (decision === "revise" && !text) return fail(400, "invalid_request", "Describe the changes you want (feedback is required to request a revision).");
    return fail(409, "invalid_state", "No team stage is waiting for approval.");
  }
  const stage = decided.progress.stages[decided.index].name;
  const logLine = decision === "approve"
    ? `Approved the "${stage}" stage. The team pipeline will continue.${text ? `\n\nNotes: ${text}` : ""}`
    : `Requested changes to the "${stage}" stage. It will run again with this feedback:\n\n${text}`;

  // Only move the task if it is still waiting — guards against two decisions racing.
  const updated = await prisma.task.updateMany({
    where: { id, status: AWAITING_APPROVAL_STATUS },
    data: {
      status: "pending",
      isEnabled: true,
      nextRetryAt: null,
      retryCount: { increment: 1 },
      teamProgress: serializeTeamProgress(decided.progress),
    },
  });
  if (updated.count === 0) return fail(409, "invalid_state", "Task is no longer waiting for approval.");
  await prisma.taskLog.create({ data: { taskId: id, content: logLine, level: "user", member: stage } });
  return { ok: true, value: { stage, decision } };
}

export type ToolRequestDecision = "approve" | "deny";

/**
 * The user's answer to an agent's tool request (src/lib/agent-packages.ts). Approve (also
 * "Retry" after a failed download) queues every item for download — components exactly as if
 * clicked in Settings → Plugins, packages/files in the `agent_packages` Setting — and leaves
 * the task waiting: the worker re-queues it once everything is installed. Deny re-queues it at
 * once, and the agent is told to carry on without.
 */
export async function decideToolRequest(
  id: string,
  decision: ToolRequestDecision,
  note?: string | null,
): Promise<ActionResult<{ status: ToolRequestState["status"] }>> {
  if (decision !== "approve" && decision !== "deny") {
    return fail(400, "invalid_request", "decision must be \"approve\" or \"deny\"");
  }
  const task = await prisma.task.findUnique({ where: { id }, select: { id: true, status: true, toolRequest: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  const state = parseToolRequestState(task.toolRequest);
  if (task.status !== AWAITING_APPROVAL_STATUS || !state || !["pending", "failed", "installing"].includes(state.status)) {
    return fail(409, "invalid_state", "Task has no tool request waiting for a decision.");
  }
  const now = new Date();
  const text = note?.trim().slice(0, 2000) || undefined;

  if (decision === "deny") {
    const next: ToolRequestState = { ...state, status: "denied", decidedAt: now.toISOString(), note: text, error: undefined };
    const updated = await prisma.task.updateMany({
      where: { id, status: AWAITING_APPROVAL_STATUS },
      data: { status: "pending", isEnabled: true, nextRetryAt: null, retryCount: { increment: 1 }, toolRequest: JSON.stringify(next) },
    });
    if (updated.count === 0) return fail(409, "invalid_state", "Task is no longer waiting for approval.");
    await prisma.taskLog.create({ data: { taskId: id, content: `Declined the tool request. The task carries on without it.${text ? `\n\nNote: ${text}` : ""}`, level: "user" } });
    return { ok: true, value: { status: "denied" } };
  }

  const approved = await approveToolRequest(prisma, id, state, text, now);
  if (!approved.ok) return fail(409, "invalid_state", approved.message);
  await prisma.taskLog.create({ data: { taskId: id, content: `Approved the tool request. Downloading now; the task carries on once everything is installed.${text ? `\n\nNote: ${text}` : ""}`, level: "user" } });
  return { ok: true, value: { status: "installing" } };
}

export type ApprovalDecision = "approve" | "reject";

export interface ApprovalDecisionContext {
  userId?: string | null;
  /** Where it was decided, for the audit log ("Inbox", "Task page", "API · key", "MCP · token"). */
  via?: string;
  /**
   * With "approve" on a call to an external tool: also add a rule that allows that tool from now
   * on. Only the signed-in app's routes set it; the API and MCP have their own rule endpoints.
   */
  alwaysAllow?: boolean;
}

/**
 * The rule behind "Always allow this tool": the exact tool, for the request's agent (every task
 * when it has none). Returns the new rule's id, or null when the rules already allow it. Refused
 * when a rule that names the tool would still ask, so the button never claims more than it did.
 */
async function allowToolOfRequest(row: ApprovalRequestRow, userId: string | null): Promise<ActionResult<{ tool: string; ruleId: string | null }>> {
  const target = alwaysAllowTarget(row);
  if (!target) return fail(400, "invalid_request", "Only a call to an external tool can be always allowed.");
  const { tool, scope, agentId } = target;
  const rules = await loadRulesForTask({ agentId });
  const asks = (list: Parameters<typeof evaluateRules>[0]) => evaluateRules(list, { agentId }, { action: "external_tool", tool, readOnly: false }).required;
  if (!asks(rules)) return { ok: true, value: { tool, ruleId: null } };
  const rule = { scope, agentId, action: "external_tool", effect: "allow" };
  if (asks([...rules, { ...rule, id: "new", config: { tools: [tool] }, enabled: true }])) {
    return fail(409, "rule_conflict", `Another rule asks for ${tool} by name, so it would keep asking. Change that rule under Settings → Rules & Permissions, or approve just this call.`);
  }
  const note = `Added with "Always allow this tool" on "${row.taskTitle}"`.slice(0, MAX_RULE_NOTE_CHARS);
  const created = await createApprovalRule({ scope, ...(agentId ? { agentId } : {}), action: "external_tool", effect: "allow", config: { tools: [tool] }, note }, userId);
  return created.ok ? { ok: true, value: { tool, ruleId: created.value.id } } : created;
}

/**
 * Decide one approval request a rule raised (src/lib/approval-rules.ts): the Inbox's
 * rule_approval items, the task page, POST /api/v1/approval-requests/{id}/decide and MCP
 * decide_approval_request. The decision is recorded on the request (the audit log). Once the
 * task has nothing else pending it re-queues — the next run is told the outcome (and an
 * approved push only pushes) — except that a rejected cost gate cancels the task.
 */
export async function decideApprovalRequest(
  id: string,
  decision: ApprovalDecision,
  note?: string | null,
  ctx: ApprovalDecisionContext = {},
): Promise<ActionResult<{ request: PublicApprovalRequest; outcome: "waiting" | "queued" | "cancelled" | "recorded" }>> {
  if (decision !== "approve" && decision !== "reject") return fail(400, "invalid_request", "decision must be \"approve\" or \"reject\"");
  const existing = await prisma.approvalRequest.findUnique({ where: { id } });
  if (!existing) return fail(404, "not_found", `No approval request found with id '${id}'.`);
  if (existing.status !== "pending") return fail(409, "invalid_state", `This request was already ${existing.status}.`);
  if (ctx.alwaysAllow && decision !== "approve") return fail(400, "invalid_request", "'alwaysAllow' only goes with \"approve\".");
  // The rule first: if it can't be added, nothing is decided.
  const allowed = ctx.alwaysAllow ? await allowToolOfRequest(existing as ApprovalRequestRow, ctx.userId ?? null) : null;
  if (allowed && !allowed.ok) return allowed;
  const text = note?.trim().slice(0, 4000) || null;
  const status = decision === "approve" ? "approved" : "rejected";
  const now = new Date();
  const updated = await prisma.approvalRequest.updateMany({
    where: { id, status: "pending" },
    data: { status, decisionNote: text, decidedAt: now, decidedByUserId: ctx.userId ?? null, decidedVia: ctx.via ?? null },
  });
  if (updated.count === 0) {
    if (allowed?.value.ruleId) await deleteApprovalRule(allowed.value.ruleId);
    return fail(409, "invalid_state", "This request was decided meanwhile.");
  }
  const row = (await prisma.approvalRequest.findUnique({ where: { id } })) as ApprovalRequestRow;

  const task = await prisma.task.findUnique({ where: { id: row.taskId }, select: { id: true, status: true } });
  if (task) {
    await prisma.taskLog.create({
      data: { taskId: task.id, content: `${decisionWord(status)}: ${row.title}${ctx.via ? ` (${ctx.via})` : ""}${allowed ? `\n\n${allowed.value.tool} is always allowed from now on.` : ""}${text ? `\n\nNote: ${text}` : ""}`, level: "user" },
    });
  }
  if (!task || task.status !== AWAITING_APPROVAL_STATUS) {
    return { ok: true, value: { request: toPublicRequest(row), outcome: "recorded" } };
  }

  const pending = await prisma.approvalRequest.findMany({ where: { taskId: task.id, status: "pending" } });
  const outcome = outcomeAfterDecision([row, ...pending]);
  if (outcome.kind === "wait") return { ok: true, value: { request: toPublicRequest(row), outcome: "waiting" } };
  if (outcome.kind === "cancel") {
    await prisma.$transaction([
      prisma.task.updateMany({ where: { id: task.id, status: AWAITING_APPROVAL_STATUS }, data: { status: "killed", startImmediatelyAt: null } }),
      prisma.approvalRequest.updateMany({ where: { taskId: task.id, status: "pending" }, data: { status: "cancelled", decidedAt: now, decidedVia: "Task cancelled" } }),
      prisma.taskLog.create({ data: { taskId: task.id, content: outcome.reason, level: "system" } }),
    ]);
    return { ok: true, value: { request: toPublicRequest(row), outcome: "cancelled" } };
  }
  const requeued = await prisma.task.updateMany({
    where: { id: task.id, status: AWAITING_APPROVAL_STATUS },
    data: { status: "pending", isEnabled: true, nextRetryAt: null, ...(outcome.bumpRetry ? { retryCount: { increment: 1 } } : {}) },
  });
  if (requeued.count > 0) {
    await prisma.taskLog.create({ data: { taskId: task.id, content: "Every approval is decided. The task is queued to carry on.", level: "system" } });
  }
  return { ok: true, value: { request: toPublicRequest(row), outcome: requeued.count > 0 ? "queued" : "recorded" } };
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  context?: string | null;
  priority?: string;
  labels?: string[] | null;
  notes?: string | null;
  /** Connector types the task may use; [] or null = none. Takes effect from the next run. */
  connectors?: unknown;
  /** Review-only tasks: { repo?, branch?, commits?, prUrl? } — only the keys passed change. */
  reviewMetadata?: unknown;
}

/**
 * The public API's PATCH /api/v1/tasks/[id]: edits the ticket fields every task has
 * (title, description, context, priority, labels, notes) and, on a review-only task,
 * its review metadata. Run settings stay with the UI's edit form and MCP update_task.
 */
export async function updateTaskFromInput(id: string, input: UpdateTaskInput): Promise<ActionResult<Task & { repos: TaskRepo[] }>> {
  const task = await prisma.task.findUnique({ where: { id }, select: { id: true, status: true, reviewOnly: true, description: true } });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);

  const meta = parseReviewMetadata(input.reviewMetadata);
  if (!meta.ok) return fail(400, "invalid_request", meta.message);
  if (Object.keys(meta.columns).length && !task.reviewOnly) {
    return fail(400, "invalid_request", "'reviewMetadata' only applies to review-only tasks.");
  }
  if (task.status === "running" && (input.description !== undefined || input.context !== undefined)) {
    return fail(409, "invalid_state", "The task is running, so its description and context can't change. The agent already read them.");
  }
  if (input.description !== undefined && (typeof input.description !== "string" || !input.description.trim())) {
    return fail(400, "invalid_request", "'description' can't be empty.");
  }
  if (input.labels !== undefined && input.labels !== null && (!Array.isArray(input.labels) || !input.labels.every((l) => typeof l === "string"))) {
    return fail(400, "invalid_request", "'labels' must be an array of strings.");
  }

  const data: Record<string, unknown> = { ...meta.columns };
  if (input.connectors !== undefined) {
    const parsed = parseConnectorsInput(input.connectors);
    if (!parsed.ok) return fail(400, "invalid_request", parsed.message);
    data.connectors = serializeConnectors(parsed.value);
  }
  if (input.title !== undefined) {
    const t = typeof input.title === "string" ? input.title.trim() : "";
    // Same default as create: an empty title falls back to the description.
    data.title = t || (input.description ?? task.description).trim().slice(0, 80);
  }
  if (input.description !== undefined) data.description = input.description.trim();
  if (input.context !== undefined) data.context = typeof input.context === "string" && input.context.trim() ? input.context.trim() : null;
  if (input.priority !== undefined) data.priority = normalizePriority(input.priority);
  if (input.labels !== undefined) data.labels = input.labels && input.labels.length ? JSON.stringify(input.labels) : null;
  if (input.notes !== undefined) data.notes = typeof input.notes === "string" && input.notes.length ? input.notes : null;
  if (Object.keys(data).length === 0) return fail(400, "invalid_request", "Nothing to update. Pass at least one field to change.");

  const updated = await prisma.task.update({ where: { id }, data, include: { repos: true } });
  return { ok: true, value: updated };
}

/**
 * Per-deliverable review (the Files section's Approve / Request changes per file, MCP
 * `review_task` with `files`). Decisions are stored on Task.fileReviews. Requesting changes
 * on any file re-queues the task in its existing workspace (retryCount bumped, like
 * requestTaskChanges()) with a context section naming the files and the feedback; a team
 * task resumes at the stage that produced the earliest of those files (the manifest's
 * `producedBy`). Approving every deliverable moves the task to Done.
 */
export async function reviewTaskFiles(
  id: string,
  reviews: FileReviewInput[],
): Promise<ActionResult<{ task: Task & { repos: TaskRepo[] }; allApproved: boolean; requeued: boolean; resumeStage: string | null }>> {
  const task = await prisma.task.findUnique({
    where: { id },
    include: { repos: true, team: { include: { members: { orderBy: { position: "asc" } } } } },
  });
  if (!task) return fail(404, "not_found", `No task found with id '${id}'.`);
  if (task.reviewOnly) return fail(409, "review_only", REVIEW_ONLY_CHANGES_REFUSAL);
  if (!FINISHED_STATUSES.has(task.status)) {
    return fail(409, "invalid_state", `The task is ${task.status}; review its files once it has finished.`);
  }
  const result = applyFileReviews(parseFileReviews(task.fileReviews), readStoredManifest(task.outputManifest), reviews, new Date());
  if (!result.ok) return fail(400, "invalid_request", result.message);

  const data: Record<string, unknown> = { fileReviews: JSON.stringify(result.state) };
  let resumeStage: string | null = null;
  const requeue = result.changes.length > 0;
  if (requeue) {
    const section = fileChangesContext(result.changes);
    // Replace an earlier "Requested changes to deliverables" section rather than stacking them.
    const base = (task.context ?? "").replace(/## Requested changes to deliverables[\s\S]*$/, "").trim();
    data.context = base ? `${base}\n\n${section}` : section;
    data.status = "pending";
    data.reviewStatus = null;
    data.retryCount = { increment: 1 };
    data.nextRetryAt = null;
    data.changeRequestCount = { increment: 1 };
    const progress = parseTeamProgress(task.teamProgress);
    const members = task.team?.members ?? [];
    resumeStage = members.length > 0 ? resumeStageForChanges(result.changes, members) : null;
    if (progress && resumeStage) {
      const restarted = requestStageRestartByName(progress, resumeStage, section);
      if (restarted) data.teamProgress = serializeTeamProgress(restarted.progress);
      else resumeStage = null;
    }
  } else if (result.allApproved) {
    data.reviewStatus = "done";
  }
  // Before the update, so the task it returns no longer carries the flag.
  if (requeue || data.reviewStatus === "done") await resolveTaskRunFlags(prisma, id, requeue ? "Requested changes" : "Marked done via file review");
  const updated = await prisma.task.update({ where: { id }, data, include: { repos: true } });
  if (requeue) {
    recordTaskReview(id, "changes_requested");
    void recordAgentFeedback(id, "changes_requested", "user", result.changes.map((c) => c.comment).join("\n"));
    triggerMemoryExtraction(id, { kind: "changes_requested", feedback: fileChangesContext(result.changes), previous: { title: task.title, prSummary: task.prSummary } });
    triggerPreferenceLearning({ kind: "review_feedback", text: result.changes.map((c) => c.comment).join("\n") }, { taskId: id });
    triggerFeedbackSignal(id, result.changes.map((c) => c.comment).join("\n"));
    triggerVoiceLearning(id, result.changes.map((c) => c.comment).join("\n"));
  } else if (result.allApproved && task.reviewStatus !== "done") {
    recordTaskReview(id, "approved");
    void recordAgentFeedback(id, "approved", "user");
    triggerMemoryExtraction(id, { kind: "approved" });
  }
  return { ok: true, value: { task: updated, allApproved: result.allApproved, requeued: requeue, resumeStage } };
}

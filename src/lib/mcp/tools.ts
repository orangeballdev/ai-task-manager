// The MCP server's tools and prompts — the I/O half of src/lib/mcp/protocol.ts.
//
// Read tools let an MCP client (Claude Code, Claude Desktop, Cursor, …) answer
// questions about tasks: list/search them, inspect one in depth (including its logs,
// PR and test plan), read output files, and get board-wide stats. Write tools mirror
// the UI's buttons — create, edit, start, cancel, message, review — and go through the
// same code paths (src/lib/task-actions.ts) so they behave identically.
//
// Deliberately not exposed: deleting tasks, and editing settings/providers/teams.
// Those are irreversible or global, and are one click away in the UI.
import { parseToolRequestState } from "@/lib/agent-packages";
import { buildTeamProgressView, parseTeamProgress } from "@/lib/team-progress";
import { prisma } from "@/lib/db";
import {
  offeredModels,
  PUBLIC_PROVIDER_SELECT,
  publicProvider,
  updateProviderSettings,
  type ProviderUpdateInput,
  type PublicProviderSource,
} from "@/lib/provider-service";
import { agentRunRulesRefusal } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";
import { CONNECTORS_ENABLED, CONNECTOR_TYPES, CONNECTOR_TYPE_IDS, activeConnectors } from "@/lib/connectors/registry";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { publicStorageConnection } from "@/lib/storage";
import { createUpload, SUGGESTED_UPLOAD_CHUNK_BYTES } from "@/lib/local-uploads";
import { uploadCurlScript } from "@/lib/upload-script";
import type { FileReviewInput } from "@/lib/file-review";
import type { Prisma, Task, TaskLog, TaskRepo } from "@/generated/prisma/client";

type TaskWithRepos = Task & { repos: TaskRepo[] };
import { PRIORITY_LEVELS } from "@/lib/priority";
import { EFFORT_LEVELS, SMART_CHOICE } from "@/lib/effort";
import type { FollowUpSettings } from "@/lib/follow-up-settings";
import { REPO_GIT_MODES, gitFieldsForMode, type RepoGitMode } from "@/lib/repos";
import { keepBranchAgents, type BranchAgents } from "@/lib/task-branches";
import { loadAgentBranches, resolveBranchesForTask } from "@/lib/task-branches-store";
import { AGENT_TOOLS } from "@/lib/agent-tools";
import {
  OUTPUT_TYPES,
  SMART_PROVIDER,
  gitModeOfTask,
  nextCronRun,
  parseMaxRunsArg,
  parseProviderArg,
  planTaskEdit,
  validateCron,
  workloadArgSchema,
  type TaskEditPlan,
} from "./task-update";
import { modelFitsProvider } from "@/lib/slack-provider";
import { clearsImmediateStart } from "@/lib/immediate-start";
import { runningOnSameRepos } from "@/lib/immediate-start-store";
import { columnFor } from "@/lib/kanban-column";
import type { Task as AppTask } from "@/lib/types";
import { hasReviewMetadata, readReviewMetadata, reviewSearchClauses } from "@/lib/review-only";
import { listWorkspaceFiles, readWorkspaceFile, MAX_API_FILE_SIZE } from "@/lib/api-v1-files";
import { downloadOffer, shellQuote } from "@/lib/download-links";
import {
  fileDownloadLink,
  getTaskOutputs,
  readSavedOutput,
  summarizeOutputs,
  taskDownloadLink,
  type DownloadSource,
} from "@/lib/download-links-runtime";
import { DOCS_TOPIC_IDS, docsTopicIndex, renderDocsTopic } from "@/lib/docs-content";
import {
  checkProviderUsable,
  createTaskFromInput,
  killTask,
  deleteTask,
  decideTeamApproval,
  decideToolRequest,
  sendTaskMessage,
  startTask,
  reviewTask as reviewTaskAction,
  reviewTaskFiles,
  resolveTaskWorkload,
  workloadColumns,
  type ActionResult,
} from "@/lib/task-actions";
import {
  McpToolError,
  argBoolean,
  argEnum,
  argNumber,
  argString,
  argStringList,
  truncate,
  type McpPromptDefinition,
  type McpServerConfig,
  type McpToolDefinition,
} from "./protocol";
import { SKILL_TOOLS } from "./skill-tools";
import { VOICE_TOOLS } from "./voice-tools";
import { REPO_TOOLS } from "./repo-tools";
import { MEMORY_TOOLS } from "./memory-tools";
import { PREFERENCE_TOOLS } from "./preference-tools";
import { SUGGESTION_TOOLS } from "./suggestion-tools";
import { TASK_PROPOSAL_TOOLS } from "./task-proposal-tools";
import { AGENT_TOOLS as AGENT_MCP_TOOLS } from "./agent-tools";
import { INBOX_TOOLS } from "./inbox-tools";
import { CHAT_TOOLS } from "./chat-tools";
import { RECENT_TOOLS } from "./recent-tools";
import { assertMayCreateTasks, assertNotSelfApproval } from "./self-approval";
import { APPROVAL_TOOLS } from "./approval-tools";
import { sumMemoryStats, taskMemoryStats } from "@/lib/repo-memory";
import { sumPreferenceStats, taskPreferenceStats } from "@/lib/user-preferences";
import { TEAM_TOOLS } from "./team-tools";
import { FILES_TOOLS } from "./files-tools";
import { FILES_WRITE_TOOLS } from "./files-write-tools";

/** Per-request context handed to every tool handler. */
export interface McpToolContext {
  tokenId: string;
  tokenName: string;
  /** This deployment's public origin, e.g. https://tasks.example.com — for absolute links in docs. */
  origin: string;
  /** Settings → Plugins enabled map, so get_docs hides a plugin-gated topic (video/design workflow) while it's off. */
  enabledPlugins?: Record<string, boolean>;
  /**
   * The signed-in account acting through this context. Set by the platform assistant
   * (src/lib/assistant-tools.ts), which runs these same tools for a session user; tasks it
   * creates are owned by (and clone with the SSH keys of) that account. Unset for MCP tokens.
   */
  createdByUserId?: string | null;
  /** How log lines name the caller, e.g. "the assistant". Default: "MCP (<token name>)". */
  via?: string;
  /**
   * The task whose run is calling, when the request authenticated with a per-run MCP token
   * (McpToken.taskId — the worker swaps the user's token for one when a run connects to this
   * app's own server; src/lib/mcp-servers-runtime.ts). Unset for user tokens and the assistant.
   * Drives the agent self-modification guard (src/lib/mcp/agent-tools.ts).
   */
  callerTaskId?: string | null;
  /**
   * The account behind the MCP token (McpToken.createdByUserId: who created it in Settings → MCP
   * or approved the OAuth grant), null when unknown. Set only by /api/mcp, for the chat tools
   * (src/lib/mcp/chat-tools.ts), which act on that account's assistant chats. Kept apart from
   * createdByUserId so tasks created over MCP keep their current ownership.
   */
  tokenUserId?: string | null;
}

type Tool = McpToolDefinition<McpToolContext>;

export const TASK_STATUSES = [
  "pending", "running", "paused", "throttled", "awaiting_approval", "completed", "no_changes", "failed", "killed", "timedout",
] as const;

const BOARD_COLUMNS = ["todo", "in_progress", "in_review", "done"] as const;

/**
 * Workload argument schemas. The `workload` enum is rewritten per request to the plugins
 * enabled in Settings → Plugins (withEnabledWorkloads()), so a disabled plugin doesn't
 * appear in tools/list at all.
 */
const WORKLOAD_SCHEMA = workloadArgSchema(WORKLOAD_PLUGINS);
const WORKLOAD_OPTIONS_SCHEMA = {
  type: "object",
  description:
    "Plugin-specific fields, validated against the workload. " +
    WORKLOAD_PLUGINS.filter((p) => p.fields.length > 0)
      .map((p) => `${p.id}: ${p.fields.map((f) => `${f.key}${"options" in f ? ` (${f.options.map((o) => o.value).join("|")}${f.type === "multiselect" ? ", array" : ""})` : f.type === "number" ? ` (${f.min}-${f.max})` : ""}`).join(", ")}`)
      .join("; ") + ".",
};
const STORAGE_INPUTS_SCHEMA = {
  type: "array",
  description:
    "Input files copied into the agent's input/ folder before it starts. Only for workloads that read storage (general, video). " +
    "Each item is either from a storage connection (see list_storage_connections): { connectionId, keys: [\"path/a.mp4\"] } or " +
    "{ connectionId, prefix: \"shoots/day1/\" }; or files uploaded with create_upload: { local: [{ id, name, size }] } " +
    "(create_upload returns this entry as storageInput).",
  items: {
    type: "object",
    properties: {
      connectionId: { type: "string" },
      keys: { type: "array", items: { type: "string" } },
      prefix: { type: "string" },
      local: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, size: { type: "number" } }, required: ["id", "name", "size"] },
      },
    },
  },
};
const STORAGE_OUTPUT_SCHEMA = {
  type: "object",
  description: "Where output/ is delivered: { mode: \"local\" } (the Files section, default), or { mode: \"remote\" | \"both\", connectionId, prefix? }; prefix supports {taskId}, {date}, {slug} and {version}; without {version}, each version's files go in a v1/, v2/ folder under it.",
  properties: {
    mode: { type: "string", enum: ["local", "remote", "both"] },
    connectionId: { type: "string" },
    prefix: { type: "string" },
  },
  required: ["mode"],
};



/** JSON schema of the review metadata object (create_task / update_task). */
const REVIEW_METADATA_SCHEMA = {
  type: "object",
  description:
    "Review metadata for a reviewOnly task: what to look at. Every field is optional. repo: a saved repo's URL " +
    "(see list_repositories) or any Git URL; branch; commits: one or more commit SHAs (7–40 hex chars, short or full, " +
    "stored as given); prUrl: an http(s) link to the PR. On update_task only the keys you pass change; null, \"\" or [] clears one.",
  properties: {
    repo: { type: ["string", "null"], description: "Git URL, e.g. git@github.com:owner/repo.git or https://github.com/owner/repo." },
    branch: { type: ["string", "null"] },
    commits: { type: ["array", "null"], items: { type: "string" }, description: "Commit SHAs, e.g. [\"65948886\"]." },
    prUrl: { type: ["string", "null"], description: "http(s) URL of the pull request." },
  },
  additionalProperties: false,
};

function unwrap<T>(result: ActionResult<T>): T {
  if (!result.ok) throw new McpToolError(result.message);
  return result.value;
}

function unwrapCheck(error: { message: string } | null): void {
  if (error) throw new McpToolError(error.message);
}

/**
 * Rejects pinning a provider whose vendor can't run the task's model (e.g. a gpt-*
 * model on an Anthropic connection) — the worker would silently drop the model.
 */
async function assertModelFits(model: string | null | undefined, providerId: string, task?: { id: string; title: string }) {
  if (!model) return;
  const provider = await prisma.aIProvider.findUnique({ where: { id: providerId }, select: { name: true, type: true } });
  if (!provider || modelFitsProvider(model, provider.type)) return;
  const which = task ? `Task ${task.id} (${task.title}) uses` : "The";
  throw new McpToolError(
    `${which} model '${model}', which provider '${provider.name}' (${provider.type}) can't run. ` +
      "Pass a model it offers (see list_providers), or model \"\" for its default.",
  );
}

function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function parseDate(value: string | undefined, key: string): Date | undefined {
  if (value === undefined) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new McpToolError(`'${key}' must be an ISO-8601 date/time, e.g. 2026-01-31T09:00:00Z.`);
  return d;
}

function boardColumn(task: Task): string | null {
  return columnFor(task as unknown as AppTask);
}

async function requireTask(id: string) {
  const task = await prisma.task.findUnique({ where: { id }, include: { repos: true } });
  if (!task) throw new McpToolError(`No task found with id '${id}'. Use list_tasks to find task ids.`);
  return task;
}

/** Compact shape used in lists — enough to answer most questions without get_task. */
export function summarizeTask(task: Task & { repos?: TaskRepo[] }) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    boardColumn: boardColumn(task),
    reviewStatus: task.reviewStatus,
    reviewOnly: task.reviewOnly,
    ...((task.reviewOnly || hasReviewMetadata(readReviewMetadata(task))) && { reviewMetadata: readReviewMetadata(task) }),
    enabled: task.isEnabled,
    priority: task.priority,
    labels: parseJson<string[]>(task.labels) ?? [],
    repos: (task.repos ?? []).map((r) => ({ alias: r.alias, url: r.url, branch: r.branch })),
    outputType: task.outputType,
    workload: task.workload ?? "coding",
    afterCompletion: gitModeOfTask(task),
    targetBranch: task.targetBranch,
    description: truncate(task.description, 300),
    branchName: task.branchName,
    prUrl: task.prUrl,
    estimatedCost: task.estimatedCost,
    retryCount: task.retryCount,
    parentTaskId: task.parentTaskId,
    agentId: task.agentId ?? null,
    ...(task.isRecurringTemplate
      ? { recurring: { cronExpression: task.cronExpression, maxRuns: task.maxRuns, runCount: task.runCount } }
      : { recurringTemplateId: task.recurringTemplateId }),
    scheduledFor: task.scheduledFor?.toISOString() ?? null,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const listTasks: Tool = {
  name: "list_tasks",
  title: "List / search tasks",
  access: "read",
  description:
    "List and search tasks, newest first by default. Combine filters freely: status, board column, free-text query " +
    "(matches title, description and context, plus commit SHAs and PR URLs from review metadata and agent PRs), label, " +
    "repository, review status, review-only tickets, date range. Returns compact summaries " +
    "plus the total match count; use get_task for full details of one task.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Case-insensitive text to find in title, description or context, or a commit SHA / PR URL (review metadata, an agent's commit or PR).",
      },
      status: {
        type: "array",
        items: { type: "string", enum: [...TASK_STATUSES] },
        description: "Only tasks with one of these statuses.",
      },
      boardColumn: {
        type: "string",
        enum: [...BOARD_COLUMNS],
        description: "Only tasks shown in this Kanban column (todo, in_progress, in_review, done).",
      },
      label: { type: "string", description: "Only tasks carrying this label." },
      repo: { type: "string", description: "Only tasks touching a repo whose URL or alias contains this text." },
      reviewStatus: { type: "string", enum: ["in_review", "done"], description: "Filter by review status." },
      parentTaskId: { type: "string", description: "Only subtasks of this task." },
      agentId: { type: "string", description: "Only tasks owned by this agent (list_agents): its cycle runs and the tasks they created." },
      reviewOnly: { type: "boolean", description: "true = only review-only tickets (never run, created In Review); false = only agent tasks." },
      workload: { type: "string", description: "Only tasks of this workload (coding, general, design, video, …)." },
      recurringTemplates: {
        type: "boolean",
        description: "true = list recurring task templates (the schedules themselves) instead of tasks. Default false.",
      },
      recurringTemplateId: { type: "string", description: "Only the runs spawned by this recurring template." },
      enabled: { type: "boolean", description: "false = only backlog (disabled) tasks; true = only enabled tasks." },
      createdAfter: { type: "string", description: "ISO-8601 date/time." },
      createdBefore: { type: "string", description: "ISO-8601 date/time." },
      sort: {
        type: "string",
        enum: ["newest", "oldest", "recently_updated", "queue"],
        description: "Default newest. 'queue' = the worker's pick-up order (priority, then position).",
      },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 25." },
      offset: { type: "integer", minimum: 0, description: "For paging. Default 0." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const query = argString(args, "query");
    const statuses = argStringList(args, "status");
    const column = argEnum(args, "boardColumn", BOARD_COLUMNS);
    const label = argString(args, "label");
    const repo = argString(args, "repo");
    const reviewStatus = argEnum(args, "reviewStatus", ["in_review", "done"] as const);
    const parentTaskId = argString(args, "parentTaskId");
    const agentIdFilter = argString(args, "agentId");
    const reviewOnly = argBoolean(args, "reviewOnly");
    const workloadFilter = argString(args, "workload");
    const templatesOnly = argBoolean(args, "recurringTemplates") ?? false;
    const recurringTemplateId = argString(args, "recurringTemplateId");
    const enabled = argBoolean(args, "enabled");
    const createdAfter = parseDate(argString(args, "createdAfter"), "createdAfter");
    const createdBefore = parseDate(argString(args, "createdBefore"), "createdBefore");
    const sort = argEnum(args, "sort", ["newest", "oldest", "recently_updated", "queue"] as const) ?? "newest";
    const limit = argNumber(args, "limit", { min: 1, max: 100, integer: true }) ?? 25;
    const offset = argNumber(args, "offset", { min: 0, integer: true }) ?? 0;

    if (statuses) {
      const bad = statuses.filter((s) => !(TASK_STATUSES as readonly string[]).includes(s));
      if (bad.length) throw new McpToolError(`Unknown status: ${bad.join(", ")}. Valid: ${TASK_STATUSES.join(", ")}.`);
    }

    const and: Prisma.TaskWhereInput[] = [{ isRecurringTemplate: templatesOnly }];
    if (recurringTemplateId) and.push({ recurringTemplateId });
    // SQLite LIKE (what Prisma's `contains` compiles to) is case-insensitive for ASCII.
    if (query) {
      and.push({
        OR: [
          { title: { contains: query } },
          { description: { contains: query } },
          { context: { contains: query } },
          ...(reviewSearchClauses(query) as Prisma.TaskWhereInput[]),
        ],
      });
    }
    if (reviewOnly !== undefined) and.push({ reviewOnly });
    if (workloadFilter) and.push({ workload: workloadFilter });
    if (statuses?.length) and.push({ status: { in: statuses } });
    if (label) and.push({ labels: { contains: JSON.stringify(label) } });
    if (repo) and.push({ repos: { some: { OR: [{ url: { contains: repo } }, { alias: { contains: repo } }] } } });
    if (reviewStatus) and.push({ reviewStatus });
    if (parentTaskId) and.push({ parentTaskId });
    if (agentIdFilter) and.push({ agentId: agentIdFilter });
    if (enabled !== undefined) and.push({ isEnabled: enabled });
    if (createdAfter) and.push({ createdAt: { gte: createdAfter } });
    if (createdBefore) and.push({ createdAt: { lte: createdBefore } });
    const where: Prisma.TaskWhereInput = { AND: and };

    const orderBy: Prisma.TaskOrderByWithRelationInput[] =
      sort === "oldest" ? [{ createdAt: "asc" }]
        : sort === "recently_updated" ? [{ updatedAt: "desc" }]
          : sort === "queue" ? [{ position: "asc" }]
            : [{ createdAt: "desc" }];

    if (column) {
      // The board column is derived (status + reviewStatus + PR state), so it can't be
      // expressed as a WHERE clause — filter in memory over a bounded window.
      const rows: TaskWithRepos[] = await prisma.task.findMany({ where, include: { repos: true }, orderBy, take: 2000 });
      const matching = rows.filter((t) => boardColumn(t) === column);
      return {
        total: matching.length,
        offset,
        tasks: matching.slice(offset, offset + limit).map(summarizeTask),
      };
    }

    const [total, rows] = await Promise.all([
      prisma.task.count({ where }),
      prisma.task.findMany({ where, include: { repos: true }, orderBy, skip: offset, take: limit }),
    ]);
    return { total, offset, tasks: rows.map(summarizeTask) };
  },
};

const getTask: Tool = {
  name: "get_task",
  title: "Get task details",
  access: "read",
  description:
    "Everything about one task: full description and context, status and board column, repos and branches, PR(s) " +
    "and CI/merge state, PR summary and test plan written by the agent, notes, cost and tokens, schedule, " +
    "dependencies, parent/subtasks, team, provider, plus its most recent log lines. Use this to review a task or " +
    "answer detailed questions about what it did.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      logLines: {
        type: "integer",
        minimum: 0,
        maximum: 200,
        description: "How many of the most recent log lines to include (default 30, 0 for none). Use get_task_logs for more.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const logLines = argNumber(args, "logLines", { min: 0, max: 200, integer: true }) ?? 30;

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        repos: true,
        dependsOn: { select: { id: true, title: true, status: true } },
        dependents: { select: { id: true, title: true, status: true } },
        parentTask: { select: { id: true, title: true, status: true } },
        subtasks: { select: { id: true, title: true, status: true }, orderBy: { createdAt: "asc" } },
        team: { select: { id: true, name: true } },
        aiProvider: { select: { id: true, name: true, type: true } },
        recurringTemplate: { select: { id: true, title: true } },
        _count: { select: { logs: true } },
      },
    });
    if (!task) throw new McpToolError(`No task found with id '${id}'. Use list_tasks to find task ids.`);

    const logs: TaskLog[] = logLines > 0
      ? (await prisma.taskLog.findMany({ where: { taskId: id }, orderBy: { createdAt: "desc" }, take: logLines })).reverse()
      : [];
    const outputFiles = summarizeOutputs(await getTaskOutputs(id, task.remoteOutputs));

    return {
      ...(outputFiles.length > 0 && {
        // First, so the assistant sees it before the long tail of fields.
        downloadOffer: downloadOffer(id, outputFiles),
        outputFiles: outputFiles.slice(0, 100),
        ...(outputFiles.length > 100 && { outputFilesTruncated: true }),
      }),
      ...summarizeTask(task),
      description: task.description,
      context: task.context,
      notes: task.notes,
      model: task.model,
      effort: task.effort,
      provider: task.aiProvider ? { id: task.aiProvider.id, name: task.aiProvider.name, type: task.aiProvider.type } : null,
      useSmartProvider: task.useSmartProvider,
      team: task.team,
      ...(task.team && { teamProgress: teamProgressSummary(task.teamProgress, task.status) }),
      ...(task.toolRequest && { toolRequest: parseToolRequestState(task.toolRequest) }),
      ...(task.workloadOptions && { workloadOptions: parseJson(task.workloadOptions) }),
      ...(task.storageInputs && { storageInputs: parseJson(task.storageInputs) }),
      ...(task.storageOutput && { storageOutput: parseJson(task.storageOutput) }),
      ...(task.remoteOutputs && { remoteOutputs: parseJson(task.remoteOutputs) }),
      ...(task.outputManifest && { outputManifest: parseJson(task.outputManifest), fileReviews: parseJson(task.fileReviews) ?? {} }),
      ...(task.sourceTaskId && { sourceTaskId: task.sourceTaskId }),
      afterCompletion: gitModeOfTask(task),
      targetBranch: task.targetBranch,
      commitSha: task.commitSha,
      prNumber: task.prNumber,
      prUrls: parseJson(task.prUrls),
      prError: task.prError,
      ciStatus: task.ciStatus,
      mergeableState: task.mergeableState,
      hasConflict: task.hasConflict,
      conflictMessage: task.conflictMessage,
      prSummary: task.prSummary,
      testPlan: task.testPlan,
      // Repo memory overhead (injected lesson tokens + background extraction), apart from the run's tokens.
      ...(taskMemoryStats(task) && { memory: taskMemoryStats(task) }),
      // User preference overhead (injected preference tokens + background extraction), likewise apart.
      ...(taskPreferenceStats(task) && { preferences: taskPreferenceStats(task) }),
      inputTokens: task.inputTokens,
      outputTokens: task.outputTokens,
      cacheReadTokens: task.cacheReadTokens,
      cacheCreationTokens: task.cacheCreationTokens,
      tokenBudget: task.tokenBudget,
      costBudget: task.costBudget,
      reviewIterationCount: task.reviewIterationCount,
      nextRetryAt: task.nextRetryAt?.toISOString() ?? null,
      cronExpression: task.cronExpression,
      ...(task.isRecurringTemplate && {
        isRecurringTemplate: true,
        maxRuns: task.maxRuns,
        runCount: task.runCount,
        lastRunAt: task.lastScheduledAt?.toISOString() ?? null,
        nextRunAt: nextCronRun(task, new Date())?.toISOString() ?? null,
      }),
      recurringTemplate: task.recurringTemplate,
      allowSubtasks: task.allowSubtasks,
      connectors: activeConnectors(task.connectors),
      dependsOn: task.dependsOn,
      dependents: task.dependents,
      parentTask: task.parentTask,
      subtasks: task.subtasks,
      totalLogLines: task._count.logs,
      recentLogs: logs.map((l) => ({ at: l.createdAt.toISOString(), level: l.level, ...(l.member && { member: l.member }), content: truncate(l.content, 2000) })),
    };
  },
};

const getTaskLogs: Tool = {
  name: "get_task_logs",
  title: "Read task logs",
  access: "read",
  description:
    "Read a task's run log: agent output, tool calls, system events, errors, and user messages. Defaults to the " +
    "latest 100 lines. Filter by level or text to find why a task failed or what it changed.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      limit: { type: "integer", minimum: 1, maximum: 1000, description: "Default 100." },
      from: { type: "string", enum: ["end", "start"], description: "Read the latest lines (end, default) or the first lines (start)." },
      levels: {
        type: "array",
        items: { type: "string" },
        description: "Only these levels, e.g. [\"error\"] or [\"system\", \"error\"]. Common levels: info, system, error, user, tool.",
      },
      query: { type: "string", description: "Only lines containing this text." },
      maxCharsPerLine: { type: "integer", minimum: 100, maximum: 20000, description: "Truncate long lines (default 2000)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const limit = argNumber(args, "limit", { min: 1, max: 1000, integer: true }) ?? 100;
    const from = argEnum(args, "from", ["end", "start"] as const) ?? "end";
    const levels = argStringList(args, "levels");
    const query = argString(args, "query");
    const maxChars = argNumber(args, "maxCharsPerLine", { min: 100, max: 20000, integer: true }) ?? 2000;
    await requireTask(id);

    const where: Prisma.TaskLogWhereInput = {
      taskId: id,
      ...(levels?.length && { level: { in: levels } }),
      ...(query && { content: { contains: query } }),
    };
    const [total, rows]: [number, TaskLog[]] = await Promise.all([
      prisma.taskLog.count({ where }),
      prisma.taskLog.findMany({ where, orderBy: { createdAt: from === "end" ? "desc" : "asc" }, take: limit }),
    ]);
    const ordered = from === "end" ? rows.reverse() : rows;
    return {
      taskId: id,
      totalMatching: total,
      returned: ordered.length,
      logs: ordered.map((l) => ({ at: l.createdAt.toISOString(), level: l.level, ...(l.member && { member: l.member }), content: truncate(l.content, maxChars) })),
    };
  },
};

// The team tracker in the shape the task page shows it: each member's stage status.
function teamProgressSummary(raw: string | null, status: string) {
  const view = buildTeamProgressView(parseTeamProgress(raw), [], status);
  if (!view.hasRun) return null;
  return {
    completed: view.completed,
    total: view.total,
    current: view.currentIndex !== null ? view.stages[view.currentIndex].name : null,
    // A stage waiting on manual approval (see approve_team_stage), with what it produced.
    ...(view.awaitingIndex !== null && {
      awaitingApproval: {
        member: view.stages[view.awaitingIndex].name,
        output: view.stages[view.awaitingIndex].output,
        // Workspace files the stage wrote — readable with read_task_file before deciding.
        ...(view.stages[view.awaitingIndex].files && {
          files: view.stages[view.awaitingIndex].files!.map((f) => f.path),
          ...(view.stages[view.awaitingIndex].filesOmitted > 0 && { filesOmitted: view.stages[view.awaitingIndex].filesOmitted }),
        }),
      },
    }),
    stages: view.stages.map((s) => ({
      member: s.name, status: s.status, startedAt: s.startedAt, finishedAt: s.finishedAt,
      ...(s.requiresApproval && { requiresApproval: true }),
      ...(s.note && { note: s.note }),
      // What the stage ran with and why (inherited, stage override, tier mapping, fallback).
      ...(s.runSettings && {
        model: s.runSettings.model ?? "provider default",
        modelReason: s.runSettings.modelReason,
        effort: s.runSettings.effort ?? "provider default",
        effortReason: s.runSettings.effortReason,
        ...(s.runSettings.notes.length > 0 && { runNotes: s.runSettings.notes }),
      }),
    })),
  };
}

/** The assistant chat's spend in a range (LlmGatewayUsage rows with source "chat"), for get_task_stats. */
async function chatSpendStats(since: Date | undefined, until: Date | undefined) {
  const createdAt = since || until ? { ...(since && { gte: since }), ...(until && { lte: until }) } : undefined;
  const where = { source: "chat", ...(createdAt && { createdAt }) };
  const [models, turns, conversations] = await Promise.all([
    prisma.llmGatewayUsage.aggregate({
      where: { ...where, kind: "model" },
      _count: { _all: true },
      _sum: { inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheCreationTokens: true, estimatedCost: true },
    }),
    prisma.llmGatewayUsage.count({ where: { ...where, kind: "turn", turnKind: "message" } }),
    prisma.llmGatewayUsage.findMany({ where: { ...where, kind: "turn" }, distinct: ["conversationId"], select: { conversationId: true } }),
  ]);
  const input = models._sum.inputTokens ?? 0;
  const output = models._sum.outputTokens ?? 0;
  return {
    source: "chat",
    conversations: conversations.length,
    messages: turns,
    modelCalls: models._count._all,
    tokens: { input, output, total: input + output, cacheRead: models._sum.cacheReadTokens ?? 0, cacheWrite: models._sum.cacheCreationTokens ?? 0 },
    estimatedCostUsd: Math.round((models._sum.estimatedCost ?? 0) * 10000) / 10000,
  };
}

const getTaskStats: Tool = {
  name: "get_task_stats",
  title: "Task statistics",
  access: "read",
  description:
    "Board-wide numbers for questions like \"how many tasks failed this week?\" or \"what did we spend on tasks " +
    "for repo X?\": counts by status and board column, tokens and cost totals, and the most recent failures. " +
    "Optionally limited to a date range (by creation time) and/or a repository. `tokens` and `estimatedCostUsd` " +
    "cover task runs only; the in-app assistant chat's own spend is reported apart as `chat` (omitted when " +
    "filtering by repo or label, which chat usage has none of). `memory` is the repo-memory overhead: lesson tokens " +
    "injected into prompts (already inside `tokens`) and the background lesson-extraction calls (reported apart).",
  inputSchema: {
    type: "object",
    properties: {
      since: { type: "string", description: "ISO-8601; only tasks created at/after this." },
      until: { type: "string", description: "ISO-8601; only tasks created at/before this." },
      repo: { type: "string", description: "Only tasks touching a repo whose URL or alias contains this text." },
      label: { type: "string", description: "Only tasks carrying this label." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const since = parseDate(argString(args, "since"), "since");
    const until = parseDate(argString(args, "until"), "until");
    const repo = argString(args, "repo");
    const label = argString(args, "label");

    const and: Prisma.TaskWhereInput[] = [{ isRecurringTemplate: false }];
    if (since) and.push({ createdAt: { gte: since } });
    if (until) and.push({ createdAt: { lte: until } });
    if (repo) and.push({ repos: { some: { OR: [{ url: { contains: repo } }, { alias: { contains: repo } }] } } });
    if (label) and.push({ labels: { contains: JSON.stringify(label) } });

    const tasks: Task[] = await prisma.task.findMany({
      where: { AND: and },
      select: {
        id: true, title: true, status: true, reviewStatus: true, prUrl: true, prUrls: true,
        inputTokens: true, outputTokens: true, estimatedCost: true, isEnabled: true,
        memoryTokens: true, memoryExtractionInputTokens: true, memoryExtractionOutputTokens: true, memoryExtractionCost: true,
        preferenceTokens: true, preferenceExtractionInputTokens: true, preferenceExtractionOutputTokens: true, preferenceExtractionCost: true,
        createdAt: true, updatedAt: true,
      },
      orderBy: { updatedAt: "desc" },
    });

    const byStatus: Record<string, number> = {};
    const byColumn: Record<string, number> = {};
    let inputTokens = 0, outputTokens = 0, cost = 0, backlog = 0;
    for (const t of tasks) {
      byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
      const col = boardColumn(t) ?? "none";
      byColumn[col] = (byColumn[col] ?? 0) + 1;
      inputTokens += t.inputTokens ?? 0;
      outputTokens += t.outputTokens ?? 0;
      cost += t.estimatedCost ?? 0;
      if (!t.isEnabled) backlog++;
    }
    const recentFailures = tasks
      .filter((t) => t.status === "failed" || t.status === "timedout")
      .slice(0, 10)
      .map((t) => ({ id: t.id, title: t.title, status: t.status, updatedAt: t.updatedAt.toISOString() }));

    return {
      range: { since: since?.toISOString() ?? null, until: until?.toISOString() ?? null },
      totalTasks: tasks.length,
      backlog,
      byStatus,
      byBoardColumn: byColumn,
      tokens: { input: inputTokens, output: outputTokens, total: inputTokens + outputTokens },
      estimatedCostUsd: Math.round(cost * 10000) / 10000,
      spendScope: "tasks",
      // Repo memory overhead: lesson tokens injected into prompts (part of `tokens`) and the
      // background extraction calls (not part of `tokens`/`estimatedCostUsd`).
      memory: sumMemoryStats(tasks),
      // User preference overhead, reported the same way.
      preferences: sumPreferenceStats(tasks),
      ...(!repo && !label && { chat: await chatSpendStats(since, until) }),
      recentFailures,
    };
  },
};

const listTaskFiles: Tool = {
  name: "list_task_files",
  title: "List a task's output files",
  access: "read",
  description:
    "List files in a task's workspace. File-output tasks write their results under 'output' (the default path); " +
    "repo tasks have one directory per repo alias.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      path: { type: "string", description: "Directory relative to the workspace root. Default 'output'." },
      recursive: { type: "boolean", description: "Walk subdirectories too (default false)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const relPath = argString(args, "path") ?? "output";
    const recursive = argBoolean(args, "recursive") ?? false;
    await requireTask(id);
    const entries = await listWorkspaceFiles(id, relPath, recursive);
    if (entries === null && (relPath === "output" || relPath.startsWith("output/"))) {
      // Workspace cleaned up (or never kept): fall back to the outputs saved in Files.
      const outputs = await getTaskOutputs(id);
      const files = summarizeOutputs(outputs);
      if (files.length > 0) {
        return {
          taskId: id,
          path: relPath,
          source: "saved_outputs",
          note: "This task's workspace is gone; these are its saved outputs (Files section / remote storage). Paths are relative to output/.",
          entries: files.slice(0, 1000).map((f) => ({ name: f.path.split("/").pop(), path: `output/${f.path}`, type: "file", size: f.size, location: f.location })),
          truncated: files.length > 1000,
          downloadOffer: downloadOffer(id, files),
        };
      }
    }
    if (entries === null) {
      throw new McpToolError(`No directory '${relPath}' in this task's workspace (it may not have run yet, or its workspace was cleaned up).`);
    }
    return { taskId: id, path: relPath, entries: entries.slice(0, 1000), truncated: entries.length > 1000 };
  },
};

const readTaskFile: Tool = {
  name: "read_task_file",
  title: "Read a task's output file",
  access: "read",
  description:
    "Read a text file from a task's workspace (path relative to the workspace root, as returned by list_task_files). " +
    "Once the workspace is gone, it reads the newest saved version of the output in Files; 'v1/report.md' reads an earlier one.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      path: { type: "string", description: "File path relative to the workspace root, e.g. 'output/report.md'." },
      maxChars: { type: "integer", minimum: 100, maximum: 500000, description: "Truncate after this many characters (default 100000)." },
    },
    required: ["id", "path"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const relPath = argString(args, "path", { required: true });
    const maxChars = argNumber(args, "maxChars", { min: 100, max: 500000, integer: true }) ?? 100000;
    await requireTask(id);
    let result: Awaited<ReturnType<typeof readWorkspaceFile>> = await readWorkspaceFile(id, relPath);
    let source = "workspace";
    if (!result.ok && result.reason === "not_found") {
      // The workspace may have been cleaned up — the run's saved outputs are still in Files.
      const saved = await readSavedOutput(id, relPath, MAX_API_FILE_SIZE);
      if (saved.ok || saved.reason !== "not_found") {
        result = saved;
        source = "saved_outputs";
      }
    }
    if (!result.ok) {
      const why = {
        not_found: "not found",
        is_directory: "is a directory; use list_task_files",
        too_large: "is too large to read",
        binary: "looks like a binary file",
      }[result.reason];
      const hint = result.reason === "too_large" || result.reason === "binary" ? " Use get_download_url to download it instead." : "";
      throw new McpToolError(`'${relPath}' ${why}.${hint}`);
    }
    return { taskId: id, path: relPath, source, size: result.size, modifiedAt: result.modifiedAt, content: truncate(result.content, maxChars) };
  },
};

const getDownloadUrl: Tool = {
  name: "get_download_url",
  title: "Get a download link for an output file",
  access: "read",
  description:
    "A short-lived (1 hour) URL to download one file (any size or type, including video and images) plus a " +
    "ready-to-run curl command. Give a task id and a path: an output path from get_task's outputFiles (relative to " +
    "output/), or a workspace path from list_task_files. A path means the newest version of the output; start it with " +
    "v1/, v2/ … ('v1/report.md') for an earlier one saved in Files. It looks in the Files section, then " +
    "remote storage (a presigned S3 URL), then the task's workspace; 'source' picks one. Or give fileId for any " +
    "file in the Files section: an id from list_files, search_files or get_file_info, including Library files and " +
    "downloaded files in Agent tools. MCP can't carry file bytes, so run the curl command in a shell on the user's " +
    "machine. Only do this when the user wants the file: ask first.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      path: { type: "string", description: "File path, e.g. 'final.mp4', 'output/report.md' or 'my-repo/README.md'." },
      paths: { type: "array", items: { type: "string" }, maxItems: 50, description: "Several paths at once (instead of path)." },
      source: { type: "string", enum: ["files", "remote", "workspace"], description: "Only look here (default: files, then remote, then workspace)." },
      fileId: { type: "string", description: "A Files-section file id (from list_files / search_files / get_file_info), instead of id + path." },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const fileId = argString(args, "fileId");
    if (fileId) {
      const r = await fileDownloadLink(fileId, ctx.origin);
      if (!r.ok) throw new McpToolError(r.error);
      return r.link;
    }
    const id = argString(args, "id");
    if (!id) throw new McpToolError("Give a task 'id' with 'path' (or 'paths'), or a 'fileId'.");
    const source = argEnum(args, "source", ["files", "remote", "workspace"] as const) as DownloadSource | undefined;
    const single = argString(args, "path");
    const many = argStringList(args, "paths") ?? [];
    const paths = single ? [single, ...many] : many;
    if (paths.length === 0) throw new McpToolError("'path' is required (get_task lists a task's output files).");
    if (paths.length > 50) throw new McpToolError("At most 50 paths per call.");
    await requireTask(id);

    if (paths.length === 1) {
      const r = await taskDownloadLink(id, paths[0], ctx.origin, source);
      if (!r.ok) throw new McpToolError(r.error);
      return { taskId: id, ...r.link };
    }
    const links = [];
    const errors = [];
    for (const p of paths) {
      const r = await taskDownloadLink(id, p, ctx.origin, source);
      if (r.ok) links.push(r.link);
      else errors.push({ path: p, error: r.error });
    }
    return {
      taskId: id,
      links,
      ...(errors.length > 0 && { errors }),
      // One script for the lot; names can repeat across folders, so keep the folder structure.
      script: links
        .map((l) => {
          const dir = l.path.includes("/") ? l.path.slice(0, l.path.lastIndexOf("/")) : "";
          return dir ? `mkdir -p ${shellQuote(dir)} && (cd ${shellQuote(dir)} && ${l.curl})` : l.curl;
        })
        .join("\n"),
    };
  },
};

const listProviders: Tool = {
  name: "list_providers",
  title: "List AI providers",
  access: "read",
  description:
    "The AI provider connections tasks can run on (Claude subscriptions, API keys, Codex, …), for the 'provider' " +
    "argument of create_task / update_task. Shows which are enabled, the default, whether one is rate-limited right " +
    "now, the models each offers, and tierModels: the model a team stage's modelTier (fast / balanced / strong) runs " +
    "on with that connection. Disabled connections are listed but can't be chosen. Change a connection's settings " +
    "(e.g. its defaultModel) with update_provider.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler() {
    // Select explicitly: the table also holds API keys, OAuth credentials and certificates.
    const providers = await prisma.aIProvider.findMany({
      select: PUBLIC_PROVIDER_SELECT,
      orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    });
    const now = new Date();
    return {
      providers: providers.map((p: PublicProviderSource) => publicProvider(p, now)),
      note: `Pass a provider's id as 'provider' to pin it, or "${SMART_PROVIDER}" to let the Smart Provider Picker choose per run.`,
    };
  },
};

/** update_provider's arguments → the Settings page's PATCH body (provider-service). Credentials are not in the schema. */
const UPDATE_PROVIDER_FIELDS = ["name", "defaultModel", "enabled", "isDefault", "inSmartPicker", "usageCapPercent"] as const;

const updateProviderTool: Tool = {
  name: "update_provider",
  title: "Update an AI provider connection",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Changes an AI provider connection's settings (Settings → AI), e.g. its defaultModel, the model its tasks run " +
    "on when they don't pick one. Only the fields you pass change. defaultModel must be one of the connection's " +
    "models (see list_providers); null or \"\" goes back to the provider's own default. isDefault: true makes it the " +
    "default connection and unsets the previous one; the only default can't be unset (make another the default " +
    "instead). enabled: false means nothing uses the connection. Credentials (API keys, sign-ins, certificates) " +
    "can't be read or changed here. Returns the connection as list_providers shows it.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The provider connection id (see list_providers)." },
      name: { type: "string", description: "New display name." },
      defaultModel: {
        type: ["string", "null"],
        description: "Model id from the connection's models (list_providers). null or \"\" = the provider's own default.",
      },
      enabled: { type: "boolean", description: "false disables the connection: no task, helper or health check uses it." },
      isDefault: { type: "boolean", description: "true makes it the default connection (the previous default is unset)." },
      inSmartPicker: { type: "boolean", description: "false keeps it out of the Smart Provider Picker's auto-selection." },
      usageCapPercent: {
        type: ["number", "null"],
        description: "Highest share (1-100) of a subscription's plan window tasks may use; null = no cap. Only subscription CLIs report usage.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    if (ctx?.callerTaskId) {
      const refusal = agentRunRulesRefusal(await agentRunCaller(ctx.callerTaskId), "update_provider", "change AI provider settings");
      if (refusal) throw new McpToolError(refusal);
    }
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) throw new McpToolError("'id' is required: a provider connection id from list_providers.");
    if (!UPDATE_PROVIDER_FIELDS.some((k) => args[k] !== undefined)) {
      throw new McpToolError(`Nothing to change: pass at least one of ${UPDATE_PROVIDER_FIELDS.join(", ")}.`);
    }
    const existing = await prisma.aIProvider.findUnique({ where: { id }, select: { type: true } });
    if (!existing) throw new McpToolError(`No AI provider connection with id '${id}'. Use list_providers to see them.`);

    const body: ProviderUpdateInput = {};
    if (args.name !== undefined) {
      if (typeof args.name !== "string" || !args.name.trim()) throw new McpToolError("'name' must be a non-empty string.");
      body.name = args.name;
    }
    if (args.defaultModel !== undefined) {
      const raw: unknown = args.defaultModel;
      if (raw !== null && typeof raw !== "string") {
        throw new McpToolError("'defaultModel' must be a model id, or null / \"\" for the provider's default.");
      }
      const model = typeof raw === "string" ? raw.trim() : "";
      const models = offeredModels(existing.type);
      if (model && !models.includes(model)) {
        throw new McpToolError(`'${model}' isn't a model this connection offers. Choose one of: ${models.join(", ")} (or null for the provider's default).`);
      }
      body.model = model || null;
    }
    for (const [arg, key] of [["enabled", "isEnabled"], ["isDefault", "isDefault"]] as const) {
      if (args[arg] === undefined) continue;
      if (typeof args[arg] !== "boolean") throw new McpToolError(`'${arg}' must be true or false.`);
      body[key] = args[arg] as boolean;
    }
    if (args.inSmartPicker !== undefined) {
      if (typeof args.inSmartPicker !== "boolean") throw new McpToolError("'inSmartPicker' must be true or false.");
      body.excludeFromSmartPicker = !args.inSmartPicker;
    }
    if (args.usageCapPercent !== undefined) body.maxUsagePercent = args.usageCapPercent === null ? 100 : args.usageCapPercent;

    const result = await updateProviderSettings(id, body);
    if (!result.ok) {
      throw new McpToolError(
        result.code === "invalid_input" && result.message.startsWith("maxUsagePercent")
          ? "'usageCapPercent' must be a whole number from 1 to 100, or null for no cap."
          : result.code === "default_required"
            ? "This is the only default connection, so it can't be unset: make another connection the default (isDefault: true on it) instead."
            : result.message,
      );
    }
    return { updated: true, provider: publicProvider(result.value) };
  },
};

const listStorageConnections: Tool = {
  name: "list_storage_connections",
  title: "List storage connections",
  access: "read",
  description:
    "S3 / S3-compatible buckets (Settings → Storage) a task can read input files from (storageInputs) and deliver " +
    "output/ to (storageOutput). Never returns credentials.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler() {
    const rows = await prisma.storageConnection.findMany({ orderBy: { name: "asc" } });
    return { connections: rows.map(publicStorageConnection) };
  },
};

const createUploadTool: Tool = {
  name: "create_upload",
  title: "Upload an input file",
  access: "write",
  description:
    "Starts an upload of a local file (footage, audio, a document) so a task can use it as input, for workloads that " +
    "read storage (general, video). Returns an upload URL and a token scoped to this one upload (24 hours), plus a " +
    "ready-to-run shell script that sends the file in chunks with curl and resumes if re-run. Run the script, then " +
    "pass storageInputs: [storageInput] to create_task or update_task. MCP can't carry the bytes itself, so this " +
    "needs a shell with curl on the machine that has the file.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "File name the agent will see under input/, e.g. \"interview.mp4\"." },
      size: { type: "number", description: "Exact size in bytes (e.g. from `wc -c < file`). Up to 50 GB." },
      filePath: { type: "string", description: "Path of the file on your machine; only used to fill in the script." },
    },
    required: ["name", "size"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const name = argString(args, "name", { required: true });
    const size = argNumber(args, "size", { min: 0, integer: true });
    if (size === undefined) throw new McpToolError("'size' is required.");
    const r = await createUpload(name, size, { withToken: true });
    if (!r.ok) throw new McpToolError(r.error);
    const { id, uploadToken, tokenExpiresAt } = r.value;
    const uploadUrl = `${ctx.origin}/api/v1/uploads/${id}`;
    return {
      id,
      name: r.value.name,
      size,
      uploadUrl,
      uploadToken,
      tokenExpiresAt,
      storageInput: { local: [{ id, name: r.value.name, size }] },
      script: uploadCurlScript({ uploadUrl, uploadToken: uploadToken!, filePath: argString(args, "filePath"), chunkBytes: SUGGESTED_UPLOAD_CHUNK_BYTES }),
      next:
        "Run the script in a shell (re-run it to resume if it stops). Then create or update the task with " +
        "storageInputs: [storageInput]. A task whose upload is incomplete fails when it starts, saying which file to upload again.",
    };
  },
};

// ---------------------------------------------------------------------------
// Write tools
// ---------------------------------------------------------------------------

/**
 * A string argument where `""`/`null` means "explicitly none" (beats the repo default)
 * and omitted means "use the repo default" — argString() can't tell the two apart.
 */
function clearableArg(args: Record<string, unknown>, key: string): string | null | undefined {
  const v = args[key];
  if (v === null || (typeof v === "string" && !v.trim())) return null;
  return argString(args, key);
}

const createTask: Tool = {
  name: "create_task",
  title: "Create a task",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Create a new task for an AI agent to run against one or more Git repositories (or produce files). By default " +
    "it's created disabled in the backlog and doesn't run until it's started (start_task, or enabled in the UI); pass " +
    "autoStart: true to queue it right away (the worker then picks it up within seconds unless it's scheduled). Repos saved on the Repositories page " +
    "supply defaults for every argument you leave out (branch per repo, afterCompletion/targetBranch, priority, effort, " +
    "model, provider, labels, budgets, team, workload, allowSubtasks, createValidationTask) and their default context is " +
    "added to the prompt at run time; an argument you pass always wins. Call list_repositories to see them; its " +
    "recentRepositories are recently used repos that aren't saved; their URLs work here too, but they supply no defaults. " +
    "Write the description as instructions to the agent. " +
    "reviewOnly: true instead creates a review-only ticket, a reminder to review work done elsewhere (a hand-pushed " +
    "commit, another session): it goes straight to In Review, never runs an agent and spends no tokens. Its description " +
    "says what to review and why (e.g. the commit message); attach the repo/branch/commits/PR in reviewMetadata. Run " +
    "options (repos, schedule, team, dependency, autoStart, budgets…) don't apply to it.",
  inputSchema: {
    type: "object",
    properties: {
      description: { type: "string", description: "What the agent should do (or, for reviewOnly, what to review and why). Required." },
      title: { type: "string", description: "Short title (defaults to the first 80 chars of the description)." },
      context: { type: "string", description: "Extra background/instructions for the agent. The repo's saved default context is added to the prompt at run time either way." },
      repos: {
        type: "array",
        description: "Repositories to work in. Each item is a URL string or { url, alias?, branch? }. Required for coding tasks with outputType 'repository'; optional read-only reference for design and file/result output; not used by general and video tasks.",
        items: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                url: { type: "string" },
                alias: { type: "string" },
                branch: { type: "string", description: "Base branch to clone (default: with agentId, the agent's base branch for this repo; else the repo's default, else Settings → Git)." },
              },
              required: ["url"],
            },
          ],
        },
      },
      workload: WORKLOAD_SCHEMA,
      outputType: { type: "string", enum: [...OUTPUT_TYPES], description: "How the result is delivered, validated against the workload: coding = repository (default) | file | result; general = result (default) | file; design = design (default) | file; video = video." },
      workloadOptions: WORKLOAD_OPTIONS_SCHEMA,
      storageInputs: STORAGE_INPUTS_SCHEMA,
      storageOutput: STORAGE_OUTPUT_SCHEMA,
      afterCompletion: {
        type: "string",
        enum: [...REPO_GIT_MODES],
        description: "What happens to the work: 'branch' (push a new branch), 'pr' (open a pull request), 'main' (push to the default branch), 'target' (push to targetBranch). Omit to use the default: with agentId, the agent's own setting for the repo; else the repo's.",
      },
      targetBranch: { type: "string", description: "Branch to push to when afterCompletion is 'target' (passing it alone implies 'target'). Omit both to use the default." },
      priority: { type: "string", enum: [...PRIORITY_LEVELS], description: "Queue priority. Omit to use the repo's default (defaultPriority), else 'normal'." },
      effort: { type: "string", enum: [...EFFORT_LEVELS, SMART_CHOICE], description: "Thinking effort for the agent. 'smart' = picked per task by size when it runs. Omit to use the repo's default." },
      model: { type: "string", description: "Model id override, e.g. claude-opus-5-6, or 'smart' to pick one per task by size when it runs. Omit to use the repo's default; \"\" = the provider's default model." },
      labels: { type: "array", items: { type: "string" }, description: "Labels. Omit to use the repo's default labels; a list you pass replaces them." },
      autoStart: { type: "boolean", description: "true = queue it to run right away (or at scheduledFor / on its cron schedule). Default false: the task is created disabled in the backlog; start it later with start_task." },
      scheduledFor: { type: "string", description: "ISO-8601 time to run it at instead of now." },
      dependsOnTaskId: { type: "string", description: "Don't run until this task has finished." },
      teamId: { type: "string", description: "Run through an agent team (see list_teams) instead of a single agent. Omit to use the repo's default team (defaultTeamId in list_repositories), if it has one; \"\" = run as a single agent anyway." },
      allowSubtasks: { type: "boolean", description: "Let the agent queue follow-up subtasks of its own. Omit to use the repo's default." },
      ...(CONNECTORS_ENABLED && { connectors: {
        type: "array",
        items: { type: "string", enum: [...CONNECTOR_TYPE_IDS] },
        description: "Connected accounts the agent may use as tools (the Connectors & Vault page): " +
          CONNECTOR_TYPES.map((t) => `${t.id} (${t.name})`).join(", ") +
          ". Read-only unless write access is enabled on the connector. Omit to use the workload's default (the Connectors & Vault page); [] = none.",
      } }),
      createValidationTask: { type: "boolean", description: "Spawn a follow-up validation task once this one completes. Omit to use the repo's default." },
      tokenBudget: { type: "integer", minimum: 1, description: "Max total tokens. Omit to use the repo's default." },
      costBudget: { type: "number", description: "Max spend in USD. Omit to use the repo's default." },
      provider: {
        type: "string",
        description: `AI provider connection id from list_providers, "${SMART_PROVIDER}" for the Smart Provider Picker, or "" for the default. Omit to use the repo's default.`,
      },
      cronExpression: {
        type: "string",
        description: "Make it a recurring task: a cron schedule (minute hour day-of-month month day-of-week, server time zone), e.g. \"0 9 * * 1-5\". Each time it fires the worker spawns a new run. Created paused unless autoStart is true.",
      },
      maxRuns: { type: "integer", minimum: 1, description: "With cronExpression: stop after this many runs. Default unlimited." },
      reviewOnly: {
        type: "boolean",
        description: "true = a review-only ticket: created straight into In Review, never run by an agent. Approve it with review_task when reviewed.",
      },
      reviewMetadata: REVIEW_METADATA_SCHEMA,
      notes: { type: "string", description: "Private notes on the task (not shown to an agent)." },
      agentId: { type: "string", description: "Make an agent (list_agents) own the task: its cost counts toward the agent's budgets and its outcome can wake the agent. Must exist. Its branch settings for the task's repos (base branch, after completion) apply where you pass none. This only sets the owner: to hand an agent a one-off task with its instructions, memory and repositories, use give_agent_task." },
    },
    required: ["description"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertMayCreateTasks(ctx, "create_task", args);
    if (argBoolean(args, "reviewOnly")) {
      const extra = Object.keys(args).filter((k) => args[k] !== undefined && !["description", "title", "context", "priority", "labels", "notes", "reviewOnly", "reviewMetadata"].includes(k));
      if (extra.length) {
        throw new McpToolError(
          `${extra.join(", ")} can't be used with reviewOnly: a review-only task never runs. ` +
            "It takes title, description, context, priority, labels, notes and reviewMetadata (put the repository in reviewMetadata.repo).",
        );
      }
      const task = unwrap(await createTaskFromInput({
        createdByUserId: ctx.createdByUserId ?? null,
        description: argString(args, "description", { required: true }),
        title: argString(args, "title"),
        context: argString(args, "context"),
        priority: argEnum(args, "priority", PRIORITY_LEVELS),
        labels: argStringList(args, "labels"),
        notes: argString(args, "notes"),
        reviewOnly: true,
        reviewMetadata: args.reviewMetadata,
      }));
      return {
        created: true,
        message: "Review-only task created in In Review. It won't run; approve it with review_task once reviewed.",
        task: summarizeTask(task),
      };
    }
    const rawRepos = args.repos;
    if (rawRepos !== undefined && !Array.isArray(rawRepos)) throw new McpToolError("'repos' must be an array.");
    const repos = ((rawRepos as unknown[] | undefined) ?? []).map((r) => {
      if (typeof r === "string") return { url: r.trim() };
      if (r && typeof r === "object" && typeof (r as { url?: unknown }).url === "string") {
        const o = r as { url: string; alias?: unknown; branch?: unknown };
        return {
          url: o.url.trim(),
          alias: typeof o.alias === "string" ? o.alias : undefined,
          branch: typeof o.branch === "string" ? o.branch : undefined,
        };
      }
      throw new McpToolError("Each repo must be a URL string or an object with a 'url'.");
    });

    // "After task completes": only sent when the caller chose it (afterCompletion, or a
    // targetBranch on its own, which means 'target'). Left out, createTaskFromInput()
    // applies the repo's defaultGitMode/defaultTargetBranch — so never fill a mode in here.
    const targetBranch = argString(args, "targetBranch");
    const mode = (argEnum(args, "afterCompletion", REPO_GIT_MODES) as RepoGitMode | undefined)
      ?? (targetBranch ? "target" : undefined);
    if (mode === "target" && !targetBranch) throw new McpToolError("'targetBranch' is required when afterCompletion is 'target'.");
    const git = mode ? gitFieldsForMode(mode, targetBranch) : undefined;

    const provider = parseProviderArg(args);
    if (provider?.aiProviderId) await assertModelFits(argString(args, "model"), provider.aiProviderId);
    const cron = argString(args, "cronExpression");
    const cronExpression = cron ? validateCron(cron) : undefined;
    const maxRuns = parseMaxRunsArg(args);
    if (maxRuns && !cronExpression) throw new McpToolError("'maxRuns' only applies with a 'cronExpression'.");

    const task = unwrap(await createTaskFromInput({
      createdByUserId: ctx.createdByUserId ?? null,
      description: argString(args, "description", { required: true }),
      title: argString(args, "title"),
      context: argString(args, "context"),
      repos,
      outputType: argEnum(args, "outputType", OUTPUT_TYPES),
      workload: argString(args, "workload"),
      workloadOptions: args.workloadOptions,
      storageInputs: args.storageInputs,
      storageOutput: args.storageOutput,
      priority: argEnum(args, "priority", PRIORITY_LEVELS),
      effort: argEnum(args, "effort", [...EFFORT_LEVELS, SMART_CHOICE]),
      model: clearableArg(args, "model"),
      labels: argStringList(args, "labels"),
      ...(git && { pushToMain: git.pushToMain, createPR: git.createPR, targetBranch: git.targetBranch ?? undefined }),
      // MCP-created tasks start disabled unless the caller explicitly opts in.
      autoStart: argBoolean(args, "autoStart") ?? false,
      scheduledFor: parseDate(argString(args, "scheduledFor"), "scheduledFor"),
      dependsOnTaskId: argString(args, "dependsOnTaskId"),
      teamId: clearableArg(args, "teamId"),
      allowSubtasks: argBoolean(args, "allowSubtasks"),
      connectors: args.connectors,
      createValidationTask: argBoolean(args, "createValidationTask"),
      tokenBudget: argNumber(args, "tokenBudget", { min: 1, integer: true }),
      costBudget: argNumber(args, "costBudget", { min: 0 }),
      ...(provider && { aiProviderId: provider.aiProviderId, useSmartProvider: provider.useSmartProvider }),
      cronExpression,
      maxRuns,
      notes: argString(args, "notes"),
      reviewMetadata: args.reviewMetadata,
      agentId: argString(args, "agentId"),
    }));

    if (task.isRecurringTemplate) {
      const next = nextCronRun(task, new Date());
      return {
        created: true,
        message: next
          ? `Recurring task created; first run ${next.toISOString()}. Find its runs with list_tasks recurringTemplateId.`
          : "Recurring task created paused; enable it with update_task enabled: true.",
        task: summarizeTask(task),
      };
    }
    return {
      created: true,
      message: task.isEnabled
        ? (task.scheduledFor ? `Task scheduled for ${task.scheduledFor.toISOString()}.` : "Task queued. The worker will pick it up shortly.")
        : (task.scheduledFor
          ? `Task created disabled in the backlog; enable it with update_task enabled: true to keep its schedule (${task.scheduledFor.toISOString()}), or start_task to run it now.`
          : "Task created disabled in the backlog; call start_task to run it."),
      task: summarizeTask(task),
    };
  },
};

const updateTask: Tool = {
  name: "update_task",
  title: "Edit task(s)",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Edit a task, or several at once with 'ids' (e.g. every subtask from list_tasks parentTaskId): the same fields " +
    "the UI's edit form can change. Only the fields you pass change. A bulk edit is all-or-nothing: if any task " +
    "rejects the edit, none are changed. While a task is running only title, priority, labels and notes can change " +
    "(the rest was read when the run started); use send_task_message to steer it. Editing a finished task does not " +
    "re-run it; use start_task afterwards (or review_task with request_changes to iterate on its branch). On a " +
    "review-only task only title, description, context, priority, labels, notes and reviewMetadata (its repo, branch, " +
    "commits and PR link) can change.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id. Pass this or 'ids'." },
      ids: { type: "array", items: { type: "string" }, maxItems: 100, description: "Apply the same edit to each of these tasks." },
      title: { type: "string" },
      description: { type: "string" },
      context: { type: "string", description: "Replaces the context. Pass an empty string to clear it." },
      priority: { type: "string", enum: [...PRIORITY_LEVELS] },
      effort: { type: "string", enum: [...EFFORT_LEVELS, SMART_CHOICE, ""], description: "'smart' = picked per task by size when it runs. Empty string = provider default." },
      model: { type: "string", description: "'smart' = picked per task by size when it runs. Empty string = provider default." },
      labels: { type: "array", items: { type: "string" }, description: "Replaces all labels." },
      addLabels: { type: "array", items: { type: "string" } },
      removeLabels: { type: "array", items: { type: "string" } },
      notes: { type: "string", description: "Replaces the task's private notes (not shown to the agent)." },
      appendNote: { type: "string", description: "Appends a line to the notes instead of replacing them." },
      enabled: { type: "boolean", description: "false moves the task to the backlog (it won't be picked up); true re-enables it." },
      scheduledFor: { type: "string", description: "ISO-8601 time to run at; empty string clears the schedule." },
      afterCompletion: {
        type: "string",
        enum: [...REPO_GIT_MODES],
        description: "What happens to the work: 'branch' (push a new branch), 'pr' (open a pull request), 'main' (push to the default branch), 'target' (push to targetBranch).",
      },
      targetBranch: {
        type: "string",
        description: "Existing branch to push the work to. Passing it on its own switches afterCompletion to 'target'.",
      },
      repos: {
        type: "array",
        description: "Replaces the task's whole repo list. Each item is a URL string or { url, alias?, branch? }; a repo without a branch uses its default (the owning agent's base branch for it, else the saved one).",
        items: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: { url: { type: "string" }, alias: { type: "string" }, branch: { type: "string" } },
              required: ["url"],
            },
          ],
        },
      },
      repoBranches: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Change the base (clone) branch of repos already on the task, keyed by repo alias or URL, e.g. { \"api\": \"develop\" }. \"\" = the repo's default branch.",
      },
      workload: WORKLOAD_SCHEMA,
      outputType: { type: "string", enum: [...OUTPUT_TYPES], description: "Validated against the workload." },
      workloadOptions: WORKLOAD_OPTIONS_SCHEMA,
      storageInputs: STORAGE_INPUTS_SCHEMA,
      storageOutput: STORAGE_OUTPUT_SCHEMA,
      dependsOnTaskId: { type: "string", description: "Don't run until this task has finished. Empty string removes the dependency." },
      teamId: { type: "string", description: "Run through an agent team (see list_teams). Empty string = single agent." },
      allowSubtasks: { type: "boolean", description: "Let the agent queue follow-up subtasks of its own." },
      ...(CONNECTORS_ENABLED && { connectors: {
        type: ["array", "null"],
        items: { type: "string", enum: [...CONNECTOR_TYPE_IDS] },
        description: "Replaces the connectors the task may use (" + CONNECTOR_TYPE_IDS.join(", ") + "); [] or null = none. Applies from the next run.",
      } }),
      tokenBudget: { type: ["integer", "null"], minimum: 0, description: "Max tokens; 0 or null removes the budget." },
      costBudget: { type: ["number", "null"], minimum: 0, description: "Max spend in USD; 0 or null removes the budget." },
      provider: {
        type: "string",
        description: `AI provider connection id from list_providers, "${SMART_PROVIDER}" for the Smart Provider Picker, or "" for the default provider.`,
      },
      cronExpression: { type: "string", description: "Recurring templates only: new cron schedule, counted from now." },
      maxRuns: { type: ["integer", "null"], minimum: 0, description: "Recurring templates only: cap on runs; 0 or null = unlimited." },
      resetRunCount: { type: "boolean", description: "Recurring templates only: true restarts the run count at 0 (e.g. after it hit maxRuns)." },
      reviewMetadata: REVIEW_METADATA_SCHEMA,
      toolAccess: {
        type: "object",
        additionalProperties: { type: ["boolean", "null"] },
        description: "Per-task external tool overrides, merged onto the current ones: tool id → true (grant), false (deny), null (follow the Settings default). Tools: " +
          AGENT_TOOLS.map((t) => `${t.id} (${t.name})`).join(", ") + ".",
      },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const single = argString(args, "id");
    const many = argStringList(args, "ids");
    if (single && many) throw new McpToolError("Pass either 'id' or 'ids', not both.");
    const ids = [...new Set(many ?? (single ? [single] : []))];
    if (ids.length === 0) throw new McpToolError("'id' (or 'ids') is required.");
    if (ids.length > 100) throw new McpToolError("At most 100 tasks can be edited in one call.");

    const tasks: TaskWithRepos[] = await prisma.task.findMany({ where: { id: { in: ids } }, include: { repos: true } });
    const missing = ids.filter((id) => !tasks.some((t) => t.id === id));
    if (missing.length) throw new McpToolError(`No task found with id ${missing.map((m) => `'${m}'`).join(", ")}. Use list_tasks to find task ids.`);

    // Plan every task first, so a bulk edit fails as a whole instead of half-applying.
    const planned: { task: TaskWithRepos; plan: TaskEditPlan }[] = [];
    const errors: string[] = [];
    for (const id of ids) {
      const task = tasks.find((t) => t.id === id)!;
      try {
        planned.push({ task, plan: planTaskEdit(task, args) });
      } catch (err) {
        if (!(err instanceof McpToolError) || ids.length === 1) throw err;
        errors.push(`${id} (${task.title}): ${err.message}`);
      }
    }
    if (errors.length) throw new McpToolError(`No tasks were changed:\n${errors.join("\n")}`);

    // Every task gets the same arguments, so the referenced ids are the same for all.
    const first = planned[0].plan;
    if (first.dependsOnTaskId) {
      const dep = await prisma.task.findUnique({ where: { id: first.dependsOnTaskId }, select: { id: true } });
      if (!dep) throw new McpToolError(`No task found with id '${first.dependsOnTaskId}' (dependsOnTaskId).`);
    }
    if (first.teamId) {
      const team = await prisma.team.findUnique({ where: { id: first.teamId }, select: { id: true } });
      if (!team) throw new McpToolError(`No team found with id '${first.teamId}'. Use list_teams to find team ids.`);
    }
    if (first.aiProviderId) {
      unwrapCheck(await checkProviderUsable(first.aiProviderId));
      for (const { task } of planned) {
        const model = args.model !== undefined ? argString(args, "model") : task.model;
        await assertModelFits(model, first.aiProviderId, ids.length > 1 ? task : undefined);
      }
    }

    // Workload, output type, plugin fields, storage and team are validated together
    // against the plugin — the same resolveTaskWorkload() PATCH /api/tasks/[id] uses.
    for (const { task, plan } of planned) {
      if (!plan.workload) continue;
      const wl = await resolveTaskWorkload({ ...plan.workload, reviewOnly: Boolean(task.reviewOnly) });
      if (!wl.ok) throw new McpToolError(ids.length > 1 ? `${task.id} (${task.title}): ${wl.message}` : wl.message);
      Object.assign(plan.data, workloadColumns(wl.value));
    }

    // Resolve "use the repo's default branch" before opening the transaction.
    const inputs = await Promise.all(planned.map(async ({ task, plan }) => {
      // A branch the caller changes is no longer the one an agent's settings chose.
      const targetUnchanged = plan.data.targetBranch === undefined || plan.data.targetBranch === task.targetBranch;
      let repos: ({ alias: string; url: string; branch: string | null } & BranchAgents)[] | undefined;
      if (plan.repos) {
        // Repos the caller asked to put on their default branch resolve against the task's
        // agent's settings, then the saved repo's defaultBranch, exactly as they would on create.
        const resolved = await resolveBranchesForTask({
          repos: plan.repos.map((r) => ({ url: r.url, branch: r.branch ?? null })),
          agent: await loadAgentBranches(task.agentId),
        });
        const next = plan.repos.map((r, i) => ({ alias: r.alias, url: r.url, branch: r.branch === undefined ? resolved.repos[i].branch : r.branch }));
        repos = keepBranchAgents(next, task.repos, targetUnchanged)
          .map((r, i) => (plan.repos![i].branch === undefined ? { ...r, branchAgent: resolved.repos[i].branchAgent } : r));
      }
      const data: Prisma.TaskUpdateInput = {
        ...(plan.data as Prisma.TaskUpdateInput),
        ...clearsImmediateStart(plan.data),
        ...(repos
          ? { repos: { deleteMany: {}, create: repos } }
          : !targetUnchanged && { repos: { updateMany: { where: {}, data: { targetBranchAgent: null } } } }),
      };
      return { id: task.id, data, changedFields: [...Object.keys(plan.data), ...(repos ? ["repos"] : [])] };
    }));

    const updated = await prisma.$transaction(
      inputs.map(({ id, data }) => prisma.task.update({ where: { id }, data, include: { repos: true } })),
    );

    if (updated.length === 1) {
      return { updated: true, changedFields: inputs[0].changedFields, task: summarizeTask(updated[0]) };
    }
    return {
      updated: updated.length,
      changedFields: inputs[0].changedFields,
      tasks: updated.map((t: TaskWithRepos) => summarizeTask(t)),
    };
  },
};

const startTaskTool: Tool = {
  name: "start_task",
  title: "Start / re-run a task, or run a recurring task now",
  access: "write",
  // Not idempotent for a recurring template: every call creates another run.
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Queue a task to run now: enables it (if it's in the backlog), clears any schedule or retry backoff and sets it " +
    "pending. Works for backlog tasks and for re-running failed/killed/finished ones. Fails if it's already running, " +
    "and for review-only tasks, which never run. " +
    "Given a recurring template, it works like the app's \"Run now\" button: it creates and queues one new run of that " +
    "schedule and returns the run (task) with fromRecurringTemplate naming the schedule. The template itself is left " +
    "alone: a paused schedule stays paused, and its next scheduled run, runCount and maxRuns don't change. Each call " +
    "on a template creates another run, so calling it twice runs the job twice. " +
    "By default the task queues and waits for a free slot. immediate: true is the app's \"Start immediately\": this one run " +
    "skips the queue, the global, per-repository and hourly limits, and the worker starts it within seconds. " +
    "Use it only when the user asks for the task to start right away or ahead of others. It doesn't stop running tasks, " +
    "and approvals, budgets and provider limits still apply. It fails, naming the other task, while a dependency is unfinished. " +
    "runningOnSameRepository lists other tasks running on the same repository: tell the user both may change the same files.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id, or a recurring template's id to run it once now." },
      immediate: { type: "boolean", description: "true = start it now, ahead of the queue and past the concurrency limits, for this run only. Default false: it queues normally." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    // Starting a template creates a task, so an agent that must ask before creating tasks
    // can't use it to get round that (same check as create_task).
    const immediate = argBoolean(args, "immediate") ?? false;
    const { task, template } = unwrap(await startTask(id, { immediate, beforeCreatingRun: () => assertMayCreateTasks(ctx, "start_task", args) }));
    if (immediate) {
      const sharing = await runningOnSameRepos(prisma, task.id);
      return {
        started: true,
        immediate: true,
        ...(template ? { createdRun: true, fromRecurringTemplate: template } : {}),
        message: template
          ? `Created a new run of the recurring task "${template.title}". The worker will start it within seconds, ahead of the queue. The schedule itself is unchanged.`
          : "The worker will start this task within seconds, ahead of the queue.",
        ...(sharing.length > 0 ? { runningOnSameRepository: sharing } : {}),
        task: summarizeTask(task),
      };
    }
    if (template) {
      return {
        started: true,
        createdRun: true,
        message: `Created a new run of the recurring task "${template.title}" and queued it. The worker will pick it up shortly. The schedule itself is unchanged.`,
        fromRecurringTemplate: template,
        task: summarizeTask(task),
      };
    }
    return { started: true, message: "Task queued. The worker will pick it up shortly.", task: summarizeTask(task) };
  },
};

const cancelTask: Tool = {
  name: "cancel_task",
  title: "Cancel a task",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description:
    "Stop a pending, running, paused or throttled task (same as the Kill button). Work already pushed stays pushed. " +
    "The task can be re-run later with start_task.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      reason: { type: "string", description: "Recorded in the task log." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    const reason = argString(args, "reason");
    unwrap(await killTask(id, `Task cancelled via ${ctx.via ?? `MCP (${ctx.tokenName})`}${reason ? `: ${reason}` : "."}`));
    return { cancelled: true, id };
  },
};

const deleteTaskTool: Tool = {
  name: "delete_task",
  title: "Delete a task",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description:
    "Permanently delete a task (same as the Delete button): its run log, workspace, and uploads/attachments no other " +
    "task uses. Its output files in Files are kept unless deleteOutputs is true (protected files are always kept). " +
    "Deleting a recurring template keeps its past runs. A running task is refused; cancel_task it first. " +
    "Can't be undone: always confirm with the user before calling this.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      deleteOutputs: { type: "boolean", description: "Also delete the task's output files in Files. Default false." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    const deleteOutputs = argBoolean(args, "deleteOutputs") ?? false;
    const deleted = unwrap(await deleteTask(id, { deleteOutputs }));
    console.log(`[mcp] task ${deleted.id} deleted via MCP (${ctx.tokenName})`);
    return { deleted: true, id: deleted.id, title: deleted.title, outputsDeleted: deleteOutputs };
  },
};

const approveTeamStage: Tool = {
  name: "approve_team_stage",
  title: "Approve a team stage",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Decide on a team task that is awaiting_approval: its pipeline stopped after a member marked \"Require approval\" " +
    "(e.g. a Planner) and is waiting for a human before the next member runs. Read the stage's output first with " +
    "get_task (teamProgress: awaitingApproval.files lists the files it wrote, readable with read_task_file) or get_task_logs. decision \"approve\" continues with the next member (feedback = optional " +
    "notes passed to it); \"revise\" re-runs the same member with feedback (required). Only do this when the user asked you to. Refused from a task run's own MCP session for its own task (or a task of its agent).",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      decision: { type: "string", enum: ["approve", "revise"], description: "approve = continue; revise = redo the stage." },
      feedback: { type: "string", description: "Notes for the next member (approve) or the changes wanted (revise)." },
    },
    required: ["id", "decision"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    await assertNotSelfApproval(ctx, { taskId: id }, "approve_team_stage");
    const decision = argString(args, "decision", { required: true });
    if (decision !== "approve" && decision !== "revise") throw new McpToolError("'decision' must be \"approve\" or \"revise\".");
    const result = unwrap(await decideTeamApproval(id, decision, argString(args, "feedback") ?? null));
    return { id, ...result, status: "pending" };
  },
};

const decideToolRequestTool: Tool = {
  name: "decide_tool_request",
  title: "Approve or decline an agent's tool request",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Decide on a task that is awaiting_approval because its agent asked to install missing tools (get_task shows " +
    "them under toolRequest: plugin downloads, pip/npm packages or files, each with the agent's reason). " +
    "\"approve\" downloads them into the worker's shared tools (reused by later tasks) and the task resumes once " +
    "they're installed (if a download fails, the task goes back to the agent with the error on its own, to fix the " +
    "request, ask for an alternative or carry on without). \"deny\" resumes the task without " +
    "them. Only do this when the user asked you to. Refused from a task run's own MCP session for its own task (or a task of its agent).",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      decision: { type: "string", enum: ["approve", "deny"], description: "approve = install then resume; deny = resume without." },
      note: { type: "string", description: "Optional note passed on to the agent." },
    },
    required: ["id", "decision"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    await assertNotSelfApproval(ctx, { taskId: id }, "decide_tool_request");
    const decision = argString(args, "decision", { required: true });
    if (decision !== "approve" && decision !== "deny") throw new McpToolError("'decision' must be \"approve\" or \"deny\".");
    return { id, ...unwrap(await decideToolRequest(id, decision, argString(args, "note") ?? null)) };
  },
};

const sendMessage: Tool = {
  name: "send_task_message",
  title: "Message a task's agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Send instructions to a task's agent, like the chat box on the task page. Running → delivered to the live " +
    "session. Paused/throttled → added to its context for when it resumes. Finished (completed, failed, killed…) → " +
    "the message becomes a follow-up run of the task, which is re-queued. On a team task, `member` addresses one " +
    "team member: a finished task re-runs from that member onward (earlier members' work is kept, not re-run), a " +
    "running one hands the message over when that member's stage runs. Without `member`, a follow-up re-runs the " +
    "whole team from the first member.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      message: { type: "string", description: "What to tell the agent." },
      member: { type: "string", description: "Team tasks only: the team member's name (or id) to address. Omit for the whole team." },
      provider: {
        type: "string",
        description: `Follow-ups to a finished task only: switch the run to this AI provider connection id (from list_providers), "${SMART_PROVIDER}" for the Smart Provider Picker, or "" for the default provider. Omit to keep the current one.`,
      },
      model: { type: "string", description: "Follow-ups only: model for this and later runs. 'smart' = picked per task by size; empty string = provider default. Omit to keep the current one." },
      effort: { type: "string", enum: [...EFFORT_LEVELS, SMART_CHOICE, ""], description: "Follow-ups only: thinking effort for this and later runs. Empty string = provider default. Omit to keep the current one." },
    },
    required: ["id", "message"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const message = argString(args, "message", { required: true });
    const member = argString(args, "member") ?? null;
    const settings: FollowUpSettings = {};
    if (args.provider !== undefined) {
      const provider = argString(args, "provider") ?? "";
      if (provider === SMART_PROVIDER) settings.useSmartProvider = true;
      else settings.aiProviderId = provider.trim() || null;
    }
    if (args.model !== undefined) settings.model = argString(args, "model") || null;
    if (args.effort !== undefined) settings.effort = argString(args, "effort") || null;
    const outcome = unwrap(await sendTaskMessage(id, message, { member, settings: Object.keys(settings).length > 0 ? settings : null }));
    const explanation = {
      sent: "Delivered to the running agent.",
      queued: "The task is paused. The message was added to its context and will be used when it resumes.",
      requeued: "The task had finished, so it was re-queued with your message as its new instructions.",
    }[outcome.mode];
    return { ok: true, mode: outcome.mode, message: explanation };
  },
};

const reviewTask: Tool = {
  name: "review_task",
  title: "Review a task (approve / request changes)",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Record a review decision on a finished task. 'approve' marks it reviewed and moves it to Done on the board " +
    "(it does not merge any PR). 'request_changes' re-runs the agent with your feedback as new instructions, " +
    "continuing on the task's existing branch/PR so the fix lands as new commits. 'reopen' moves a Done task back " +
    "to In Review. Inspect the task with get_task first. On a review-only task (reviewOnly: true) approve and reopen work " +
    "the same way, but request_changes is refused: there's no agent run to continue; create a normal task that works " +
    "on the referenced branch instead. For a task whose agent wrote an output/manifest.json (video and other file " +
    "deliverables, see get_task outputManifest), pass 'files' instead of 'decision' to approve or request changes on " +
    "individual deliverables: requesting changes on any file re-runs the task in its workspace with your comments (a team " +
    "task resumes at the stage that produced the file); approving every file moves it to Done. Refused from a task run's own " +
    "MCP session for its own task (or a task of its agent): an agent never reviews its own work.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id." },
      decision: { type: "string", enum: ["approve", "request_changes", "reopen"], description: "Whole-task decision. Omit when passing 'files'." },
      files: {
        type: "array",
        description: "Per-deliverable decisions: [{ file: \"final.mp4\", decision: \"approved\" | \"changes_requested\", comment? }]. comment is required for changes_requested.",
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            decision: { type: "string", enum: ["approved", "changes_requested"] },
            comment: { type: "string" },
          },
          required: ["file", "decision"],
        },
      },
      feedback: {
        type: "string",
        description: "Required for request_changes (the agent's instructions). For approve/reopen it's appended to the task notes.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    await assertNotSelfApproval(ctx, { taskId: id }, "review_task");
    if (args.files !== undefined) {
      if (args.decision !== undefined) throw new McpToolError("Pass either 'decision' (the whole task) or 'files' (per deliverable), not both.");
      if (!Array.isArray(args.files)) throw new McpToolError("'files' must be an array.");
      const r = unwrap(await reviewTaskFiles(id, args.files as FileReviewInput[]));
      return {
        ok: true,
        message: r.requeued
          ? `Changes requested. The task was re-queued${r.resumeStage ? ` and its team resumes at the "${r.resumeStage}" stage` : ""}.`
          : r.allApproved
            ? "Every deliverable approved. The task moved to Done."
            : "Decisions recorded.",
        task: summarizeTask(r.task),
      };
    }
    const decision = argEnum(args, "decision", ["approve", "request_changes", "reopen"] as const);
    if (!decision) throw new McpToolError("'decision' (or 'files') is required.");
    const feedback = argString(args, "feedback");
    await requireTask(id);
    const updated = unwrap(await reviewTaskAction(id, decision, feedback, `MCP · ${ctx.tokenName}`));
    if (decision === "request_changes") {
      return {
        ok: true,
        decision,
        message: updated.branchName
          ? `Changes requested. The agent will continue on branch ${updated.branchName}.`
          : "Changes requested. The task was re-queued with your feedback.",
        task: summarizeTask(updated),
      };
    }
    return {
      ok: true,
      decision,
      message: decision === "approve" ? "Marked as reviewed (moved to Done)." : "Moved back to In Review.",
      task: summarizeTask(updated),
    };
  },
};

const getDocs: Tool = {
  name: "get_docs",
  title: "Read the Task Manager docs",
  access: "read",
  description:
    "The Task Manager's own documentation, as markdown with links and examples for this deployment: the REST API, " +
    "the OpenAI/Anthropic-compatible API (use the Task Manager as a drop-in LLM endpoint), this MCP server, workload " +
    "plugins and storage connections, and (while enabled) the video and design workflows. " +
    "Call it without a topic to list the topics, then with one to read it. Use it to answer setup questions or to " +
    "write code that integrates with the Task Manager.",
  inputSchema: {
    type: "object",
    properties: {
      topic: {
        type: "string",
        enum: DOCS_TOPIC_IDS,
        description: "Which page to read. Omit to list the topics with a one-line summary each.",
      },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const topic = argEnum(args, "topic", DOCS_TOPIC_IDS);
    if (!topic) return { topics: docsTopicIndex(ctx.origin, ctx.enabledPlugins) };
    // MCP_TOOLS is read at call time, so get_docs documents every tool including itself.
    const doc = renderDocsTopic(topic, ctx.origin, { tools: MCP_TOOLS, prompts: MCP_PROMPTS }, ctx.enabledPlugins);
    if (!doc) throw new McpToolError(`The '${topic}' topic needs its workload plugin enabled. See get_docs with no topic for what's available.`);
    return doc;
  },
};

export const MCP_TOOLS: Tool[] = [
  listTasks,
  getTask,
  getTaskLogs,
  getTaskStats,
  listTaskFiles,
  readTaskFile,
  getDownloadUrl,
  // The Files section and plugin tools (all read): list_files, search_files, get_file_info, read_file,
  // list_agent_tools, get_plugin_status.
  ...FILES_TOOLS,
  // Saved repositories: list_repositories (read); add_repository, update_repository, remove_repository (write).
  ...REPO_TOOLS,
  // Repo memory: list_repo_memory (read); add_repo_memory, update_repo_memory, delete_repo_memory (write).
  ...MEMORY_TOOLS,
  // User preferences: list_user_preferences (read); add_user_preference, update_user_preference,
  // delete_user_preference (write).
  ...PREFERENCE_TOOLS,
  // Rule suggestions (repeated review feedback → a permanent rule): list_rule_suggestions (read);
  // accept_rule_suggestion, dismiss_rule_suggestion, snooze_rule_suggestion (write).
  ...SUGGESTION_TOOLS,
  // Suggested tasks (to-dos agents propose): list_task_proposals (read);
  // accept_task_proposal, dismiss_task_proposal (write).
  ...TASK_PROPOSAL_TOOLS,
  // Agents (long-lived, goal-driven owners of tasks): list_agents, get_agent, list_agent_cycles,
  // get_agent_memory, list_mcp_servers, list_secrets (read); create_agent, update_agent, wake_agent, give_agent_task,
  // pause_agent, resume_agent, set_agent_metric, delete_agent, update_agent_memory,
  // propose_memory_note, grant_agent_secret, revoke_agent_secret (write).
  ...AGENT_MCP_TOOLS,
  // The Inbox (everything waiting for a human): list_inbox, get_inbox_item (read); decide_inbox_item (write).
  ...INBOX_TOOLS,
  // The platform assistant's chats: list_chats, get_chat (read); send_chat_message (write; left
  // out of the assistant chat itself — CHAT_EXCLUDED_TOOLS).
  ...CHAT_TOOLS,
  // Recent tasks and their per-user pins: list_recent (read);
  // pin_item, unpin_item (write).
  ...RECENT_TOOLS,
  // Approval rules (risky actions wait for the user): list_approval_rules, list_approval_decisions
  // (read); create_approval_rule, update_approval_rule, delete_approval_rule, decide_approval_request (write).
  ...APPROVAL_TOOLS,
  // Agent teams: list_teams, get_team (read); create_team, update_team, delete_team, add_team_member,
  // update_team_member, remove_team_member, reorder_team_members (write).
  ...TEAM_TOOLS,
  listStorageConnections,
  listProviders,
  updateProviderTool,
  getDocs,
  createTask,
  updateTask,
  createUploadTool,
  // Writing to Files: create_folder, upload_files, delete_file, move_file (write).
  ...FILES_WRITE_TOOLS,
  startTaskTool,
  cancelTask,
  deleteTaskTool,
  approveTeamStage,
  decideToolRequestTool,
  sendMessage,
  reviewTask,
  // Skills Library: list_skills, get_skill, get_skill_file (read); create_skill, update_skill, delete_skill, add_skill_file, remove_skill_file (write).
  ...SKILL_TOOLS,
  // Voice (the built-in writing-style skill): get_voice, start_voice_onboarding (read);
  // draft_voice_skill, update_voice, rollback_voice, learn_voice_from_edit (write).
  ...VOICE_TOOLS,
];

// ---------------------------------------------------------------------------
// Prompts — canned workflows the user can pick from their MCP client's menu
// (e.g. "/mcp__task-manager__review_task" in Claude Code).
// ---------------------------------------------------------------------------

export const MCP_PROMPTS: McpPromptDefinition[] = [
  {
    name: "review_task",
    title: "Review a task",
    description: "Inspect a finished task (description, logs, PR, test plan) and recommend approve or request changes.",
    access: "read",
    arguments: [{ name: "taskId", description: "The task to review.", required: true }],
    render: ({ taskId }) =>
      `Review task ${taskId} from the AI Task Manager.\n\n` +
      `1. Call get_task with id "${taskId}" (logLines: 60) and read the description, context, PR summary, test plan, ` +
      `CI/merge state and any errors.\n` +
      `2. If something looks off, use get_task_logs (e.g. levels ["error"]) to dig in.\n` +
      `3. Summarise what the agent did, whether it fully met the request, and any risks or gaps.\n` +
      `4. Recommend either approving it or requesting specific changes (draft the feedback). ` +
      `Don't call review_task until I confirm.`,
  },
  {
    name: "board_summary",
    title: "Summarise the board",
    description: "What's running, queued, waiting for review and recently failed.",
    access: "read",
    render: () =>
      `Give me a status update on the AI Task Manager.\n\n` +
      `Call get_task_stats, then list_tasks for the in_progress, in_review and todo board columns (limit 10 each). ` +
      `Summarise: what's running now, what's waiting for my review (oldest first), what's queued next, and anything ` +
      `that failed recently with a one-line reason for each (use get_task_logs with levels ["error"] if needed). Keep it short.`,
  },
  {
    name: "triage_failures",
    title: "Triage failed tasks",
    description: "Find recently failed tasks, explain why each failed and suggest a fix.",
    access: "read",
    arguments: [{ name: "since", description: "ISO date; only failures created after this (default: last 7 days)." }],
    render: ({ since }) =>
      `Triage failed tasks in the AI Task Manager${since ? ` created since ${since}` : " from the last 7 days"}.\n\n` +
      `Use list_tasks with status ["failed", "timedout"]${since ? ` and createdAfter "${since}"` : ""}. For each, read ` +
      `get_task_logs (levels ["error", "system"], limit 50) and explain the root cause in one or two sentences. ` +
      `Group failures with the same cause, and suggest whether to re-run as-is (start_task), re-run with extra ` +
      `instructions (send_task_message), or fix something in settings first. Don't change anything until I confirm.`,
  },
  {
    name: "plan_tasks",
    title: "Break a goal into tasks",
    description: "Turn a larger goal into a set of well-scoped tasks and create them after you approve the plan.",
    access: "write",
    arguments: [
      { name: "goal", description: "What you want to achieve.", required: true },
      { name: "repo", description: "Repository URL (see list_repositories)." },
    ],
    render: ({ goal, repo }) =>
      `Help me turn this goal into tasks for the AI Task Manager:\n\n${goal}\n\n` +
      `${repo ? `Target repository: ${repo}\n\n` : "Call list_repositories to pick the right repository.\n\n"}` +
      `Propose a short list of independent, well-scoped tasks (title + agent-facing description each, and which ones ` +
      `must run after another). Check list_tasks for existing tasks that already cover any of it. Wait for my ` +
      `approval, then create them with create_task (use dependsOnTaskId for ordering).`,
  },
];

export const MCP_INSTRUCTIONS = [
  "You are connected to an AI Task Manager: a queue of tasks that AI agents run — mostly coding work against Git repositories, plus any enabled workload plugins (general, design, video). Each task has a workload; list_storage_connections shows the S3 buckets tasks can read from and write to.",
  "Each task has a description (the agent's instructions), optional context, repos, and a status: pending (queued), " +
    "running, paused/throttled (waiting on a rate limit), awaiting_approval (a team pipeline waiting for a human to " +
    "approve a stage), completed, no_changes, failed, killed or timedout. " +
    "On the board, tasks sit in To Do, In Progress, In Review (finished, awaiting a human) or Done.",
  "To answer questions, use list_tasks (search/filter), get_task (full details + recent logs), get_task_logs, " +
    "get_task_stats, and list_task_files/read_task_file for file outputs. Cite task ids and titles in answers.",
  "To see what's in Files — task outputs, the user's own files, Agent tools and the Library — use list_files " +
    "(top level by default; path 'Agent tools/Library' for the Library) and search_files to find a file by name; " +
    "get_file_info gives one item's details (a Library file's description, workloads and who saved it) and read_file " +
    "reads a text file. list_agent_tools shows the plugin downloads and approved packages; to check whether a " +
    "workload (e.g. video) is ready to run tasks and which tools it's missing, use get_plugin_status. Any file these " +
    "return can be downloaded with get_download_url's fileId (ask the user first). With write access, " +
    "create_folder and upload_files add to Files, move_file renames or moves a file or folder, and delete_file " +
    "deletes one permanently (a non-empty folder only with recursive: true; protected items and the system folders " +
    "are refused). Deletion can't be undone: confirm with the user first, naming what will be deleted, and prefer " +
    "move_file to fix a misnamed folder.",
  "When a task produced output files, get_task returns them (outputFiles) with a downloadOffer: ask the user whether " +
    "they want them downloaded, and only if they say yes, call get_download_url and run the curl command it returns.",
  "Recurring tasks are templates that spawn a run each time their cron schedule fires: list them with list_tasks " +
    "recurringTemplates: true, and their runs with recurringTemplateId.",
  "To leave a reminder to review work done elsewhere (a hand-pushed commit, another session), create_task with " +
    "reviewOnly: true and reviewMetadata (repo, branch, commits, prUrl): it goes straight to In Review and never runs.",
  "For questions about the Task Manager itself (setup, the REST API, the OpenAI/Anthropic-compatible endpoint, " +
    "this MCP server), read its docs with get_docs instead of guessing.",
  "Repositories saved on the Repositories page carry per-repo task defaults (branch, after-completion mode, " +
    "priority, team, …): list_repositories reads them, and add_repository, update_repository and remove_repository " +
    "manage them. Removing a repository only removes the saved entry, never task history. list_repositories also " +
    "returns recentRepositories: repos recent tasks used that were never saved (saved: false, no per-repo defaults) — " +
    "look there when the user names a repo that isn't saved, before asking for its URL.",
  "Each saved repository has a memory: short lessons learned from reviews (and ones the user adds), injected into " +
    "its later tasks within a token budget. list_repo_memory reads them; add_repo_memory, update_repo_memory " +
    "(edit, pin, archive) and delete_repo_memory manage them; update_repository memoryEnabled switches it per repo.",
  "Agents can propose to-do tasks instead of creating them (suggested tasks). list_task_proposals reads them; " +
    "accept_task_proposal turns one into a task (queued at once; start: false leaves it in the backlog) and dismiss_task_proposal " +
    "declines it with an optional reason. Repositories have no suggested-task scans, default connectors or approval " +
    "rules of their own: proposing work, connectors (MCP servers, list_mcp_servers) and guardrails are set on agents (create_agent, update_agent, " +
    "create_approval_rule with scope agent), and Vault secrets are granted to them with grant_agent_secret / revoke_agent_secret.",
  "Agent teams are ordered pipelines of agents (e.g. Planner → Coder → Tester) a task can run through (teamId): " +
    "list_teams/get_team read them, and create_team (optionally with its members, in order), update_team, " +
    "delete_team, add_team_member, update_team_member, remove_team_member and reorder_team_members create and edit " +
    "them. A member with requiresApproval pauses the pipeline after its stage until approved (approve_team_stage).",
  "The Skills Library holds reusable agent instructions: list_skills/get_skill read them, and create_skill, " +
    "update_skill and delete_skill manage manual ones. A skill can have attached files (pictures, templates, scripts): get_skill lists them, get_skill_file " +
    "reads one, add_skill_file and remove_skill_file change them. Skills synced from a Git repository are read-only.",
  "The built-in Voice skill describes how the user writes. Read it with get_voice whenever you write emails, posts, replies " +
    "or captions as the user. If it isn't set up, offer start_voice_onboarding (ask its questions, collect 3–5 samples, then " +
    "draft_voice_skill). When the user edits text you wrote for them, call learn_voice_from_edit with before/after — the " +
    "proposed rule waits in the Inbox for their approval. rollback_voice restores an earlier version.",
  "AI provider connections (Settings → AI): list_providers reads them (never credentials), and update_provider changes " +
    "one's name, defaultModel (one of its models; null = the provider's default), enabled, isDefault, inSmartPicker or " +
    "usageCapPercent. API keys and sign-ins are only changed in Settings → AI.",
  "To change things: create_task, update_task, start_task, cancel_task, delete_task, approve_team_stage, send_task_message, review_task, decide_inbox_item. " +
    "Confirm with the user before cancelling or deleting tasks or teams, or creating more than a couple of tasks at once.",
].join("\n\n");

export function mcpServerConfig(): McpServerConfig<McpToolContext> {
  return {
    tools: MCP_TOOLS,
    prompts: MCP_PROMPTS,
    instructions: MCP_INSTRUCTIONS,
    onError: (err, tool) => console.error(`[mcp] tool ${tool} failed:`, err),
  };
}

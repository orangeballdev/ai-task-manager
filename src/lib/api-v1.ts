// Shared response shaping for the public API (src/app/api/v1/*). Keeping this in one
// place means every v1 route returns the same task shape, and internal-only columns
// (workspacePath, systemPrompt, prompt-builder internals, etc.) never leak into the
// public contract just because a new field got added to the Task model.
import { taskMemoryStats } from "./repo-memory";
import { taskPreferenceStats } from "./user-preferences";
import { normalizeConnectorSelection } from "./connectors/registry";
import type { Task, TaskRepo } from "@/generated/prisma/client";
import { readReviewMetadata, type ReviewMetadata } from "@/lib/review-only";

export interface PublicTaskRepo {
  alias: string;
  url: string;
  branch: string | null;
}

export interface PublicTask {
  id: string;
  title: string;
  description: string;
  context: string | null;
  status: string;
  outputType: string;
  /** Workload plugin id (coding, general, design, video, …). */
  workload: string;
  workloadOptions: Record<string, unknown> | null;
  storageInputs: unknown[] | null;
  storageOutput: Record<string, unknown> | null;
  /** Objects uploaded to remote storage after the run (no credentials). */
  remoteOutputs: Record<string, unknown> | null;
  /** Deliverables the agent listed in output/manifest.json, and their per-file review state. */
  outputManifest: Record<string, unknown> | null;
  fileReviews: Record<string, unknown> | null;
  /** The task this one was created from ("Implement this design"). */
  sourceTaskId: string | null;
  priority: string;
  effort: string | null;
  /** Explicit per-task tool grants/denials; tools absent follow the global default. */
  toolAccess: Record<string, boolean> | null;
  /** Connector types the task may use (Settings → Connectors), e.g. ["gmail"]. */
  connectors: string[];
  /** Whether the agent may queue subtasks of its own. */
  allowSubtasks: boolean;
  /** Set on tasks that were created as a subtask of another task. */
  parentTaskId: string | null;
  /** The agent that owns the task (GET /api/v1/agents), or null. */
  agentId: string | null;
  repos: PublicTaskRepo[];
  branchName: string | null;
  commitSha: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prUrls: Record<string, { url: string; number?: number; merged?: boolean }> | null;
  /** Uncached input tokens, summed over every run of the task. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  estimatedCost: number | null;
  /** Repo memory overhead: lesson tokens injected into the latest run, extraction calls. Null when unused. */
  memory: ReturnType<typeof taskMemoryStats>;
  preferences: ReturnType<typeof taskPreferenceStats>;
  retryCount: number;
  labels: string[] | null;
  notes: string | null;
  /** In Review / Done state the board shows ("in_review", "done" or null). */
  reviewStatus: string | null;
  /** A review-only ticket: created straight into In Review, never runs an agent. */
  reviewOnly: boolean;
  /** Repo, branch, commit SHAs and PR link attached for review (any field may be empty). */
  reviewMetadata: ReviewMetadata;
  createdAt: string;
  updatedAt: string;
}

function safeJsonParse<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export function serializeTask(task: Task & { repos?: TaskRepo[] }): PublicTask {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    context: task.context,
    status: task.status,
    outputType: task.outputType,
    workload: task.workload ?? "coding",
    workloadOptions: safeJsonParse(task.workloadOptions),
    storageInputs: safeJsonParse(task.storageInputs),
    storageOutput: safeJsonParse(task.storageOutput),
    remoteOutputs: safeJsonParse(task.remoteOutputs),
    outputManifest: safeJsonParse(task.outputManifest),
    fileReviews: safeJsonParse(task.fileReviews),
    sourceTaskId: task.sourceTaskId ?? null,
    priority: task.priority,
    effort: task.effort,
    toolAccess: safeJsonParse<Record<string, boolean>>(task.toolAccess),
    connectors: normalizeConnectorSelection(task.connectors),
    allowSubtasks: task.allowSubtasks,
    parentTaskId: task.parentTaskId,
    agentId: task.agentId ?? null,
    repos: (task.repos ?? []).map((r) => ({ alias: r.alias, url: r.url, branch: r.branch ?? null })),
    branchName: task.branchName,
    commitSha: task.commitSha,
    prUrl: task.prUrl,
    prNumber: task.prNumber,
    prUrls: safeJsonParse(task.prUrls),
    inputTokens: task.inputTokens,
    outputTokens: task.outputTokens,
    cacheReadTokens: task.cacheReadTokens,
    cacheCreationTokens: task.cacheCreationTokens,
    estimatedCost: task.estimatedCost,
    memory: taskMemoryStats(task),
    preferences: taskPreferenceStats(task),
    retryCount: task.retryCount,
    labels: safeJsonParse(task.labels),
    notes: task.notes,
    reviewStatus: task.reviewStatus,
    reviewOnly: task.reviewOnly,
    reviewMetadata: readReviewMetadata(task),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

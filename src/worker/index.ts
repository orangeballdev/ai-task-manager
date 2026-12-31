// Must stay first: patches `http` before any HTTP client loads (see the module).
import { ISOLATION_PROMPT } from "../lib/agent-sandbox";
import { isolationStatus, isolationWarning, sandboxCommand, spawnAgent } from "../lib/agent-sandbox-runtime";
import { budgetTokensOf } from "../lib/token-budget";
import "../lib/otel-preload";
import { createRunsFromTemplate } from "../lib/task-actions";
import { recordAgentFeedback } from "../lib/agent-self-review-store";
import "dotenv/config";
// After dotenv so proxy variables from .env count: routes every fetch through HTTP(S)_PROXY.
import "../lib/proxy-preload";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client";
import path from "path";
import fs from "fs";
import { ensureSqliteWalMode } from "../lib/sqlite-pragmas";
import { CronExpressionParser } from "cron-parser";
import { createProvider } from "../lib/providers/index";
import type { Provider, ExecutionResult, MessageFetcher, CancelChecker, TokenUpdateCallback } from "../lib/providers/index";
import { cloneRepo, createAndCheckoutBranch, branchName, commitAll, pushBranch, generatePRSummary, safeEnv, gitOptions, openRepo, pullAndSyncWorkingRepo, rebaseOntoBase, syncWithBaseBranch, resolveRepoHadChanges, EMPTY_REPO_BASELINE, countCommitsAheadOfBase, resolveBaseBranch, verifyBranchPushed, remoteBranchExists, remoteUrlHasBranch, remoteHeadSha, RemoteBranchConflictError } from "../lib/git";
import { copyTaskRepo, missingBranchMessage, requiredBranches } from "../lib/task-branches";
import { loadGitCredentials, loadGitProviderSettings } from "../lib/git-auth";
import { resolvePrHost, createPullRequest, findOpenPullRequest, commentOnPullRequest } from "../lib/pr-creator";
import { syncTaskPRStatuses } from "../lib/pr-sync";
import { parsePRUrls, parseCommitShas } from "../lib/git-urls";
import { decidePrAction, decidePushAction } from "../lib/pr-decision";
import { REBASE_MARKER, REVIEW_PR_MARKER } from "../lib/review-pr";
import { pollPrReviewIntegrations, postPolledReview } from "../lib/pr-review-runtime";
import { reportIssueTaskOutcomes } from "../lib/issue-tasks-runtime";
import { issueForTask } from "../lib/pr-review-store";
import { closingLine } from "../lib/issue-tasks";
import { buildPrompt, extractTestPlan } from "../lib/prompt-builder";
import { recordInjection, selectLessonsForTask } from "../lib/repo-memory-store";
import { injectionLogLine } from "../lib/repo-memory";
import { triggerMemoryExtraction } from "../lib/repo-memory-runtime";
import { recordPreferenceInjection, selectPreferencesForTask } from "../lib/user-preferences-store";
import { PR_TITLE_INSTRUCTION, bodyHash, extractPrTitle, preferenceInjectionLogLine, stripPrTitleLine } from "../lib/user-preferences";
import { resolveTaskOwnerId } from "../lib/ssh-keys-store";
import { isFileBasedOutput, isReadOnlyOutput } from "../lib/output-type";
import { getRepoDest, getWorkspacePath, ensureWorkspace } from "../lib/workspace";
import { runCleanup } from "../lib/cleanup";
import { sweepWorkspaces } from "../lib/workspace-cleanup-store";
import { addUsage, findPricing, isSubscriptionProvider, usageCost, ZERO_USAGE, type TokenUsage } from "../lib/token-cost";
import { parseCustomPricing, type CustomPricing } from "../lib/custom-pricing";
import { recordProviderAuthFailure } from "../lib/provider-auth-otel";
import { markProviderAuthFailed, clearProviderAuthFailed } from "../lib/provider-auth-state";
import { getNotificationSettings, sendTaskNotification, sendProviderAuthFailureNotification, sendEmailTaskResultReply, getAppHost } from "../lib/notifications";
import { extractOAuthAccessToken, extractExpiresAt, isUsageExhausted, describeUsageExhaustion, detectUsageLimit, usageResetTime, readCliExtraUsage, creditGateMayBeStale, isOverUsageCap, withLastKnownUsage } from "../lib/health-check";
import { decisionMetrics, getProviderUsage } from "../lib/provider-usage-cache";
import { revalidateProviderThrottle } from "../lib/provider-throttle";
import { enforceUsageCap, describeUsageCapHit } from "../lib/usage-cap";
import { comparePriorityThenPosition } from "../lib/priority";
import { immediateStartMessage } from "../lib/immediate-start";
import { START_LOG_PREFIX, claimTask, immediateTaskWhere, limitsBypassedBy, tasksStartedInLastHour } from "../lib/immediate-start-store";
import { hasReachedRunLimit } from "../lib/max-runs";
import { getSavedRepos } from "../lib/repos";
import { ensureRepoSettingsRemoved } from "../lib/repo-settings-removal-runtime";
import { runAgentCycleTick } from "../lib/agents-store";
import { proposalRevisionTick } from "../lib/proposal-revision-store";
import {
  availableTaskSlots,
  buildRepoConcurrencyLimits,
  countTasksPerRepo,
  isAgentPlanningRun,
  planningRunIndex,
  repoLimitWaitMessage,
  selectTasksWithinRepoLimits,
  type ConcurrencyTask,
  type PlanningRunCandidate,
  PARKED_TASK_STATUSES,
} from "../lib/repo-concurrency";
import { shouldResumeTask } from "../lib/resume";
import { readVerifications } from "../lib/verification-state";
import type { ProviderHealthStatus, HealthCheckCache } from "../lib/health-check";
import { runHailMaryDetector } from "../lib/hail-mary";
import { DEFAULT_ASSISTANT_MODEL, DEFAULT_CODEX_MODEL } from "../lib/models";
import { codexAuthFile, findCodexBinary, resolveCodexHome, extractCodexExpiresAt, CODEX_NOT_FOUND_MESSAGE } from "../lib/providers/codex-exec";
import { syncCredentialsToDisk, canAdoptDiskCredentials } from "../lib/providers/cli-credentials";
import { CliProvider } from "../lib/providers/cli";
import { buildSessionResumeMessage, planSessionResume, resumeContextSections, shouldKeepSession, storedAgentSession } from "../lib/providers/cli-session";
import { effectiveClaudeConfigDir, prepareSessionForResume } from "../lib/providers/cli-session-runtime";
import { getProvider, findHandOffProvider, findSoonestThrottledProvider, providerUnavailableMessage, isProviderPinned, resolveAutoSwitch, releaseSmartTasksWaitingOnThrottle } from "../lib/smart-provider";
import { isRestartPending, restartForRestore } from "../lib/restart-signal";
import { integrationsInWorker } from "../lib/deployment";
// Pure vendor/model helper — lives next to the Slack proposal code that first needed it,
// but the "don't send a gpt-* id to an Anthropic connection" rule is not Slack-specific.
import { modelFitsProvider } from "../lib/slack-provider";
import { prepareAgentTools, type PreparedAgentTools } from "../lib/agent-tools-runtime";
import { applyEnvOverlay } from "../lib/agent-tools";
import { agentBaseEnv } from "../lib/agent-env";
import { backupDatabaseIfDue } from "../lib/db-backup-runtime";
import { testDatabaseProblem } from "../lib/test-db-guard";
import { prepareMcpServers, type PreparedMcpServers } from "../lib/mcp-servers-runtime";
import { prepareConnectors, type PreparedConnectors } from "../lib/connectors/mcp-host-runtime";
import { prepareVaultSecrets, redactTaskLog, redactTaskValues, releaseVaultRun } from "../lib/vault/runtime";
import { VAULT_KEY_ENV_VARS } from "../lib/vault/store";
import { initTelemetry } from "../lib/otel";
import { registerDbSizeGauges, withDbTelemetry } from "../lib/db-telemetry";
import { agentRunErrorType } from "../lib/gen-ai-telemetry";
import { AUTOCOMPACT_SETTING_KEY, autoCompactEnv, resolveAutoCompactWindow } from "@/lib/auto-compact";
import { describeCompactionPlan } from "@/lib/context-compaction";
import { emitTaskLog, genAiProviderName, registerWorkerGauges, traceTaskRun, markSpanFailed, recordTaskMessagePrompt, withAgentSpan, withTaskSpan, type AgentSpanInfo } from "./telemetry";
import { AWAITING_APPROVAL_STATUS, MAX_STAGE_OUTPUT_CHARS, markStageAwaitingApproval, markStageCompleted, markStageEnded, markStageRunning, markStageRunSettings, memberLogPrefix, parseTeamProgress, planTeamResume, serializeTeamProgress, stageNeedsApproval, startTeamProgress, type TeamProgress } from "../lib/team-progress";
import { SUBTASKS_FILE, SUBTASKS_PROCESSED_FILE, buildSubtaskContext, buildSubtasksPromptSection, parseSubtaskRequests } from "../lib/subtasks";
import { copyAttachmentsToWorkspace } from "../lib/attachments";
import { runnableTaskWhere } from "../lib/review-only";
import { WORKER_ID, probeCapabilities, writeHeartbeat } from "./capabilities";
import {
  applyToolsEnvironment,
  componentPromptDetails,
  currentComponentStatuses,
  reconcileComponents,
  refreshInstalledComponents,
} from "./components";
import { buildInstalledToolsPrompt } from "../lib/plugin-components";
import { advanceToolRequests, collectToolRequest, toolRequestPromptSections } from "./tool-requests";
import {
  approvalPromptSections,
  collectAgentApprovalRequests,
  mcpToolGate,
  connectorApprovalGate,
  deniedSecretOverrides,
  preRunApprovalGate,
  pushApprovalGate,
  pushOnlyApproval,
  type GateTask,
} from "../lib/approval-gates-runtime";
import { latestRunStart } from "../lib/run-history-runtime";
import { isInternalPlanningRun } from "../lib/approval-rules";
import { buildRunFlagPromptSection } from "../lib/run-flags";
import { closeStaleRunFlags, collectRunFlag, settleEarlierRunFlags, type CollectedRunFlag } from "../lib/run-flags-store";
import { buildLibraryPrompt, buildLibrarySaveSection, libraryFilesForWorkload, LIBRARY_SAVE_FILE, LIBRARY_SAVE_PROCESSED_FILE, parseLibrarySaveRequests } from "../lib/library";
import { getLibraryDir, libraryFilePath, listLibraryFiles, presentOnDisk, saveLibraryFileFromPath } from "../lib/library-store";
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_PING_MS, HEARTBEAT_STALE_MS, runnableWorkloads } from "../lib/capabilities";
import { getEnabledPlugins, seedEnabledStarterTeams } from "../lib/workload-settings";
import { getWorkloadRuntime } from "../plugins/runtime";
import { materializeSourceTaskFiles } from "../lib/design-handoff-runtime";
import { HANDOFF_DIR } from "../lib/design-handoff";
import { stageReferencedFiles, startFileRequestWatcher } from "../lib/file-refs-runtime";
import { recordLibraryFileAccess } from "../lib/file-access";
import { buildFileRequestsSection } from "../lib/file-refs";
import { workloadPluginOrDefault } from "../plugins/registry";
import { formatBytes, parseRemoteOutputs, readStoredStorageSpec } from "../lib/storage";
import { stageStorageInputs, uploadStorageOutputs, saveOutputDirToFiles } from "../lib/storage-runtime";
import { BACKGROUND_GRACE_ENV, BACKGROUND_GRACE_SETTING_KEY, resolveBackgroundGraceMinutes } from "../lib/providers/cli-background";
import { hasOutputFiles, publishTaskOutputs } from "../lib/output-publish";
import { LONG_RUNNING_COMMANDS_GUIDANCE } from "../plugins/shared-prompts";
import { teamStageFilesNote } from "../lib/stage-files";
import { collectStageFiles } from "../lib/stage-files-runtime";
import { syncDueSkillRepos } from "../lib/skills-sync";
import { applyRequestedSkillUpdates, stageSkillsForTask } from "../lib/skills-runtime";
import { resolveVoiceForTask } from "../lib/voice-store";
import {
  classifyTask,
  describeSmartPick,
  parseSmartModelSettings,
  pickTeamStage,
  resolveSmartChoices,
  planSmartRun,
  SMART_MODEL_PICKER_SETTING,
  COMPLEXITY_LABELS,
  type Classification,
  type SmartPick,
} from "../lib/smart-model";
import { describeStageRun, memberWantsSmartEffort, resolveStageRun, type StageRunSettings } from "../lib/stage-run-settings";
import { effectiveTierModels, normalizeModelTier } from "../lib/model-tiers";
import { planningRunModel } from "../lib/agents";
import { normalizeEffort } from "../lib/effort";
import { claudeEntrypointEnv } from "@/lib/claude-entrypoint";
import { undeliveredMessagesNote } from "@/lib/live-message";

function resolveDbPath(): string {
  const rawUrl = process.env.DATABASE_URL ?? "file:./data/dev.db";
  const filePath = rawUrl.startsWith("file:") ? rawUrl.slice(5) : rawUrl;
  return path.resolve(filePath);
}

function createPrisma() {
  const resolvedPath = resolveDbPath();
  const problem = testDatabaseProblem(resolvedPath);
  if (problem) throw new Error(problem);
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  ensureSqliteWalMode(resolvedPath);
  const adapter = new PrismaBetterSqlite3({ url: resolvedPath });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return withDbTelemetry(new (PrismaClient as any)({ adapter }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prisma: any = createPrisma();

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeTaskStateFile(
  taskId: string,
  taskTitle: string,
  repos: Array<{ alias: string }>,
  stopReason: string,
): Promise<void> {
  try {
    const { execFileSync } = await import("child_process");
    const workspacePath = getWorkspacePath(taskId);
    if (!fs.existsSync(workspacePath)) {
      fs.mkdirSync(workspacePath, { recursive: true });
    }

    const lines: string[] = [];
    lines.push(`# Task State\n`);
    lines.push(`Task: ${taskTitle}`);
    lines.push(`Interrupted at: ${new Date().toISOString()}`);
    lines.push(`Reason: ${stopReason}\n`);

    // Fetch the most recent entries (desc + take), then reverse back to
    // chronological order for display. Ordering `asc` here would instead grab
    // the *oldest* 60 entries, which for a long-running task means the state
    // file captures stale early-run output instead of what the agent had just
    // done right before it was interrupted — the context that actually matters
    // for a clean resume on the next (possibly different) provider.
    const recentLogs = await prisma.taskLog.findMany({
      where: { taskId, level: { in: ["info", "error"] } },
      orderBy: { createdAt: "desc" },
      take: 60,
    });
    recentLogs.reverse();

    if (recentLogs.length > 0) {
      lines.push(`## Recent output (last ${recentLogs.length} entries)\n`);
      lines.push("```");
      for (const entry of recentLogs) {
        const prefix = entry.level === "error" ? "[ERROR] " : "";
        lines.push(prefix + entry.content.trim());
      }
      lines.push("```\n");
    }

    for (const repo of repos) {
      const repoDest = getRepoDest(taskId, repo.alias);
      if (fs.existsSync(repoDest)) {
        try {
          const gitLog = execFileSync(...sandboxCommand("git", ["log", "--oneline", "-20"], { env: agentBaseEnv(), cwd: repoDest }), { cwd: repoDest, env: agentBaseEnv() }).toString().trim();
          if (gitLog) {
            lines.push(`## ${repo.alias} — commits made\n\`\`\`\n${gitLog}\n\`\`\`\n`);
          }
        } catch { /* no commits yet */ }
      }
    }

    lines.push(`## Instructions\nDo NOT repeat any work already completed or described above. Review the output and commits above, then continue from where the task left off.`);

    fs.writeFileSync(path.join(workspacePath, ".task-state.md"), lines.join("\n"));
  } catch (err) {
    console.error("Failed to write task state file:", err);
  }
}

// `member` names the Team member (pipeline stage) that produced the line, so the
// activity log can prefix it — null for single-agent runs and worker bookkeeping.
async function log(taskId: string, rawContent: string, level: "info" | "error" | "system" = "info", member: string | null = null) {
  // Every stored/exported line is scrubbed of the run's vault secrets (and their encodings)
  // and of well-known token shapes — see src/lib/vault/redact.ts.
  const content = redactTaskLog(taskId, rawContent);
  await prisma.taskLog.create({ data: { taskId, content, level, member } });
  emitTaskLog(taskId, content, level, member);
}

// Best-effort write of Task.teamProgress — the tracker on the task page is informational,
// so a failed write must never affect the pipeline itself.
async function saveTeamProgress(taskId: string, progress: TeamProgress): Promise<void> {
  try {
    await prisma.task.update({ where: { id: taskId }, data: { teamProgress: serializeTeamProgress(progress) } });
  } catch (err) {
    console.error("Failed to save team progress (non-fatal):", err);
  }
}

/**
 * Replies to whoever created this task via the inbound-email integration
 * (Task.sourceEmail) once it reaches a terminal state, closing the
 * "forward an email -> get a task -> hear back" loop. Independent of the
 * global admin notification settings — best-effort, never throws.
 */
async function notifyEmailSourceIfPresent(
  taskId: string,
  sourceEmail: string | null | undefined,
  event: "completed" | "failed",
  task: { id: string; title: string; description: string; inputTokens?: number | null; outputTokens?: number | null; estimatedCost?: number | null; model?: string | null },
  providerName: string,
  lastAIMessage: string | undefined,
  appHost: string,
) {
  if (!sourceEmail) return;
  try {
    const { transport } = await getNotificationSettings(prisma);
    const result = await sendEmailTaskResultReply(sourceEmail, event, { ...task, provider: providerName }, lastAIMessage, appHost, transport);
    if (result.sent) await log(taskId, `Reply email sent to ${sourceEmail}`, "system");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await log(taskId, `Reply email error: ${msg}`, "system");
    console.error("Email-source reply error (non-fatal):", err);
  }
}

interface TeamMemberForRun {
  id: string;
  name: string;
  instructions: string;
  requiresApproval?: boolean;
  /** Per-stage effort override / provider-agnostic model tier (null = inherit the task's). */
  effort?: string | null;
  modelTier?: string | null;
}

interface TeamForRun {
  id: string;
  name: string;
  members: TeamMemberForRun[];
}

// Cap on how much of one stage's output gets carried forward into the next stage's
// prompt, so a verbose stage can't blow past the next stage's context budget.
const MAX_TEAM_CARRY_FORWARD_CHARS = MAX_STAGE_OUTPUT_CHARS;
/** Characters kept of each prior log line in a resumed run's prompt. */
const PRIOR_LOG_LINE_MAX_CHARS = 800;

// Runs a Team's members sequentially (in `position` order), feeding each stage's
// output/context into the next one, and returns a single ExecutionResult that the
// rest of runTask's post-processing (cost accounting, git commit/PR, etc.) treats
// exactly like a single-agent run. A failure at any stage stops the pipeline
// immediately — later stages never run — and is surfaced as a clear "error"-level
// log naming the stage/member that failed, rather than silently continuing.
//
// A member with `requiresApproval` is a manual gate: once it finishes (and it isn't the
// last member) the pipeline stops and returns `awaitingApproval`, and runTask parks the
// task in "awaiting_approval". Approving (or asking for a revision) re-queues the task,
// and the next run picks up from the recorded progress — see planTeamResume().
async function runTeamPipeline(
  taskId: string,
  team: TeamForRun,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same loosely-typed task shape buildPrompt already accepts elsewhere in this file
  promptTask: any,
  provider: Provider,
  cwd: string,
  isResume: boolean,
  priorLogs: string | undefined,
  globalInstructions: string | undefined,
  enableAgentDelegation: boolean,
  // Takes the running member's id, so a message addressed to a member reaches only them.
  getNextMessage: (memberId: string) => ReturnType<MessageFetcher>,
  isCancelled: CancelChecker,
  onTokenUpdate: TokenUpdateCallback,
  toolAccessPrompt = "",
  agentSpan?: Pick<AgentSpanInfo, "providerType" | "requestModel" | "attributes">,
  recordedProgress: TeamProgress | null = null,
  // Smart Model & Effort Picker: a provider sized for each member (planner → stronger model,
  // implementer → the task's tier, docs/summary → lighter). Null = use `provider` as is.
  stageProvider: ((member: TeamForRun["members"][number]) => StageProviderPick | null) | null = null,
): Promise<ExecutionResult & { awaitingApproval?: boolean }> {
  const members = team.members;
  await log(taskId, `Running as Team "${team.name}", ${members.length} stage(s): ${members.map((m) => `${m.name}${stageNeedsApproval(m, members.indexOf(m), members.length) ? " (needs approval)" : ""}`).join(" → ")}`, "system");

  // Picking up after an approval decision? Then the stages before the decision are
  // done and are not re-run. Anything else starts from the first member as before.
  const resume = isResume ? planTeamResume(recordedProgress, members, new Date()) : null;
  if (isResume && !resume && recordedProgress?.stages.some((s) => s.approval === "approved" || s.revisionFeedback)) {
    await log(taskId, "The team's members changed since the last approval, so the pipeline starts again from the first member.", "system");
  }
  const startIndex = resume?.startIndex ?? 0;

  // This run's usage only: runTask adds it to what earlier runs (e.g. the stages before an
  // approval) already stored on the task, so nothing is counted twice.
  let runUsage: TokenUsage = { ...ZERO_USAGE };
  let runCost: number | null = 0;
  const defaultPricedModel = agentSpan?.requestModel;
  const withRunUsage = <T extends ExecutionResult>(r: T): T => ({ ...r, ...runUsage, costUsd: runCost });
  let previousOutput = resume?.previousOutput ?? "";
  let progress = resume?.progress ?? startTeamProgress(team, new Date());
  await saveTeamProgress(taskId, progress);
  if (resume?.followUp) {
    await log(taskId, `Follow-up addressed to ${members[startIndex].name}: the team pipeline picks up at stage ${startIndex + 1}/${members.length}${startIndex > 0 ? ", earlier stages are kept, not re-run" : ""}.`, "system");
  } else if (resume && startIndex > 0) {
    await log(taskId, `Continuing the team pipeline at stage ${startIndex + 1}/${members.length} (${members[startIndex].name}), earlier stages were already approved.`, "system");
  }

  for (let i = startIndex; i < members.length; i++) {
    const member = members[i];
    const isResumeStart = resume !== null && i === startIndex;
    const approvalNote = isResumeStart ? resume.approvalNote : null;
    const revision = isResumeStart ? resume.revision : null;
    const followUp = isResumeStart ? resume.followUp : null;
    const stageLabel = `Stage ${i + 1}/${members.length}: ${member.name}`;
    progress = markStageRunning(progress, i, new Date());
    await saveTeamProgress(taskId, progress);
    await log(taskId, `=== Team pipeline: ${stageLabel} ===`, "system", member.name);

    // Build this stage's context: its own role/instructions, the previous stage's
    // output (so work actually carries forward), and the task's own context/instructions
    // underneath so nothing the user wrote is lost mid-pipeline.
    const stageContext = [
      `## Team Pipeline\nYou are the "${member.name}" stage (${i + 1} of ${members.length}) of a multi-agent pipeline handling this task together. Focus only on this stage's responsibility described below — a separate stage will pick up after you, so do not try to finish the entire task yourself unless your instructions say otherwise.`,
      `### Your Instructions\n${member.instructions?.trim() || "(no specific instructions were provided for this stage — use your best judgment given the task and the role name above.)"}`,
      i > 0 ? `### Output From Previous Stage ("${members[i - 1].name}")\n${previousOutput || "(no output was captured from the previous stage)"}` : null,
      isResumeStart && resume.previousApproved
        ? `### Human Approval\nA human reviewed and approved the "${members[i - 1].name}" stage's output above before this stage was allowed to start.${approvalNote ? ` Their notes — follow them:\n${approvalNote}` : ""}`
        : null,
      revision
        ? `### Revision Requested\nYour previous attempt at this stage was reviewed by a human, who asked for changes before the pipeline continues. Redo this stage, addressing their feedback.\n\n#### Feedback\n${revision.feedback}\n\n#### Your Previous Output\n${revision.previousOutput || "(no output was captured)"}`
        : null,
      followUp
        ? `### Follow-up For You\nThe user sent a follow-up addressed to you, the "${member.name}" stage. The earlier stages' work is kept and was not re-run; after you, the rest of the team continues as usual. The task description above is that follow-up — handle it, building on what you did last time.\n\n#### Your Previous Output\n${followUp.previousOutput || "(no output was captured)"}`
        : null,
      teamStageFilesNote(member.name, stageNeedsApproval(member, i, members.length), members[i + 1]?.name ?? null),
      promptTask.context ? `### Additional Task Context\n${promptTask.context}` : null,
    ].filter(Boolean).join("\n\n");

    const stageTask = { ...promptTask, context: stageContext };
    // Resume instructions only make sense once, at the very start of the pipeline —
    // later stages are always a fresh forward pass within this same run. A stage that
    // starts fresh after an approval decision isn't a resume either.
    const stageIsResume = i === startIndex && isResume && !(resume?.freshStage);
    const prompt = await buildPrompt(stageTask, stageIsResume, stageIsResume ? priorLogs : undefined, globalInstructions, enableAgentDelegation, promptTask.stagedInputs ?? [], promptTask.referencedFiles ?? [], { inlineClaudeMd: !(provider instanceof CliProvider), repoLessonsSection: promptTask.repoLessonsSection ?? "", userPreferencesSection: promptTask.userPreferencesSection ?? "" });
    // Stored secret values never reach a stage's model either (see the single-agent path).
    prompt.user = redactTaskValues(taskId, prompt.user);
    prompt.system = redactTaskValues(taskId, prompt.system);
    prompt.system = `${prompt.system}\n\nA team of agents is handling this task in sequence. You are currently playing the "${member.name}" role (stage ${i + 1} of ${members.length}). Do the work described in your instructions, then stop — do not attempt later stages.`;
    if (toolAccessPrompt) prompt.system = `${prompt.system}\n\n${toolAccessPrompt}`;

    let stageOutput = "";
    const stageOnOutput = async (chunk: string, level: "info" | "error" | "system" = "info") => {
      if (level === "info") stageOutput += (stageOutput ? "\n" : "") + chunk;
      await log(taskId, chunk, level, member.name);
    };

    const smartPick = stageProvider?.(member) ?? null;
    const stageRunner = smartPick?.provider ?? provider;
    const pricedModel = smartPick?.model ?? defaultPricedModel;
    for (const line of smartPick?.labels ?? []) await log(taskId, line, "system", member.name);
    if (smartPick?.settings) {
      // Shown in the stage details on the task page: what this stage actually ran with, and why.
      progress = markStageRunSettings(progress, i, smartPick.settings);
      await saveTeamProgress(taskId, progress);
    }

    const baseUsage = runUsage;
    const baseCost = runCost;
    const stageOnTokenUpdate: TokenUpdateCallback = (u) =>
      onTokenUpdate({ ...addUsage(baseUsage, u), costUsd: addCost(baseCost, runCostOf(u, pricedModel, stageRunner.customPricing)) });

    // gen_ai semantic conventions: each stage is its own `invoke_agent {agent name}` span — a
    // sub-agent of the task's `invoke_agent` span — and carries that stage's usage (the
    // task's span carries none, so nothing is counted twice).
    const result = await withAgentSpan(taskId, {
      agentName: member.name,
      providerType: agentSpan?.providerType ?? "unknown",
      requestModel: pricedModel,
      attributes: { ...agentSpan?.attributes, "ctm.team.name": team.name, "ctm.team.stage.index": i },
      prompt,
    }, () => stageRunner.execute(taskId, prompt, stageOnOutput, () => getNextMessage(member.id), cwd, isCancelled, stageOnTokenUpdate));

    const stageUsage = usageOf(result);
    const stageCost = runCostOf(result, result.model ?? pricedModel, stageRunner.customPricing);
    runUsage = addUsage(runUsage, stageUsage);
    runCost = addCost(runCost, stageCost);
    const stageDetails = {
      output: stageOutput,
      inputTokens: stageUsage.inputTokens,
      outputTokens: stageUsage.outputTokens,
      cacheReadTokens: stageUsage.cacheReadTokens ?? 0,
      cacheCreationTokens: stageUsage.cacheCreationTokens ?? 0,
      costUsd: stageCost,
    };

    if (!result.success) {
      // A rate limit / dead login (shouldRetry, authFailed) parks the task to resume
      // later, so the stage is left "running" — the tracker shows it as paused. Only a
      // genuine failure ends the run here.
      if (!result.shouldRetry && !result.authFailed) {
        progress = markStageEnded(progress, i, "failed", result.error ?? null, new Date(), stageDetails);
        await saveTeamProgress(taskId, progress);
      }
      await log(taskId, `Team pipeline stopped: ${stageLabel} failed${result.error ? `: ${result.error}` : "."} Later stages were not run.`, "error", member.name);
      return withRunUsage(result);
    }

    if (result.budgetExceeded) {
      progress = markStageEnded(progress, i, "stopped", "Budget reached", new Date(), stageDetails);
      await saveTeamProgress(taskId, progress);
      await log(taskId, `Team pipeline stopped early: budget reached during ${stageLabel}. Later stages were not run.`, "system", member.name);
      return withRunUsage(result);
    }

    previousOutput = stageOutput.length > MAX_TEAM_CARRY_FORWARD_CHARS
      ? `${stageOutput.slice(0, MAX_TEAM_CARRY_FORWARD_CHARS)}\n\n*(truncated)*`
      : stageOutput;

    if (stageNeedsApproval(member, i, members.length)) {
      // Record what the stage wrote so the reviewer can open those files before approving.
      const written = await collectStageFiles(cwd, progress.stages[i]?.startedAt ?? null);
      progress = markStageAwaitingApproval(progress, i, new Date(), { ...stageDetails, files: written.files, filesOmitted: written.omitted });
      await saveTeamProgress(taskId, progress);
      await log(taskId, `=== Team pipeline: ${stageLabel} complete. Waiting for manual approval before "${members[i + 1].name}" starts. Approve it (or request changes) from the task page. ===`, "system", member.name);
      if (written.files.length > 0) {
        const rest = Math.max(0, written.files.length - 20) + written.omitted;
        await log(taskId, `Files written by ${member.name} (open them from the approval card before approving):\n${written.files.slice(0, 20).map((f) => `- ${f.path}`).join("\n")}${rest > 0 ? `\n…and ${rest} more` : ""}`, "system", member.name);
      }
      return withRunUsage({ success: true, shouldRetry: false, awaitingApproval: true });
    }

    progress = markStageCompleted(progress, i, new Date(), stageDetails);
    await saveTeamProgress(taskId, progress);
    await log(taskId, `=== Team pipeline: ${stageLabel} complete ===`, "system", member.name);
  }

  return withRunUsage({ success: true, shouldRetry: false });
}

/** The provider one team stage runs on: its model/effort (stage settings, tier, smart pick). */
interface StageProviderPick {
  provider: Provider;
  model?: string;
  /** Task-log lines explaining the choice. */
  labels: string[];
  /** What the stage runs with and why, recorded in the stage details. */
  settings?: StageRunSettings;
}

/** The usage fields of a run result or live update. */
function usageOf(r: Partial<TokenUsage>): TokenUsage {
  return {
    inputTokens: r.inputTokens ?? 0,
    outputTokens: r.outputTokens ?? 0,
    cacheReadTokens: r.cacheReadTokens ?? 0,
    cacheCreationTokens: r.cacheCreationTokens ?? 0,
    cacheCreation1hTokens: r.cacheCreation1hTokens ?? 0,
  };
}

/**
 * A run's cost at API prices: the provider's own per-request figure when it worked one out,
 * else the summed usage priced at the model's base rates (or the provider's custom price for
 * it). Null when the model has no price.
 */
function runCostOf(r: Partial<TokenUsage> & { costUsd?: number | null }, model: string | null | undefined, custom?: CustomPricing | null): number | null {
  return r.costUsd !== undefined ? r.costUsd : usageCost(model, usageOf(r), custom);
}

/** Adds two costs; unknown (null) stays unknown, since a partial sum would read as the whole. */
function addCost(a: number | null, b: number | null): number | null {
  return a == null || b == null ? null : a + b;
}

/**
 * Read `.subtasks.json` from the task's workspace (written by an agent running with
 * "Allow subtasks") and create one Task per entry. Each subtask inherits the parent's
 * repos (or the subset the agent named), provider/model, priority, effort, tool access,
 * team, labels, output type and PR/push settings, but never `allowSubtasks` itself, so
 * fan-out is one level deep. The file is renamed afterwards so re-running the parent
 * doesn't create the same subtasks again. Never throws — a problem here is logged and
 * leaves the parent's own result alone.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the runTask() task row, include: { repos }
async function createRequestedSubtasks(task: any): Promise<void> {
  const taskId: string = task.id;
  const filePath = path.join(getWorkspacePath(taskId), SUBTASKS_FILE);
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf8");
  } catch {
    return; // agent didn't ask for any
  }

  try {
    const parentRepos: Parameters<typeof copyTaskRepo>[0][] = task.repos;
    const { subtasks, warnings } = parseSubtaskRequests(raw, parentRepos.map((r) => r.alias));
    for (const w of warnings) await log(taskId, `Subtasks: ${w}`, "system");

    const maxPos = await prisma.task.aggregate({ _max: { position: true } });
    let position = (maxPos._max.position ?? -1) + 1;
    let previousId: string | null = null;
    const created: { id: string; title: string }[] = [];
    for (const req of subtasks) {
      const repos = req.repos ? parentRepos.filter((r) => req.repos!.includes(r.alias)) : parentRepos;
      const sub: { id: string; title: string } = await prisma.task.create({
        data: {
          title: req.title,
          description: req.description,
          context: buildSubtaskContext({ id: taskId, title: task.title }, req.context),
          parentTaskId: taskId,
          allowSubtasks: false,
          provider: task.provider,
          model: task.model,
          aiProviderId: task.aiProviderId || null,
          useSmartProvider: Boolean(task.useSmartProvider),
          outputType: task.outputType,
          // Subtasks inherit the parent's workload (and its plugin fields), never storage
          // outputs: each subtask writes to the Files section unless re-configured.
          workload: task.workload ?? "coding",
          workloadOptions: task.workloadOptions ?? null,
          priority: task.priority,
          effort: task.effort,
          toolAccess: task.toolAccess ?? null,
          connectors: task.connectors ?? null,
          teamId: task.teamId ?? null,
          labels: task.labels ?? null,
          systemPrompt: task.systemPrompt ?? null,
          tokenBudget: task.tokenBudget ?? null,
          costBudget: task.costBudget ?? null,
          createPR: Boolean(task.createPR),
          pushToMain: Boolean(task.pushToMain),
          // Never share the parent's fixed target branch: parallel subtasks pushing to
          // one branch would fight each other. Each gets its own agent branch.
          targetBranch: null,
          dependsOnTaskId: req.dependsOnPrevious && previousId ? previousId : null,
          position: position++,
          repos: {
            create: repos.map((r) => copyTaskRepo(r, { target: false })),
          },
        },
        select: { id: true, title: true },
      });
      created.push(sub);
      previousId = sub.id;
    }

    await fs.promises.rename(filePath, path.join(getWorkspacePath(taskId), SUBTASKS_PROCESSED_FILE)).catch(() => {});
    if (created.length > 0) {
      await log(taskId, `Created ${created.length} subtask(s):\n${created.map((c) => `- ${c.title} (${c.id})`).join("\n")}`, "system");
    } else {
      await log(taskId, `Subtasks: ${SUBTASKS_FILE} contained no valid subtasks; nothing created.`, "system");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await log(taskId, `Warning: failed to create subtasks: ${msg}`, "system");
    console.error("Subtask creation error (non-fatal):", err);
  }
}

/**
 * Adds the files the agent listed in `.library-save.json` to the Library (Files → Agent tools → Library,
 * also shown in Files → Agent tools), so later tasks are given their paths. Called after a
 * successful run; the file is renamed afterwards so a re-run doesn't save them twice. Never
 * throws — a problem is logged and leaves the task's own result alone. See src/lib/library.ts.
 */
/** Marks the Library files a run's log mentions (by absolute path) as accessed by an agent. */
async function recordLibraryUseFromLogs(taskId: string, files: { id: string; name: string }[], since: Date): Promise<void> {
  if (files.length === 0) return;
  try {
    const used: string[] = [];
    for (const f of files) {
      const hit = await prisma.taskLog.findFirst({
        where: { taskId, createdAt: { gte: since }, content: { contains: libraryFilePath(f) } },
        select: { id: true },
      });
      if (hit) used.push(f.id);
    }
    await recordLibraryFileAccess(prisma, used, "agent");
  } catch {
    // Best effort — never fails a run.
  }
}

async function saveRequestedLibraryFiles(taskId: string): Promise<void> {
  const workspace = getWorkspacePath(taskId);
  const filePath = path.join(workspace, LIBRARY_SAVE_FILE);
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf8");
  } catch {
    return; // nothing to save
  }
  try {
    const { requests, warnings } = parseLibrarySaveRequests(raw);
    for (const w of warnings) await log(taskId, `Library: ${w}`, "system");
    const root = await fs.promises.realpath(workspace);
    for (const req of requests) {
      // Resolve symlinks too, so an entry can't point the save at a file outside the workspace.
      const src = await fs.promises.realpath(path.join(workspace, req.path)).catch(() => null);
      if (!src || !src.startsWith(root + path.sep)) {
        await log(taskId, `Library: couldn't save ${req.path}: the file doesn't exist in the workspace.`, "system");
        continue;
      }
      const r = await saveLibraryFileFromPath(prisma, src, req, taskId);
      await log(
        taskId,
        r.ok
          ? `${r.value.replaced ? "Updated" : "Saved"} ${req.name} in the Library (${formatBytes(r.value.file.size)}). Later tasks will be given it.`
          : `Library: couldn't save ${req.path} as ${req.name}: ${r.error}.`,
        "system",
      );
    }
    await fs.promises.rename(filePath, path.join(workspace, LIBRARY_SAVE_PROCESSED_FILE)).catch(() => {});
  } catch (err) {
    await log(taskId, `Warning: failed to save files to the Library: ${err instanceof Error ? err.message : String(err)}`, "system");
  }
}

/**
 * Stored credentials of every provider except `excludeId`.
 *
 * Only used as an identity hint when pushing credentials into a config dir that has no owner
 * marker yet (installs that predate it): a file whose bytes are exactly another connection's
 * stored login is certainly not a rotation of ours, so it gets overwritten rather than
 * inherited. See src/lib/providers/cli-credentials.ts.
 */
async function otherProviderCredentials(excludeId: string): Promise<(string | null)[]> {
  try {
    const rows = await prisma.aIProvider.findMany({
      where: { id: { not: excludeId } },
      select: { credentialsJson: true },
    });
    return rows.map((r: { credentialsJson: string | null }) => r.credentialsJson);
  } catch {
    return [];
  }
}

/**
 * `getProvider()`, but never hands back a provider that has reached its usage cap
 * (`maxUsagePercent`). An over-cap provider is marked throttled until its window resets and
 * resolution runs again, so the usual fall-through (smart pick → default → any enabled → hold
 * for the soonest reset) picks the next best option. Bounded so a misbehaving lookup can't spin.
 */
async function getProviderWithinUsageCap(
  taskId: string,
  options: Parameters<typeof getProvider>[0],
): Promise<Awaited<ReturnType<typeof getProvider>>> {
  let result = await getProvider(options);
  for (let i = 0; i < 10 && result.provider; i++) {
    const capped = await enforceUsageCap(result.provider);
    if (!capped) return result;
    await log(taskId, describeUsageCapHit(result.provider.name, capped), "system");
    result = await getProvider(options);
  }
  return result;
}

/**
 * Messages the user sent while the task ran ("Guide the agent") that the agent never got:
 * they arrived after its last turn, or the provider can't take live input (Codex). Never
 * leave them silently unread. A run that will resume (rate limit, auth hand-off) gets them
 * folded into its context, like a message sent to a paused task; otherwise the log says
 * they weren't delivered, so the user knows to send them as a follow-up.
 */
async function settleUndeliveredMessages(taskId: string, result: ExecutionResult): Promise<void> {
  try {
    const pending = await prisma.taskMessage.findMany({
      where: { taskId, sentAt: null },
      orderBy: { createdAt: "asc" },
    });
    if (pending.length === 0) return;
    await prisma.taskMessage.updateMany({
      where: { id: { in: pending.map((m: { id: string }) => m.id) } },
      data: { sentAt: new Date() },
    });
    if (result.shouldRetry || result.authFailed) {
      const task = await prisma.task.findUnique({ where: { id: taskId }, select: { context: true } });
      const extra = pending.map((m: { content: string }) => `### Additional instructions (sent while the task was running)\n${m.content}`);
      await prisma.task.update({
        where: { id: taskId },
        data: { context: [task?.context, ...extra].filter(Boolean).join("\n\n") },
      });
      await log(taskId, "Messages sent during this run will be included when the task resumes.", "system");
      return;
    }
    await log(taskId, undeliveredMessagesNote(pending.length), "system");
  } catch (err) {
    await log(taskId, `Warning: couldn't check for undelivered messages: ${err instanceof Error ? err.message : String(err)}`, "system");
  }
}

/**
 * Output publishing still owed for a run, keyed by task id: registered just before the agent
 * starts (every output type), cleared once the success path has published. Whatever path the
 * run ends on instead — cancelled, failed, timed out, rate limited, handed off, parked, or an
 * unexpected error — runTask() publishes what's in output/ as a partial version on its way out,
 * so the user never loses files the agent already wrote (src/lib/output-publish.ts).
 */
const pendingOutputPublish = new Map<string, () => Promise<void>>();

/** What a push to a protected branch would carry, for the approval request: commits and a diffstat. */
async function describePendingPush(git: import("simple-git").SimpleGit, alias: string, branch: string, baseSha: string | undefined): Promise<string> {
  const range = baseSha && baseSha !== EMPTY_REPO_BASELINE ? `${baseSha}..HEAD` : "HEAD";
  const commits = (await git.raw(["log", "--oneline", "-n", "20", range]).catch(() => "")).trim();
  const stat = baseSha && baseSha !== EMPTY_REPO_BASELINE
    ? (await git.raw(["diff", "--stat", baseSha, "HEAD"]).catch(() => "")).trim().split("\n").slice(-15).join("\n")
    : "";
  return [
    `Repository: ${alias}`,
    `Branch: ${branch} (pushed directly, no pull request)`,
    commits ? `\nCommits:\n${commits}` : "",
    stat ? `\nChanges:\n${stat}` : "",
    "\nApproving pushes this work as-is; rejecting sends the task back to the agent with your reason.",
  ].filter(Boolean).join("\n");
}

async function runTask(taskId: string) {
  try {
    await runTaskOnce(taskId);
  } finally {
    const publish = pendingOutputPublish.get(taskId);
    pendingOutputPublish.delete(taskId);
    if (publish) {
      try {
        await publish();
      } catch (err) {
        // Never let a publish problem change how the run ended.
        console.error(`Publishing partial output for task ${taskId} failed:`, err);
      }
    }
  }
}

async function runTaskOnce(taskId: string) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    include: {
      repos: true,
      aiProvider: true,
      // Only populated when the task runs as a Team pipeline (task.teamId set) — see
      // the "Team pipeline" section further down and runTeamPipeline() above.
      team: { include: { members: { orderBy: { position: "asc" } } } },
    },
  });
  if (!task) return;
  // Review-only tickets never run (the pick-up query already skips them); this guards
  // any other path into runTask() so one can't spend tokens or touch its status.
  if (task.reviewOnly) return;

  // Resolve the AI provider before doing any workspace/repo setup. If it's already known to
  // be throttled — either proactively, from the periodic usage check in refreshCliCredentials
  // noticing a subscription is at 100% usage (and when it'll reset), or reactively from a
  // previous run that hit a rate limit — stop right here instead of cloning repos, flipping
  // the task to "running", and only discovering the outage after spawning a doomed CLI call.
  const autoSwitchSetting = await prisma.setting.findUnique({ where: { key: "auto_switch_provider" } });
  // A provider the user hard-selected for this task is never swapped out automatically — not
  // when it runs out of tokens, loses its login, or is throttled at pick-up. Only tasks whose
  // provider was chosen for them (default, smart pick, fallback, an earlier hand-off) switch.
  const providerPinned = isProviderPinned(task);
  const pinnedProviderId = providerPinned ? task.aiProviderId : null;
  // Smart tasks always switch: the Smart Provider Picker chooses for them, so a throttled
  // provider is skipped in favour of the next suitable one whatever `auto_switch_provider` says.
  const autoSwitch = resolveAutoSwitch({ settingValue: autoSwitchSetting?.value, useSmartProvider: task.useSmartProvider, pinned: providerPinned });
  const noSwitchReason = providerPinned
    ? "This task's provider was selected explicitly, so it isn't switched to another provider automatically."
    : "Automatic provider switching is turned off, so the task can't move to another provider.";
  // Data for writing a provider onto the task that the worker chose by itself, so a later run
  // still knows the task isn't pinned to it. Writing the pinned provider back keeps the pin.
  const assignProvider = (id: string) =>
    id === pinnedProviderId ? { aiProviderId: id } : { aiProviderId: id, autoAssignedProviderId: id };

  const providerOptions = {
    explicitProviderId: task.aiProviderId,
    useSmartProvider: task.useSmartProvider,
    autoSwitch,
  };
  let { provider: preflightProvider, source: preflightSource, throttledFallback, smartMode: resolvedInSmartMode } = await getProviderWithinUsageCap(taskId, providerOptions);

  // A throttle is a cached verdict from whenever the provider last hit a limit — the window may
  // have reset, or usage credits may have been switched on, since. Confirm it against live usage
  // before parking anything; otherwise a resumed task bounces straight back to "throttled".
  if (!preflightProvider && throttledFallback && !(await revalidateProviderThrottle(throttledFallback))) {
    ({ provider: preflightProvider, source: preflightSource, throttledFallback, smartMode: resolvedInSmartMode } = await getProviderWithinUsageCap(taskId, providerOptions));
  }

  // Whether this run's provider is being chosen automatically by the smart picker — the task's
  // own opt-in, or the global setting choosing for a task with no provider of its own (even when
  // that choice ended up on the default or a fallback). The
  // automatic hand-offs below (rate limit, dead login) must then honour the providers' smart
  // picker exclusions too, or a task can land on a connection the user excluded from it.
  // (Captured before the resolved provider is persisted onto the task, after which it would
  // look like an explicit choice.)
  const smartMode = Boolean(task.useSmartProvider) || resolvedInSmartMode || preflightSource === "smart";

  if (preflightProvider && preflightProvider.id !== task.aiProviderId) {
    if (task.aiProviderId) {
      // Name the reason: "disabled or throttled" left users unable to tell whether the
      // provider they switched off was the one being skipped or the one being used.
      const requested = await prisma.aIProvider.findUnique({ where: { id: task.aiProviderId } });
      const why = !requested
        ? "no longer exists"
        : !requested.isEnabled
        ? "is disabled"
        : requested.throttledUntil
        ? `is rate-limited until ${new Date(requested.throttledUntil).toISOString()}`
        : "is unavailable";
      await log(taskId, `Requested provider${requested ? ` "${requested.name}"` : ""} ${why}. Using "${preflightProvider.name}" instead.`, "system");
    }
    task.aiProviderId = preflightProvider.id;
    await prisma.task.update({ where: { id: taskId }, data: assignProvider(preflightProvider.id) });
  }

  // getProvider only ever returns a provider that's usable right now, so anything else means
  // no capacity anywhere. A throttled fallback isn't "no provider configured" — it's a real
  // connection waiting on its rate limit — so hold the task for it rather than failing.
  if (!preflightProvider) {
    if (throttledFallback?.throttledUntil) {
      await log(taskId, `Provider "${throttledFallback.name}" is throttled (resets ${throttledFallback.throttledUntil.toISOString()}) and no other provider is available. Holding task until it resets instead of starting.`, "system");
      task.aiProviderId = throttledFallback.id;
      await writeTaskStateFile(taskId, task.title, task.repos, "Provider throttled — checked before starting");
      await prisma.task.update({
        where: { id: taskId },
        data: { ...assignProvider(throttledFallback.id), status: "throttled", nextRetryAt: throttledFallback.throttledUntil },
      });
      return;
    }

    await prisma.task.update({ where: { id: taskId }, data: { status: "failed", startImmediatelyAt: null } });
    await log(taskId, "No AI provider configured. Add one in Settings → AI.", "error");
    return;
  }

  const isResume = shouldResumeTask(task);

  // Approval rules (src/lib/approval-rules.ts). A push the user approved after the last run makes
  // this run push-only: the agent's work is already committed in the workspace. Otherwise the
  // cost and secret gates run before the task is claimed, parking it awaiting_approval when a
  // rule needs a decision. A failure to check fails the task rather than running unchecked.
  const gateTask: GateTask = {
    id: task.id,
    title: task.title,
    workload: task.workload,
    agentId: task.agentId,
    costBudget: task.costBudget,
    connectors: task.connectors,
    toolAccess: task.toolAccess,
    recurringTemplateId: task.recurringTemplateId,
    repos: task.repos.map((r: { url: string; alias: string }) => ({ url: r.url, alias: r.alias })),
  };
  let approvedPush: Awaited<ReturnType<typeof pushOnlyApproval>> = null;
  let deniedSecrets = new Set<string>();
  try {
    approvedPush = isResume ? await pushOnlyApproval(prisma, taskId) : null;
    // The app's own read-only planning runs (agent cycles) have budgets of
    // their own and change nothing, so the cost/secret gates skip them.
    if (!approvedPush && !isInternalPlanningRun(task.labels)) {
      const gate = await preRunApprovalGate(prisma, gateTask, {
        providerType: preflightProvider.type,
        log: (m, level) => log(taskId, m, level ?? "system"),
      });
      if (gate.parked) return;
      deniedSecrets = gate.deniedSecrets;
    }
  } catch (err) {
    await prisma.task.updateMany({ where: { id: taskId, status: { in: ["pending", "paused", "throttled"] } }, data: { status: "failed", startImmediatelyAt: null } });
    await log(taskId, `Couldn't check the approval rules, so the task wasn't started: ${err instanceof Error ? err.message : String(err)}`, "error");
    return;
  }

  // Atomic claim: a conditional pending → running update. When several workers share the
  // database (e.g. a base worker plus a media worker), only the one whose update matched
  // gets to run the task; the others see count 0 and walk away without touching it.
  // The claim also uses up a "Start immediately", so a retry of this run queues normally.
  const claim = await claimTask(prisma, taskId, WORKER_ID);
  if (!claim.claimed) {
    console.log(`Task ${taskId} was claimed by another worker (or is no longer queued) — skipping.`);
    return;
  }
  const isRebaseOnly = task.context?.includes(REBASE_MARKER);
  const isReviewPr = task.context?.includes(REVIEW_PR_MARKER);
  // Earlier runs' lines stay in the log (retries and follow-ups keep it, see
  // src/lib/run-history.ts), so "this run's" result / test plan is read from here on.
  let runStartedAt = new Date(Date.now() - 1);
  if (approvedPush) {
    // Not a new run in the history: it finishes the previous one, whose result it reports.
    runStartedAt = (await latestRunStart(prisma, taskId).catch(() => null)) ?? runStartedAt;
    await log(taskId, `Push approved. Pushing the finished work to ${approvedPush.title.replace(/^Push “.*” to /, "")} without running the agent again.`, "system");
  } else {
    await log(taskId, isResume ? `Resuming task: ${task.title}` : `${START_LOG_PREFIX} ${task.title}`, "system");
  }
  if (claim.immediate) {
    // Only a log line: failing to work out what was bypassed must not fail the run.
    const bypassed = await limitsBypassedBy(prisma, taskId, Array.from(runningTasks)).catch(() => null);
    await log(taskId, bypassed ? immediateStartMessage(bypassed) : "Started immediately, ahead of the queue.", "system");
  }
  const workloadPlugin = workloadPluginOrDefault(task.workload);
  if (workloadPlugin.id !== "coding") await log(taskId, `Workload: ${workloadPlugin.label}`, "system");

  let priorLogs: string | undefined;
  if (isResume) {
    const logs = await prisma.taskLog.findMany({
      where: { taskId, level: "info" },
      orderBy: { createdAt: "desc" },
      take: 25,
    });
    if (logs.length > 0) {
      // Each line is capped: one giant tool dump in the last 25 lines would otherwise be
      // paid for on every turn of the resumed run.
      const capLine = (text: string) => (text.length > PRIOR_LOG_LINE_MAX_CHARS ? `${text.slice(0, PRIOR_LOG_LINE_MAX_CHARS)} … [trimmed]` : text);
      priorLogs = logs.reverse().map((l: { content: string; member: string | null }) => l.content.trim() && `${memberLogPrefix(l.member)}${capLine(l.content.trim())}`).filter(Boolean).join("\n");
    }
  }

  const globalInstructionsSetting = await prisma.setting.findUnique({ where: { key: "global_agent_instructions" } });
  const globalInstructions = globalInstructionsSetting?.value?.trim() || undefined;

  // Agent delegation (subagents choosing their own model per sub-task) only works
  // through the Claude CLI's native Task/Agent tool — the hand-rolled ApiProvider/
  // OpenAIProvider tool loops don't expose an equivalent, so only enable the
  // guidance when the provider that will actually run this task is "cli". Uses the
  // preflight resolution above rather than the post-repo-setup one below since the
  // prompt is built before that later resolution runs; the two only disagree in the
  // rare case a provider goes down mid-clone, which is harmless here (the CLI simply
  // won't offer the tool the prompt describes).
  const agentDelegationSetting = await prisma.setting.findUnique({ where: { key: "agent_delegation_enabled" } });
  const agentDelegationEnabled = agentDelegationSetting?.value !== "false"; // default: on
  const enableAgentDelegation = agentDelegationEnabled && preflightProvider?.type === "cli";
  // prompt is built after repo setup so pre-rebase outcome can update the context

  // Used below as the source branch to clone from whenever a repo wasn't given an explicit
  // branch at task-creation time, so a task with no branch specified starts from the same
  // branch its PR will ultimately target instead of whatever the remote's HEAD happens to be.
  const { defaultBaseBranch: gitDefaultBaseBranch } = await loadGitProviderSettings();

  await ensureWorkspace(taskId);

  // Whatever an earlier run flagged for the user is settled now that the agent works on the task
  // again. Not for a push-only run (it finishes the previous run and may still raise its flag) or
  // a maintenance pass over finished work.
  let droppedFlagReason: string | null = null;
  if (!approvedPush && !isRebaseOnly && !isReviewPr) {
    try {
      droppedFlagReason = (await settleEarlierRunFlags(prisma, taskId, getWorkspacePath(taskId), (m, level) => log(taskId, m, level ?? "system"))).droppedReason;
    } catch (err) {
      await log(taskId, `Couldn't close the earlier run's flag: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  const isFileOutput = isFileBasedOutput(task.outputType);
  // File, design and inline-result tasks all treat repos as read-only context —
  // no agent branch, no commit/push, no PR. Only file-based outputs scan output/.
  const isReadOnly = isReadOnlyOutput(task.outputType);

  // For file output tasks, create the output directory upfront
  if (isFileOutput) {
    const outputDir = path.join(getWorkspacePath(taskId), "output");
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
    // A follow-up updates the earlier deliverables in place and saves them as the next version,
    // so it has to start from the complete set. output/ normally survives between runs; when the
    // workspace was lost, bring the latest saved version back.
    if (!hasOutputFiles(outputDir)) {
      try {
        const restored = await materializeSourceTaskFiles(prisma, taskId, outputDir);
        if (restored.length > 0) {
          await log(taskId, `Restored ${restored.length} file${restored.length === 1 ? "" : "s"} of this task's latest saved output into output/.`, "system");
        }
        const missing = (parseRemoteOutputs(task.remoteOutputs)?.files ?? []).filter((f) => !f.local && !restored.includes(f.path));
        if (missing.length > 0) {
          await log(taskId, `Earlier output not restored, because it's only in remote storage: ${missing.map((f) => f.path).join(", ")}.`, "system");
        }
      } catch (err) {
        await log(taskId, `Couldn't restore this task's earlier output: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
  }

  const slug = task.title.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").slice(0, 40).replace(/-+$/, "");

  // targetBranch: work on that branch and push back to it
  // pushToMain: work on main and push back to main
  // default: create a new agent branch
  const workOnExistingBranch = task.targetBranch || task.pushToMain;
  const branch = task.targetBranch ?? (task.pushToMain ? gitDefaultBaseBranch : branchName(taskId, slug));

  let hasErrors = false;
  // Set once the repo-commit loop below runs — true when the task has git repos,
  // isn't a file-output task, and none of those repos had anything to commit. Used
  // to report "no_changes" instead of "completed" (see status update near the end
  // of this function) so a run that genuinely made no code changes isn't confused
  // with a PR-creation failure or a generic success.
  let noChangesOnly = false;
  // Set when a read-only "Pull request review" run posted its review comment on the PR.
  let reviewPostedReadOnly = false;
  let effectiveContext = task.context;

  // A resumed agent branch that couldn't be rebased cleanly onto the latest base branch
  // is left on its old base; tell the agent so the PR doesn't go up with conflicts.
  // (Skipped for "Make Branch Mergeable" runs, which already rebase explicitly below.)
  const noteBaseConflict = (alias: string, baseBranch: string) => {
    if (task.context?.includes("## Make Branch Mergeable")) return;
    effectiveContext = `${effectiveContext ? `${effectiveContext}\n\n` : ""}## Base Branch Has Moved (${alias})\nThe \`${alias}\` repo's branch was created from an older \`${baseBranch}\`, and rebasing it onto the latest \`origin/${baseBranch}\` hit conflicts, so the worker left it on its previous base. Before finishing, run \`git fetch origin ${baseBranch} && git rebase origin/${baseBranch}\` in that repo and resolve the conflicts (keeping both the upstream changes and this task's intent) so the pull request merges cleanly.`;
  };

  // Same for a branch that got other commits on origin while this task was waiting: neither
  // side is dropped, so the agent has to put the two together.
  const noteBranchConflict = (alias: string, ownBranch: string) => {
    effectiveContext = `${effectiveContext ? `${effectiveContext}\n\n` : ""}## Branch Has New Commits (${alias})\nSomebody else (possibly another task) pushed commits to \`${ownBranch}\` in the \`${alias}\` repo, and they conflict with this task's earlier commits, so the worker left the branch as it was. Before finishing, run \`git fetch origin ${ownBranch} && git rebase FETCH_HEAD\` in that repo and resolve the conflicts, keeping both the new commits' changes and this task's intent. Never drop or overwrite their work. The push fails until this is done.`;
  };

  for (const repo of task.repos) {
    try {
      await log(taskId, `Setting up repo: ${repo.alias}`, "system");
      const repoDest = getRepoDest(taskId, repo.alias);
      // Determine the source branch to clone from for this repo. If none was given at task
      // creation, fall back to the configured default PR base branch (Settings > Git) rather
      // than letting the clone silently pick up the remote's default branch — otherwise the
      // agent could branch off a different commit than the one its PR is later opened against.
      const repoBranch = (repo as { branch?: string | null }).branch || gitDefaultBaseBranch;

      // Branches that come from an agent's settings must exist: starting from another branch
      // would put the work somewhere the user didn't choose. A remote that doesn't answer is left
      // to the clone below, which never replaces these branches either.
      const required = requiredBranches(repo, isReadOnly ? null : task.targetBranch);
      for (const r of required) {
        if ((await remoteUrlHasBranch(repo.url, taskId, r.branch)) === false) throw new Error(missingBranchMessage(repo.alias, r));
      }
      const strictBranches = required.map((r) => r.branch);

      if (isReadOnly) {
        // For file/result output tasks, clone repos as read-only context only — no branch creation
        if (!isResume || !fs.existsSync(path.join(repoDest, ".git"))) {
          await cloneRepo(repo.url, taskId, repo.alias, repoBranch, undefined, strictBranches);
          await log(taskId, `Cloned ${repo.alias} for context (read-only)`, "system");
        } else {
          await log(taskId, `Using existing workspace for context: ${repo.alias}`, "system");
        }
      } else {
        const cloneBranch = workOnExistingBranch ? branch : repoBranch;
        if (isResume && fs.existsSync(path.join(repoDest, ".git"))) {
          await log(taskId, `Resuming with existing workspace for ${repo.alias}`, "system");
          const git = await openRepo(repoDest, repo.url, taskId);
          // A resumed task may have been cloned long ago (retried, paused, or sent back to
          // the backlog), so for agent branches also rebase onto the *current* base branch
          // — otherwise the work lands on a stale base and the PR conflicts. Tasks working
          // directly on an existing branch only pull that branch.
          const syncBase = workOnExistingBranch ? undefined : await resolveBaseBranch(git, repoBranch);
          const syncResult = await pullAndSyncWorkingRepo(git, branch, syncBase);
          await log(taskId, `Repo sync: ${syncResult.message}`, "system");
          if (syncResult.baseConflict && syncBase) noteBaseConflict(repo.alias, syncBase);
          if (syncResult.hadConflicts) {
            noteBranchConflict(repo.alias, branch);
            await prisma.task.update({
              where: { id: taskId },
              data: { hasConflict: true, conflictMessage: `${repo.alias}: ${syncResult.message}` },
            });
            await log(taskId, `Merge conflict detected while syncing ${repo.alias}`, "error");
          }

          if (task.context?.includes("## Make Branch Mergeable")) {
            const baseBranch = await resolveBaseBranch(git, repoBranch);
            const rebaseResult = await rebaseOntoBase(git, baseBranch);
            await log(taskId, `Pre-rebase: ${rebaseResult.message}`, "system");

            const sectionRegex = /## Make Branch Mergeable[\s\S]*?(?=\n##\s|$)/;
            if (rebaseResult.clean) {
              effectiveContext = (effectiveContext ?? "").replace(sectionRegex, `## Make Branch Mergeable\nDone. The worker already rebased this branch onto \`origin/${baseBranch}\` cleanly. Stop here — do not review code, make changes, or do any other work.`);
            } else if (rebaseResult.hadConflicts) {
              effectiveContext = (effectiveContext ?? "").replace(sectionRegex, `## Make Branch Mergeable\nThe worker has already started a rebase onto \`origin/${baseBranch}\`. The rebase is in progress with conflicts. Your only job:\n1. Run \`git status\` to see conflicted files.\n2. Open each conflicted file, resolve the \`<<<<<<<\` / \`=======\` / \`>>>>>>>\` markers preserving both sides.\n3. \`git add <file>\` each resolved file.\n4. Run \`git rebase --continue\` — repeat if more conflicts appear.\n5. Stop as soon as the rebase finishes. Do NOT fetch, do NOT start a new rebase, do NOT make any other changes.`);
            }
          }
        } else {
          // On resume with no local workspace, try cloning the existing agent branch so prior
          // commits are present. cloneRepo falls back to the default branch if it doesn't exist.
          // When that agent branch was never pushed, start from the task's base branch
          // (not origin's default) so the agent builds on the branch its PR targets.
          const resumeCloneBranch = (isResume && !workOnExistingBranch) ? branch : cloneBranch;
          const git = await cloneRepo(repo.url, taskId, repo.alias, resumeCloneBranch, repoBranch, strictBranches);
          if (isResume && !workOnExistingBranch && (await git.branch()).current === branch) {
            // Cloned the previously pushed agent branch — bring it up to date with the base.
            const syncBase = await resolveBaseBranch(git, repoBranch);
            const baseResult = await syncWithBaseBranch(git, syncBase);
            await log(taskId, `Repo sync: ${baseResult.message}`, "system");
            if (baseResult.hadConflicts) noteBaseConflict(repo.alias, syncBase);
          }
          if (!workOnExistingBranch) {
            // Only create a fresh local branch if we didn't successfully clone the agent branch
            const currentBranch = (await git.branch()).current;
            if (currentBranch !== branch) {
              await createAndCheckoutBranch(git, branch);
            }
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await log(taskId, `Repo setup error for ${repo.alias}: ${msg}`, "error");
      hasErrors = true;
    }
  }

  if (hasErrors) {
    await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
    await log(taskId, "Task failed due to repo setup errors.", "error");
    return;
  }

  if (!isReadOnly && task.repos.length > 0 && !workOnExistingBranch) {
    await prisma.task.update({ where: { id: taskId }, data: { branchName: branch } });
  }

  // Snapshot each repo's baseline sha right before the agent runs. The system prompt
  // tells the agent to "commit your changes regularly... but do NOT push" (see
  // CODING_SYSTEM_PROMPT in prompt-builder.ts), so by the time the final commit step
  // below runs, the agent has often already committed everything itself and the
  // working tree is clean. commitAll() alone would then report hadChanges: false — a
  // false "no changes" even though the branch now has real commits ahead of this
  // baseline. Comparing post-run HEAD against this baseline is what lets us tell
  // "agent already committed" apart from "truly no changes".
  //
  // The baseline must be origin's ref, not the local workspace's HEAD. On a resumed
  // task, the local workspace can already contain a commit that never made it to
  // origin — either the agent committed but the run then crashed/timed out/was killed
  // before the push step below, or (as happened for task cms4t99ej — see incident)
  // pullAndSyncWorkingRepo's own "checkpoint before resume sync" commit turns a prior
  // run's leftover dirty tree into a real commit during THIS run's setup, which
  // completes before this snapshot is taken. Either way, a local-HEAD snapshot taken
  // now would already include that commit, making the later diff see "no changes"
  // even though nothing was ever pushed or recorded. Falls back to origin's ref for
  // the branch this one was cloned from (repoBranch) when `branch` itself doesn't
  // exist on origin yet — e.g. a brand-new agent branch on its first run.
  const baseHeadShaMap: Record<string, string> = {};
  if (!isReadOnly && task.repos.length > 0) {
    const { simpleGit } = await import("simple-git");
    // Each iteration is a network round-trip (`git ls-remote`) with no dependency on
    // any other repo's result, so run them concurrently rather than one at a time —
    // on a multi-repo task this previously added a full round-trip of latency per
    // extra repo, serialized, before the agent could even start.
    await Promise.all(task.repos.map(async (repo: { alias: string; branch?: string | null }) => {
      try {
        const repoDest = getRepoDest(taskId, repo.alias);
        const git = simpleGit(repoDest, gitOptions()).env(safeEnv());
        const tipOf = async (b: string) => remoteHeadSha(await git.raw(["ls-remote", "--heads", "origin", b]).catch(() => ""), b);
        const sha = (await tipOf(branch)) ?? (await tipOf(await resolveBaseBranch(git, repo.branch || gitDefaultBaseBranch)));
        if (sha) {
          baseHeadShaMap[repo.alias] = sha;
        } else {
          // Origin unreachable / ref missing. Fall back to the local HEAD so commits the
          // agent makes itself are still detected — without any baseline, only a dirty
          // tree counts as a change and an agent that committed everything would be
          // reported as "no changes" with nothing pushed for review.
          const localHead = (await git.revparse(["HEAD"]).catch(() => "")).trim();
          if (localHead) {
            baseHeadShaMap[repo.alias] = localHead;
          } else {
            // No local commit either. If origin answers but has no branches at all, the repo
            // is brand new and empty — every commit the agent makes is new work.
            const anyHeads = await git.raw(["ls-remote", "--heads", "origin"]).then((out) => out.trim(), () => null);
            if (anyHeads === "") baseHeadShaMap[repo.alias] = EMPTY_REPO_BASELINE;
          }
        }
      } catch {
        // Best-effort — if this fails we just fall back to commitAll's dirty-tree check below.
      }
    }));
  }

  // ── Remote storage inputs + workload pre-flight ─────────────────────────────────────
  // Staging runs before the agent is spawned, so its time doesn't count against the
  // agent's time budget. Storage credentials stay in this process: the agent only sees
  // the downloaded files under input/.
  const storageSpec = readStoredStorageSpec(task);
  let stagedInputs: { path: string; size: number }[] = [];
  if (storageSpec.inputs.length > 0) {
    await log(taskId, `Staging ${storageSpec.inputs.length} storage input(s) into input/…`, "system");
    const staged = await stageStorageInputs({
      prisma,
      taskId,
      workspacePath: getWorkspacePath(taskId),
      inputs: storageSpec.inputs,
      isRetry: task.retryCount > 0,
      log: (message: string, level: "info" | "system" | "error" = "system") => log(taskId, message, level),
    });
    if (!staged.ok) {
      await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
      await log(taskId, `Task failed while staging inputs: ${staged.error}`, "error");
      return;
    }
    stagedInputs = staged.files;
  }
  // Files-section paths the task mentions (`files/…` from "Copy relative path", or the same path
  // without the prefix): copy those files into `files/…` in the workspace (outside every repo,
  // never committed). Also writes `.files-index.txt` so the agent can fetch others mid-run.
  let referencedFiles: { path: string; size: number; mentioned?: string }[] = [];
  let indexedUserFiles = 0;
  try {
    const staged = await stageReferencedFiles({ prisma, workspacePath: getWorkspacePath(taskId), texts: [task.description, task.context] });
    referencedFiles = staged.files;
    indexedUserFiles = staged.indexed;
    if (staged.files.length > 0) await log(taskId, `Copied ${staged.files.length} referenced file(s) from Files into files/: ${staged.files.slice(0, 5).map((f) => f.path).join(", ")}${staged.files.length > 5 ? ", …" : ""}`, "system");
    if (staged.skipped.length > 0) await log(taskId, `Couldn't copy ${staged.skipped.length} referenced file(s): ${staged.skipped.slice(0, 5).join(", ")}`, "error");
  } catch (err: unknown) {
    await log(taskId, `Couldn't copy referenced files: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  // "Implement this design" hand-off: copy the source task's files into design/ (outside
  // every repo, so they're never committed) — the task's context files point there.
  if (task.sourceTaskId) {
    try {
      const copied = await materializeSourceTaskFiles(prisma, task.sourceTaskId, path.join(getWorkspacePath(taskId), HANDOFF_DIR));
      if (copied.length > 0) await log(taskId, `Copied ${copied.length} file(s) from the source task into ${HANDOFF_DIR}/`, "system");
    } catch (err: unknown) {
      await log(taskId, `Couldn't copy the source task's files: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  const workloadRuntime = getWorkloadRuntime(task.workload);
  const workloadRunCtx = {
    taskId,
    workspacePath: getWorkspacePath(taskId),
    task,
    stagedInputs,
    log: (message: string, level: "info" | "system" | "error" = "system") => log(taskId, message, level),
    prisma,
  };
  if (workloadRuntime.beforeRun) {
    const pre = await workloadRuntime.beforeRun(workloadRunCtx);
    if (!pre.ok) {
      await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
      await log(taskId, `Task failed before the agent started: ${pre.error}`, "error");
      return;
    }
  }

  const promptTask = isRebaseOnly
    ? { ...task, context: effectiveContext, description: "Follow the instructions in the Context section exactly. Do nothing else." }
    : isReviewPr && isReadOnly
    // A "Pull request review" webhook task: someone else's PR, reviewed without changes.
    ? { ...task, context: effectiveContext, description: "Review the pull request per the instructions in the Context section, without changing anything, and end with a PR review comment." }
    : isReviewPr
    ? { ...task, context: effectiveContext, description: "Review the pull request for this task per the instructions in the Context section, make any necessary changes, and end with a PR review comment." }
    : { ...task, context: effectiveContext };
  // Repo memory: the task's repo lessons, chosen once per run within the token budget (keyword
  // scoring, no model call). Logged as one system line with the ids, and recorded on the task.
  const memorySelection = await selectLessonsForTask(task);
  if (memorySelection.ids.length > 0 || task.memoryTokens != null) {
    try {
      await recordInjection(taskId, memorySelection);
      if (memorySelection.ids.length > 0) await log(taskId, injectionLogLine(memorySelection, memorySelection.budget), "system");
    } catch (err) {
      console.error("Repo memory bookkeeping failed (non-fatal):", err);
    }
  }
  const repoLessonsSection = memorySelection.section;
  // User preferences: the owner's style profile, only the categories this run's outputs need
  // (commit/PR ones only when it pushes / opens a PR), within the ~200-token budget. One
  // settings read when off; recorded on the task (tokens + ids) and logged as one line.
  const preferenceSelection = await selectPreferencesForTask({
    id: taskId,
    ownerUserId: await resolveTaskOwnerId(taskId).catch(() => null),
    hasRepos: task.repos.length > 0,
    outputType: task.outputType,
    createPR: task.createPR && !workOnExistingBranch,
    reviewOnly: task.reviewOnly,
    readOnly: isReadOnly,
  });
  if (preferenceSelection.ids.length > 0 || task.preferenceTokens != null) {
    try {
      await recordPreferenceInjection(taskId, preferenceSelection);
      if (preferenceSelection.ids.length > 0) await log(taskId, preferenceInjectionLogLine(preferenceSelection, preferenceSelection.budget), "system");
    } catch (err) {
      console.error("User preference bookkeeping failed (non-fatal):", err);
    }
  }
  const userPreferencesSection = preferenceSelection.section;
  // The Claude CLI loads each repo's CLAUDE.md itself, so CLI runs get a pointer, not a copy.
  const prompt = await buildPrompt(promptTask, isResume, priorLogs, globalInstructions, enableAgentDelegation, stagedInputs, referencedFiles, { inlineClaudeMd: preflightProvider?.type !== "cli", repoLessonsSection, userPreferencesSection });
  // Team stages build their own prompts from promptTask (runTeamPipeline()).
  Object.assign(promptTask, { stagedInputs, referencedFiles, repoLessonsSection, userPreferencesSection });

  // Surface the verification carry-over so it's visible why a resumed run skips
  // a rebuild (or why it doesn't).
  if (isResume) {
    const recorded = readVerifications(getWorkspacePath(taskId));
    if (recorded.length > 0) {
      await log(taskId, `Carrying over ${recorded.length} recorded check(s) from earlier runs: ${recorded.map((v) => `${v.command} (${v.status})`).join(", ")}`, "system");
    }
  }

  // If this task runs as a Team pipeline (see the "Team" toggle on the new-task form),
  // validate the team/roster right here — fail clearly instead of silently falling back
  // to single-agent execution when the team was deleted or left empty after the task
  // was created.
  let teamForPipeline: TeamForRun | null = null;
  if (task.teamId) {
    const team = (task as { team?: TeamForRun | null }).team ?? null;
    if (!team) {
      await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
      await log(taskId, "Team pipeline configuration error: the team assigned to this task no longer exists. Assign a different team or remove it from this task, then retry.", "error");
      return;
    }
    if (team.members.length === 0) {
      await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
      await log(taskId, `Team pipeline configuration error: team "${team.name}" has no members. Add at least one member in Teams before running this task, then retry.`, "error");
      return;
    }
    teamForPipeline = team;
  }

  const timeoutSetting = await prisma.setting.findUnique({ where: { key: "task_timeout_minutes" } });
  const timeoutMinutes = timeoutSetting?.value ? parseInt(timeoutSetting.value, 10) : 60;
  const timeoutDisabled = timeoutMinutes === 0;
  const timeoutMs = timeoutDisabled ? 0 : (isNaN(timeoutMinutes) || timeoutMinutes < 1 ? 60 : timeoutMinutes) * 60000;

  const maxOutputTokensSetting = await prisma.setting.findUnique({ where: { key: "claude_code_max_output_tokens" } });
  const maxOutputTokensParsed = maxOutputTokensSetting?.value ? parseInt(maxOutputTokensSetting.value, 10) : undefined;
  const maxOutputTokens = maxOutputTokensParsed && !isNaN(maxOutputTokensParsed) && maxOutputTokensParsed > 0 ? maxOutputTokensParsed : undefined;

  // Re-resolve rather than reusing the preflight result: repo setup above can take minutes,
  // during which a provider may have been disabled or hit a rate limit.
  const preSpawnOptions = {
    explicitProviderId: task.aiProviderId,
    useSmartProvider: task.useSmartProvider,
    autoSwitch,
  };
  let {
    provider: resolvedAIProvider,
    source: providerSource,
    throttledFallback: preSpawnThrottled,
  } = await getProviderWithinUsageCap(taskId, preSpawnOptions);

  // Same re-check as the pre-flight above: don't shelve a task that's already had its repos
  // cloned on the strength of a throttle that may no longer hold.
  if (!resolvedAIProvider && preSpawnThrottled && !(await revalidateProviderThrottle(preSpawnThrottled))) {
    ({
      provider: resolvedAIProvider,
      source: providerSource,
      throttledFallback: preSpawnThrottled,
    } = await getProviderWithinUsageCap(taskId, preSpawnOptions));
  }

  // Persist the resolved provider onto the task row so the UI (which reads
  // task.aiProviderId / task.aiProvider) reflects the provider actually used instead of
  // silently falling back to displaying the org's default provider as "(default)".
  if (resolvedAIProvider && resolvedAIProvider.id !== task.aiProviderId) {
    await prisma.task.update({ where: { id: taskId }, data: assignProvider(resolvedAIProvider.id) });
  }

  if (!resolvedAIProvider) {
    // Capacity can disappear during repo setup, which runs for minutes. Hold the task for the
    // reset rather than failing work that's already been set up.
    if (preSpawnThrottled?.throttledUntil) {
      await log(taskId, `Provider "${preSpawnThrottled.name}" became throttled during setup (resets ${preSpawnThrottled.throttledUntil.toISOString()}). Holding task until it resets.`, "system");
      await writeTaskStateFile(taskId, task.title, task.repos, "Provider throttled — checked before spawning");
      await prisma.task.update({
        where: { id: taskId },
        data: { ...assignProvider(preSpawnThrottled.id), status: "throttled", nextRetryAt: preSpawnThrottled.throttledUntil },
      });
      return;
    }
    await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
    await log(taskId, providerUnavailableMessage(preSpawnThrottled), "error");
    return;
  }

  const providerMode = resolvedAIProvider.type as "cli" | "api" | "openai" | "claude-pki" | "codex-cli";
  const apiKey = resolvedAIProvider.apiKey || undefined;
  const baseURL = resolvedAIProvider.baseUrl || undefined;
  const settingsModel = resolvedAIProvider.model || undefined;
  // The connection's own per-model prices, which beat the built-in table (src/lib/custom-pricing.ts).
  const customPricing = parseCustomPricing(resolvedAIProvider.customPricing);
  const configDir = resolvedAIProvider.configDir || undefined;
  const providerName = resolvedAIProvider.name;
  // The task's model was chosen against whichever provider was pinned when it was created,
  // and that provider may not be the one running it now — a smart pick or a throttle
  // fallback can move a task between vendors, and `codex-cli` joining the CLI tier makes
  // that a routine occurrence. Handing `claude-opus-5-5` to `codex exec` (or `gpt-5.6-sol` to
  // the Claude CLI) is a guaranteed hard failure, so drop the mismatch and let the provider
  // use its own default instead. Unrecognised ids still pass through untouched, since
  // proxied/self-hosted deployments legitimately use arbitrary model names.
  // Smart Model & Effort Picker: "smart" on the task (or unset while the global setting is on)
  // means the picker chooses — see src/lib/smart-model.ts. `taskModel` never holds "smart".
  const smartChoices = resolveSmartChoices(
    task,
    parseSmartModelSettings((await prisma.setting.findUnique({ where: { key: SMART_MODEL_PICKER_SETTING } }))?.value).enabled,
  );
  let taskModel = smartChoices.taskModel;
  if (taskModel && !modelFitsProvider(taskModel, providerMode)) {
    await log(taskId, `Task model "${taskModel}" isn't a ${providerMode} model. Using provider "${providerName}"'s default instead.`, "system");
    taskModel = undefined;
  }
  // An agent's planning run uses the strong model of whichever connection it landed on.
  taskModel ??= planningRunModel(task, effectiveTierModels(resolvedAIProvider).map);
  const pkiCert = resolvedAIProvider.pkiCertData ? Buffer.from(resolvedAIProvider.pkiCertData) : undefined;
  const pkiPassphrase = resolvedAIProvider.pkiCertPassphrase || undefined;
  const proxyUrl = resolvedAIProvider.proxyUrl || undefined;

  if (providerMode === "claude-pki" && !pkiCert) {
    await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
    await log(taskId, `Provider "${providerName}" is a Claude PKI provider but has no .p12 certificate uploaded. Add one in Settings → AI.`, "error");
    return;
  }

  // For CLI providers: write credentials from DB to disk so the CLI can authenticate as the
  // provider we resolved above — and not as whichever connection happened to write into a
  // shared config dir last.
  if (providerMode === "cli" && resolvedAIProvider.credentialsJson && configDir) {
    try {
      // Ownership-aware (see src/lib/providers/cli-credentials.ts): the freshness guard only
      // applies to a rotation of *this* provider's own token. A config dir shared with
      // another connection — the default when configDir is left blank — is overwritten, so a
      // task can't end up running on the account of a provider the user switched off.
      const decision = syncCredentialsToDisk({
        providerId: resolvedAIProvider.id,
        dir: configDir,
        fileName: ".credentials.json",
        credentialsJson: resolvedAIProvider.credentialsJson,
        expiresAtOf: extractExpiresAt,
        otherProviderCredentials: await otherProviderCredentials(resolvedAIProvider.id),
      });
      if (!decision.write) {
        await log(taskId, `Using the credentials already in ${configDir} (${decision.reason}).`, "system");
      }
    } catch (err) {
      await log(taskId, `Warning: failed to write credentials to disk: ${err instanceof Error ? err.message : String(err)}`, "system");
    }
  }

  if (providerMode === "codex-cli") {
    // Nothing below can work without the binary, and the failure is entirely non-obvious
    // from a task log full of ENOENT — check once, up front, with an actionable message.
    if (!findCodexBinary()) {
      await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
      await log(taskId, `Provider "${providerName}" is a Codex CLI provider, but the binary isn't available to the worker. ${CODEX_NOT_FOUND_MESSAGE}`, "error");
      return;
    }
    if (resolvedAIProvider.credentialsJson) {
      try {
        // Same ownership rule as the Claude CLI above — CODEX_HOME is just as shareable.
        syncCredentialsToDisk({
          providerId: resolvedAIProvider.id,
          dir: resolveCodexHome(configDir),
          fileName: "auth.json",
          credentialsJson: resolvedAIProvider.credentialsJson,
          expiresAtOf: extractCodexExpiresAt,
          otherProviderCredentials: await otherProviderCredentials(resolvedAIProvider.id),
        });
      } catch (err) {
        await log(taskId, `Warning: failed to write Codex auth.json: ${err instanceof Error ? err.message : String(err)}`, "system");
      }
    }
  }

  // Smart Model & Effort Picker: size the task up and pick whichever of model/effort it asks for.
  let smartClassification: Classification | null = null;
  let smartPick: SmartPick | null = null;
  // A stage asking for "smart" effort needs the classification too, even on a task that isn't smart.
  const anyStageSmartEffort = !!teamForPipeline?.members.some((m) => memberWantsSmartEffort(m));
  if (smartChoices.smartModel || smartChoices.smartEffort || anyStageSmartEffort) {
    smartClassification = classifyTask({
      title: task.title,
      description: task.description,
      repoCount: task.repos.length,
      workload: task.workload,
      retryCount: task.retryCount,
      failedAttempts: task.failedAttempts,
      attachmentCount: prompt.attachments?.length ?? 0,
      isRebaseOnly: !!isRebaseOnly,
      isReviewPr: !!isReviewPr,
    });
    if (teamForPipeline) {
      await log(taskId, `Smart model picker: ${COMPLEXITY_LABELS[smartClassification.complexity].toLowerCase()} task${smartClassification.reasons.length ? ` (${smartClassification.reasons.join(", ")})` : ""}; ${smartChoices.smartModel || smartChoices.smartEffort ? "each team member gets a model and effort sized for its role" : "stages set to smart effort get one sized for their role"}.`, "system");
    } else {
      smartPick = planSmartRun({
        classification: smartClassification,
        providerType: providerMode,
        smartModel: smartChoices.smartModel && !taskModel,
        smartEffort: smartChoices.smartEffort,
        connectionModel: settingsModel,
      });
      await log(taskId, describeSmartPick(smartPick, { model: taskModel || settingsModel, effort: smartChoices.taskEffort }), "system");
    }
  }
  // The model/effort the agent runs with.
  const runModel = taskModel || smartPick?.model || settingsModel;
  const runEffort = smartPick?.effort ?? smartChoices.taskEffort;

  // Determine effective model for cost/token calculations
  const liveEffectiveModel = runModel || (providerMode === "api" || providerMode === "claude-pki" ? DEFAULT_ASSISTANT_MODEL : providerMode === "openai" ? "gpt-4o" : providerMode === "codex-cli" ? DEFAULT_CODEX_MODEL : "");

  // Convert cost budget to token budget if provided
  let maxTokens: number | undefined = task.tokenBudget ?? undefined;
  if (task.costBudget && !maxTokens) {
    const pricing = findPricing(liveEffectiveModel, customPricing);
    if (pricing) {
      // Use output token price (more expensive per token) for a conservative estimate
      const pricePerToken = pricing.output / 1_000_000;
      maxTokens = Math.floor(task.costBudget / pricePerToken);
    }
  }

  const budgetLabel = task.costBudget
    ? ` | Cost budget: $${task.costBudget.toFixed(2)}${maxTokens ? ` (~${maxTokens.toLocaleString()} tokens)` : ""}`
    : task.tokenBudget ? ` | Token budget: ${task.tokenBudget.toLocaleString()}` : "";

  const smartPickLabel = providerSource === "smart" ? " [smart-picked]" : providerSource === "fallback" ? " [fallback]" : "";
  const effortLabel = runEffort ? ` | Effort: ${runEffort}` : "";
  await log(taskId, `Provider: ${providerName} (${providerMode})${smartPickLabel} | Timeout: ${timeoutDisabled ? "disabled" : `${Math.round(timeoutMs / 60000)} min`} | Model: ${runModel || "default"}${budgetLabel}${effortLabel}`, "system");

  // Per-task external tool access (Settings → Agent Tools + the task's own overrides):
  // tokens for granted CLIs, stripped credentials + a PATH shim for denied ones. See
  // src/lib/agent-tools.ts. Failing to prepare it fails the task rather than running
  // the agent with access nobody granted.
  let agentTools: PreparedAgentTools;
  try {
    agentTools = await prepareAgentTools(taskId, deniedSecretOverrides(gateTask, deniedSecrets).toolAccess);
  } catch (err) {
    const msg = `Failed to prepare agent tool access: ${err instanceof Error ? err.message : String(err)}`;
    await log(taskId, msg, "error");
    await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
    return;
  }
  // Cap the window the agent's conversation is compacted at (default 400k tokens), so long runs
  // on 1M-context models don't keep paying for stale tool output. The Claude CLI takes it as an
  // env var (src/lib/auto-compact.ts); every other provider gets it via createProvider() and
  // applies it against its own model's context window (src/lib/context-compaction.ts).
  const autoCompactSetting = await prisma.setting.findUnique({ where: { key: AUTOCOMPACT_SETTING_KEY } });
  const autoCompactWindow = resolveAutoCompactWindow(autoCompactSetting?.value);
  Object.assign(agentTools.env.set, autoCompactEnv(autoCompactSetting?.value));
  await log(taskId, describeCompactionPlan(providerMode, autoCompactWindow, liveEffectiveModel), "system");
  // How long a Claude CLI run stays open for background work the agent left running when it
  // ended its turn, before those processes are killed (src/lib/providers/cli-background.ts).
  const backgroundGraceSetting = await prisma.setting.findUnique({ where: { key: BACKGROUND_GRACE_SETTING_KEY } }).catch(() => null);
  const backgroundGraceMs = resolveBackgroundGraceMinutes(backgroundGraceSetting?.value, process.env[BACKGROUND_GRACE_ENV]) * 60_000;
  if (agentTools.summary.length > 0) await log(taskId, `Tool access: ${agentTools.summary.join(" | ")}`, "system");
  if (agentTools.promptSection) prompt.system = `${prompt.system}\n\n${agentTools.promptSection}`;

  // Secrets vault (docs/design/secrets-vault.md): the secrets granted to this task / its
  // recurring template / its agent, decrypted now and handed to the agent's process as env
  // vars — never put in the prompt. Their values are registered with the log redactor first.
  // Key material is always stripped from the agent's env. A push-only run starts no agent.
  agentTools.env.unset.push(...VAULT_KEY_ENV_VARS);
  let vaultPrompt = "";
  if (!approvedPush) {
    try {
      const vault = await prepareVaultSecrets({ id: task.id, title: task.title, agentId: task.agentId, recurringTemplateId: task.recurringTemplateId }, deniedSecrets);
      Object.assign(agentTools.env.set, vault.env);
      if (vault.summary) await log(taskId, vault.summary, "system");
      vaultPrompt = vault.promptSection;
      if (vault.promptSection) prompt.system = `${prompt.system}\n\n${vault.promptSection}`;
    } catch (err) {
      await log(taskId, `Couldn't prepare vault secrets, continuing without them: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  // External MCP servers (Settings → MCP Servers): every enabled server is handed to
  // the agent CLI. A broken config is logged and skipped rather than failing the task —
  // unlike tool access, leaving MCP servers out never widens what the agent can do.
  // Connectors (the Connectors & Vault page): only the ones this task selected (Task.connectors),
  // for the task owner's connected accounts, served by the worker's localhost connectors
  // MCP server under a per-run token — the OAuth tokens never reach the agent. Like MCP
  // servers, a failure is logged and the run continues without them.
  let connectors: PreparedConnectors = { server: undefined, promptSection: "", summary: "", cleanup: async () => {} };
  try {
    connectors = await prepareConnectors({
      taskId,
      selection: deniedSecretOverrides(gateTask, deniedSecrets).connectors,
      providerType: providerMode,
      workspaceRoot: getWorkspacePath(taskId),
      log: (line) => log(taskId, line, "system"),
      gate: connectorApprovalGate(prisma, gateTask),
    });
  } catch (err) {
    await log(taskId, `Failed to prepare connectors, continuing without them: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  if (connectors.summary) await log(taskId, connectors.summary, "system");
  if (connectors.promptSection) prompt.system = `${prompt.system}\n\n${connectors.promptSection}`;

  let mcpServers: PreparedMcpServers = { mcp: undefined, promptSection: "", serverNames: [], summary: "", cleanup: async () => {} };
  try {
    mcpServers = await prepareMcpServers(taskId, providerMode, connectors.server ? [connectors.server] : [], deniedSecretOverrides(gateTask, deniedSecrets).mcpExclude, {
      // Every call to an external server passes through the worker: approval rules decide.
      gate: mcpToolGate(prisma, gateTask, { planning: isInternalPlanningRun(task.labels) }),
      audit: async (call, outcome) => {
        if (!call.readOnly && outcome !== "blocked") await log(taskId, `External connection · ${call.server} · ${call.tool}${outcome === "error" ? " failed" : ""}`, "system").catch(() => {});
      },
      cwd: getWorkspacePath(taskId),
      env: applyEnvOverlay(agentBaseEnv(), agentTools.env),
    });
  } catch (err) {
    await log(taskId, `Failed to prepare MCP servers, continuing without them: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  if (mcpServers.summary) await log(taskId, mcpServers.summary, "system");
  if (mcpServers.promptSection) prompt.system = `${prompt.system}\n\n${mcpServers.promptSection}`;

  // Which of the workload's downloadable tools this worker has (Settings → Plugins), so the
  // agent relies only on those and tells the user what to download otherwise; and the
  // Library files offered to this workload (Files → Agent tools → Library).
  const toolsPrompt = buildInstalledToolsPrompt(workloadPlugin, workerCapabilities, componentPromptDetails());
  let libraryPrompt = "";
  let offeredLibraryFiles: { id: string; name: string }[] = [];
  try {
    const libraryFiles = presentOnDisk(libraryFilesForWorkload(await listLibraryFiles(prisma), task.workload));
    libraryPrompt = buildLibraryPrompt(libraryFiles, (f) => libraryFilePath(f));
    offeredLibraryFiles = libraryFiles;
    if (libraryFiles.length > 0) await log(taskId, `Library: ${libraryFiles.map((f) => f.name).join(", ")}`, "system");
  } catch (err) {
    await log(taskId, `Couldn't read the library, continuing without it: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  // Skills Library: every skill is written into the workspace (the Claude CLI discovers them as
  // project skills) and listed in the prompt for every provider. See src/lib/skills-runtime.ts.
  let skillsPrompt = "";
  try {
    // Every run but rebase/PR-review can also change the library (.skill-updates.json, applied
    // after the run by applyRequestedSkillUpdates()).
    const staged = await stageSkillsForTask(getWorkspacePath(taskId), { allowUpdates: !isRebaseOnly && !isReviewPr });
    skillsPrompt = staged.promptSection;
    for (const w of staged.warnings) await log(taskId, w, "error");
    if (staged.skills.length > 0) await log(taskId, `Skills: ${staged.skills.map((s) => s.name).join(", ")}`, "system");
  } catch (err) {
    await log(taskId, `Couldn't prepare the Skills Library, continuing without it: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  // Voice: the built-in writing-style skill, pasted in whole for tasks that write external
  // communication (labelled external-comms, or detected and then labelled). See src/lib/voice.ts.
  let voicePrompt = "";
  if (!isRebaseOnly && !isReviewPr) {
    try {
      const voice = await resolveVoiceForTask({ id: taskId, title: task.title, description: task.description, workload: task.workload, labels: task.labels ?? null });
      voicePrompt = voice.promptSection;
      if (voice.logLine) await log(taskId, voice.logLine, "system");
    } catch (err) {
      await log(taskId, `Couldn't prepare the Voice skill, continuing without it: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  // Every workload: how to ask for a missing tool (the task pauses for approval instead of the
  // agent installing or working around it), what earlier approvals installed, and — once —
  // what the user decided about this task's own request. See src/lib/agent-packages.ts.
  let toolRequestSections: string[] = [];
  if (!isRebaseOnly && !isReviewPr) {
    try {
      toolRequestSections = await toolRequestPromptSections(prisma, task, getWorkspacePath(taskId), workerCapabilities);
    } catch (err) {
      await log(taskId, `Couldn't prepare the tool-request instructions, continuing without them: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  // The user's Files section: how to look a file up in .files-index.txt and fetch it mid-run
  // (startFileRequestWatcher() below serves the requests while the agent runs).
  const fileRequestsPrompt = isRebaseOnly || isReviewPr ? "" : buildFileRequestsSection(indexedUserFiles);
  // Where output/ ends up, and how to keep something for later tasks (.library-save.json,
  // saved after the run by saveRequestedLibraryFiles()).
  const librarySavePrompt = isRebaseOnly || isReviewPr ? "" : buildLibrarySaveSection();
  // How to flag the result for the user (.needs-attention.json, read after a successful run by
  // collectRunFlag()), so a finding from a run that changed nothing doesn't sit unseen in Done.
  // Not for maintenance passes or an agent's planning cycles. See src/lib/run-flags.ts.
  const runFlagPrompt = isRebaseOnly || isReviewPr || isInternalPlanningRun(task.labels) ? "" : buildRunFlagPromptSection(getWorkspacePath(taskId), droppedFlagReason);
  // Approval rules: which actions this task must ask the user for (and how), and — once — what
  // the user decided about what it asked. See src/lib/approval-gates-runtime.ts.
  let approvalSections: string[] = [];
  try {
    approvalSections = await approvalPromptSections(prisma, gateTask, getWorkspacePath(taskId), {
      pushBranch: workOnExistingBranch && !isReadOnly ? branch : null,
      externalTools: mcpServers.serverNames.some((n) => n !== connectors.server?.name),
    });
  } catch (err) {
    await log(taskId, `Couldn't prepare the approval-rule instructions, continuing without them: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  for (const section of [toolsPrompt, libraryPrompt, skillsPrompt, voicePrompt, fileRequestsPrompt, librarySavePrompt, runFlagPrompt, ...toolRequestSections, ...approvalSections, LONG_RUNNING_COMMANDS_GUIDANCE]) {
    if (section) prompt.system = `${prompt.system}\n\n${section}`;
  }

  // "Allow subtasks" (Advanced Options): tell the agent it may queue follow-up tasks via
  // .subtasks.json. Rebase-only / PR-review runs are maintenance passes on existing work,
  // so they never get it. The worker turns the file into tasks after a successful run —
  // see createRequestedSubtasks().
  const subtasksPrompt = task.allowSubtasks && !isRebaseOnly && !isReviewPr
    ? buildSubtasksPromptSection(getWorkspacePath(taskId), task.repos.map((r: { alias: string }) => r.alias))
    : "";
  if (subtasksPrompt) {
    prompt.system = `${prompt.system}\n\n${subtasksPrompt}`;
    await log(taskId, `Subtask creation enabled: the agent can queue follow-up tasks via ${SUBTASKS_FILE}`, "system");
  }

  const makeProvider = (model: string | undefined, effort: string | undefined) => createProvider(providerMode, {
    agentEnv: agentTools.env,
    mcp: mcpServers.mcp,
    apiKey,
    model,
    baseURL,
    timeoutMs,
    maxTokens,
    configDir,
    maxOutputTokens,
    pkiCert,
    pkiPassphrase,
    proxyUrl,
    effort,
    customPricing,
    autoCompactWindow,
    backgroundGraceMs,
  });
  // What the agent can't reach, so it doesn't spend its run on a refusal it can't change.
  if (isolationStatus().active) prompt.system += `\n\n${ISOLATION_PROMPT}`;
  const openWarning = isolationWarning();
  if (openWarning) await log(taskId, openWarning, "error");
  // A secret value pasted into the task text (or carried in from earlier logs) never reaches the model.
  {
    const system = redactTaskValues(taskId, prompt.system);
    const user = redactTaskValues(taskId, prompt.user);
    if (system !== prompt.system || user !== prompt.user) {
      prompt.system = system;
      prompt.user = user;
      await log(taskId, "Vault: the task text contained a stored secret's value; it was replaced with [secret:<name>] before reaching the model. Use the environment variable instead.", "system");
    }
  }
  const provider = makeProvider(runModel, runEffort);
  // A run interrupted by a usage limit or a login hand-off re-opens its own Claude session
  // rather than starting over (src/lib/providers/cli-session.ts).
  const sessionPlan = planSessionResume({
    stored: storedAgentSession(task),
    isResume,
    providerType: providerMode,
    isTeam: !!teamForPipeline,
    isRebaseOnly: !!isRebaseOnly,
    isReviewPr: !!isReviewPr,
  });
  if (sessionPlan.resume && provider instanceof CliProvider) {
    if (prepareSessionForResume(sessionPlan.session, effectiveClaudeConfigDir(configDir))) {
      provider.resume = {
        sessionId: sessionPlan.session.sessionId,
        message: buildSessionResumeMessage({
          reason: "a usage limit or a sign-in problem stopped it",
          extraSections: resumeContextSections(effectiveContext),
        }),
      };
    } else {
      await log(taskId, "The previous run's Claude session isn't available on this worker. Starting a fresh session.", "system");
    }
  }
  // Team stages: each runs with its own model/effort — the task's pinned model, else the stage's
  // model tier mapped through this connection, else the smart pick, else the default; and the
  // stage's effort override, else the task's (src/lib/stage-run-settings.ts). A stage that ends up
  // with exactly the task's model/effort reuses the task's provider (and any resumed session).
  const stageTierModels = effectiveTierModels(resolvedAIProvider);
  const teamStageProvider = teamForPipeline
    ? (member: TeamForRun["members"][number]): StageProviderPick => {
        const stageSmartEffort = memberWantsSmartEffort(member);
        const tier = normalizeModelTier(member.modelTier);
        const wantsSmart = smartClassification && (smartChoices.smartModel || smartChoices.smartEffort || stageSmartEffort);
        const pick = wantsSmart
          ? pickTeamStage({
              classification: smartClassification!,
              providerType: providerMode,
              memberName: member.name,
              memberInstructions: member.instructions,
              // A stage's tier is the stronger hint: the picker only chooses a model for stages without
              // one (or whose tier this connection can't map — then the pick is the fallback).
              smartModel: smartChoices.smartModel && !taskModel && !(tier && stageTierModels.map[tier]),
              // An explicit stage level wins over the picker; "smart" on the stage asks for it.
              smartEffort: (smartChoices.smartEffort && !normalizeEffort(member.effort)) || stageSmartEffort,
              connectionModel: settingsModel,
            })
          : null;
        const settings = resolveStageRun({
          providerType: providerMode,
          providerName,
          taskModel,
          connectionModel: settingsModel,
          tierModels: stageTierModels.map,
          tierSource: stageTierModels.source,
          taskEffort: smartChoices.taskEffort,
          member,
          smartPick: pick,
        });
        const labels: string[] = [];
        if (pick) {
          labels.push(`Smart model picker: ${pick.role} role → ${settings.model || "provider default"}${settings.effort ? ` @ ${settings.effort} effort` : ""}.`);
        }
        labels.push(describeStageRun(settings));
        const sameAsTask = (settings.model || undefined) === (runModel || undefined) && (settings.effort || undefined) === (runEffort || undefined);
        return {
          provider: sameAsTask ? provider : makeProvider(settings.model, settings.effort),
          model: settings.model || undefined,
          labels,
          settings,
        };
      }
    : null;

  // `memberId` (team stages only): also hand over messages addressed to that member;
  // without it, only unaddressed ones — a message for a later member waits for its stage.
  const getNextMessage = async (memberId?: string) => {
    const msg = await prisma.taskMessage.findFirst({
      where: { taskId, sentAt: null, OR: [{ memberId: null }, ...(memberId ? [{ memberId }] : [])] },
      orderBy: { createdAt: "asc" },
    });
    if (!msg) return null;
    await prisma.taskMessage.update({ where: { id: msg.id }, data: { sentAt: new Date() } });
    // Note: the "user" TaskLog entry is already written by POST /api/tasks/[id]/message
    // at send time (so it shows up immediately in the UI). Don't log it again here —
    // this just marks the message consumed and hands its content to the provider to
    // inject into the live conversation.
    recordTaskMessagePrompt(taskId, msg.content);
    return { id: msg.id, content: msg.content };
  };

  const isCancelled = async () => {
    const t = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } });
    return t?.status === "killed";
  };

  await log(taskId, `Executing task with ${task.repos.length} repo(s). Workspace: ${getWorkspacePath(taskId)}`, "system");

  // Image attachments (pasted / dropped screenshots) go into the workspace once, here,
  // for every provider type and before any team stage runs — the prompt already tells
  // the agent they're there, so a file we couldn't copy is logged rather than skipped.
  if (prompt.attachments && prompt.attachments.length > 0) {
    const copiedAttachments = copyAttachmentsToWorkspace(prompt.attachments, getWorkspacePath(taskId), task.attachmentsFolder);
    if (copiedAttachments.copied.length > 0) {
      await log(taskId, `Attached image(s) copied into the workspace: ${copiedAttachments.copied.join(", ")}`, "system");
    }
    for (const miss of copiedAttachments.missing) {
      await log(taskId, `Attached image "${miss.name}" could not be copied into the workspace: ${miss.reason}. The agent won't be able to see it.`, "error");
    }
  }

  // Usage is stored as a running total over every run of the task: a resume (rate limit,
  // provider hand-off, approval, tool request, requested changes, re-run) adds to what the
  // earlier runs spent instead of replacing it. `estimatedCost` is what the metered
  // providers billed, or for subscription CLIs (Claude, Codex) the same usage at API prices.
  const priorUsage = usageOf({
    inputTokens: task.inputTokens ?? 0,
    outputTokens: task.outputTokens ?? 0,
    cacheReadTokens: task.cacheReadTokens ?? 0,
    cacheCreationTokens: task.cacheCreationTokens ?? 0,
  });
  const priorHasUsage = priorUsage.inputTokens + priorUsage.outputTokens + (priorUsage.cacheReadTokens ?? 0) + (priorUsage.cacheCreationTokens ?? 0) > 0;
  // A task that ran before costs were stored (or on an unpriced model) is re-priced from its
  // stored tokens where possible, so the total doesn't stay unknown forever.
  const priorCost: number | null = task.estimatedCost ?? (priorHasUsage ? usageCost(liveEffectiveModel, priorUsage, customPricing) : 0);
  const usageColumns = (run: Partial<TokenUsage> & { costUsd?: number | null }, model: string | null | undefined) => {
    const total = addUsage(priorUsage, usageOf(run));
    const cost = addCost(priorCost, runCostOf(run, model || liveEffectiveModel, customPricing));
    return {
      data: {
        inputTokens: total.inputTokens,
        outputTokens: total.outputTokens,
        cacheReadTokens: total.cacheReadTokens ?? 0,
        cacheCreationTokens: total.cacheCreationTokens ?? 0,
        ...(cost !== null ? { estimatedCost: cost } : {}),
      },
      total,
      cost,
    };
  };

  let tokenUpdateTimeout: ReturnType<typeof setTimeout> | null = null;
  const onTokenUpdate: TokenUpdateCallback = (live) => {
    if (tokenUpdateTimeout) clearTimeout(tokenUpdateTimeout);
    tokenUpdateTimeout = setTimeout(() => {
      prisma.task.update({ where: { id: taskId }, data: usageColumns(live, liveEffectiveModel).data }).catch(() => {});
    }, 2000);
  };

  const agentSpan = {
    providerType: providerMode,
    requestModel: liveEffectiveModel || undefined,
    attributes: { "ctm.provider.name": providerName },
  };
  // GenAI backends name a run (a trace) after its agent, so the agent is the task: a single
  // agent is one `invoke_agent <task title>` span carrying the usage; a team run is an
  // `invoke_agent <task title>` span with no model or usage of its own, whose members are
  // `invoke_agent <member>` sub-agents carrying theirs (see runTeamPipeline).
  const taskAgentName = task.title.trim() || taskId;
  const agentRunStartedAt = new Date();
  // What this run uses, so the task page can show a smart pick (or the provider default)
  // instead of "Smart model". Team runs pick per member, so they record nothing here.
  if (!teamForPipeline) {
    await prisma.task.update({
      where: { id: taskId },
      data: { lastRunModel: runModel || null, lastRunEffort: runEffort || null },
    }).catch(() => {});
  }
  // Publishes output/ (Files and/or the remote bucket, per the task's storage settings).
  // `partial` = the run didn't complete; that copy is replaced by the task's next publish.
  // Every output type publishes: for file/design/video tasks output/ is the deliverable; for
  // `result` and `repository` tasks it's incidental (published alongside the inline answer or
  // PR when the agent wrote files there, silently skipped otherwise).
  const outputTitle = task.title;
  const publishOutputs = (partial: boolean) => publishTaskOutputs(
    {
      prisma,
      taskId,
      title: outputTitle,
      workspacePath: getWorkspacePath(taskId),
      output: storageSpec.output,
      partial,
      incidental: !isFileOutput,
      log: (message: string, level: "info" | "system" | "error" = "system") => log(taskId, message, level),
    },
    { upload: uploadStorageOutputs, save: saveOutputDirToFiles },
  );
  pendingOutputPublish.set(taskId, async () => {
    // A task deleted mid-run has nowhere to publish to.
    const exists = await prisma.task.findUnique({ where: { id: taskId }, select: { id: true } }).catch(() => null);
    if (!exists) return;
    const published = await publishOutputs(true);
    if (!published.ok) await log(taskId, `Some output files couldn't be published: ${published.error}`, "error").catch(() => {});
  });
  const stopFileRequestWatcher = fileRequestsPrompt
    ? startFileRequestWatcher({ prisma, workspacePath: getWorkspacePath(taskId), log: (m, level) => log(taskId, m, level ?? "system") })
    : () => {};
  const result: ExecutionResult & { awaitingApproval?: boolean } = await (approvedPush
    // An approved push: the agent finished last run; only the commit/push below is left.
    ? Promise.resolve<ExecutionResult>({ success: true, shouldRetry: false, inputTokens: 0, outputTokens: 0 })
    : teamForPipeline
    ? withTaskSpan(taskId, `invoke_agent ${taskAgentName.slice(0, 120)}`, {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": taskAgentName,
        "gen_ai.agent.id": taskId,
        "gen_ai.conversation.id": taskId,
        "gen_ai.provider.name": genAiProviderName(providerMode),
        "ctm.provider.type": providerMode,
        "ctm.provider.name": providerName,
        "ctm.team.name": teamForPipeline.name,
      }, () => runTeamPipeline(
        taskId,
        teamForPipeline,
        promptTask,
        provider,
        getWorkspacePath(taskId),
        isResume,
        priorLogs,
        globalInstructions,
        enableAgentDelegation,
        getNextMessage,
        isCancelled,
        onTokenUpdate,
        [agentTools.promptSection, vaultPrompt, mcpServers.promptSection, connectors.promptSection, toolsPrompt, libraryPrompt, skillsPrompt, voicePrompt, fileRequestsPrompt, librarySavePrompt, subtasksPrompt].filter(Boolean).join("\n\n"),
        agentSpan,
        parseTeamProgress(task.teamProgress),
        teamStageProvider,
      ).then((executed) => {
        const errorType = agentRunErrorType(executed);
        if (errorType) markSpanFailed(executed.error ?? "Team pipeline failed", errorType);
        return executed;
      }))
    : withAgentSpan(taskId, { agentName: taskAgentName, agentId: taskId, ...agentSpan, prompt }, () =>
        provider.execute(taskId, prompt, async (chunk: string, level: "info" | "error" | "system" = "info") => {
          await log(taskId, chunk, level);
        }, getNextMessage, getWorkspacePath(taskId), isCancelled, onTokenUpdate))
  ).finally(() => {
    stopFileRequestWatcher();
    releaseVaultRun(taskId);
    return Promise.all([agentTools.cleanup(), mcpServers.cleanup(), connectors.cleanup()]);
  });

  await settleUndeliveredMessages(taskId, result);

  // Keep the session only when the run was interrupted and will resume; anything else clears it.
  if (!teamForPipeline) {
    const keep = providerMode === "cli" && shouldKeepSession(result);
    await prisma.task.update({
      where: { id: taskId },
      data: keep
        ? { agentSessionId: result.sessionId, agentSessionDir: effectiveClaudeConfigDir(configDir) }
        : { agentSessionId: null, agentSessionDir: null },
    }).catch(() => {});
  }

  // The model that actually answered beats the one we asked for (the CLI can fall back to its
  // default, and with no model pinned this is the only place the real one shows up).
  if (!teamForPipeline && result.model && result.model !== "<synthetic>" && result.model !== runModel) {
    await prisma.task.update({ where: { id: taskId }, data: { lastRunModel: result.model } }).catch(() => {});
  }

  // Library files are read in place, so "the agent used it" = this run's log mentions its path.
  await recordLibraryUseFromLogs(taskId, offeredLibraryFiles, agentRunStartedAt);

  if (tokenUpdateTimeout) clearTimeout(tokenUpdateTimeout);

  // After CLI execution, read credentials back from disk and update the DB if they changed.
  // Claude CLI refreshes OAuth tokens automatically and writes the new credentials to disk,
  // so we must sync them back to the DB or the next run will use the stale (expired) token.
  if (providerMode === "cli") {
    try {
      const { homedir } = await import("os");
      const effectiveConfigDir = configDir || path.join(homedir(), ".claude");
      const credFile = path.join(effectiveConfigDir, ".credentials.json");
      // Only adopt a rotation from a config dir this provider owns. In a dir shared with
      // another connection, what's there may be that connection's login, and copying it onto
      // this row would leave two providers permanently pointing at one account.
      if (fs.existsSync(credFile) && canAdoptDiskCredentials(effectiveConfigDir, resolvedAIProvider.id)) {
        const freshCreds = fs.readFileSync(credFile, "utf8").trim();
        if (freshCreds && freshCreds !== (resolvedAIProvider.credentialsJson ?? "").trim()) {
          await prisma.aIProvider.update({
            where: { id: resolvedAIProvider.id },
            data: { credentialsJson: freshCreds },
          });
          await log(taskId, "CLI credentials refreshed and saved to DB.", "system");
        }
      }
    } catch (err) {
      await log(taskId, `Warning: failed to sync refreshed credentials to DB: ${err instanceof Error ? err.message : String(err)}`, "system");
    }
  }

  // Codex may refresh its login while running. Keep the database copy in sync so a
  // container restart does not discard the refreshed native auth.json.
  if (providerMode === "codex-cli") {
    try {
      const authFile = codexAuthFile(configDir);
      // Same ownership rule as the Claude CLI sync-back above.
      if (fs.existsSync(authFile) && canAdoptDiskCredentials(resolveCodexHome(configDir), resolvedAIProvider.id)) {
        const freshAuth = fs.readFileSync(authFile, "utf8").trim();
        if (freshAuth && freshAuth !== (resolvedAIProvider.credentialsJson ?? "").trim()) {
          await prisma.aIProvider.update({ where: { id: resolvedAIProvider.id }, data: { credentialsJson: freshAuth } });
          await log(taskId, "Codex CLI auth.json refreshed and saved to DB.", "system");
        }
      }
    } catch (err) { await log(taskId, `Warning: failed to sync Codex auth.json: ${err instanceof Error ? err.message : String(err)}`, "system"); }
  }

  // This run's cost (for the budget message below) and the task's running totals.
  const thisRunCost = runCostOf(result, result.model || liveEffectiveModel, customPricing);
  const saveUsage = async () => {
    const run = usageOf(result);
    const hasRunUsage = run.inputTokens + run.outputTokens + (run.cacheReadTokens ?? 0) + (run.cacheCreationTokens ?? 0) > 0;
    if (!hasRunUsage) return;
    const { data, total, cost } = usageColumns(result, result.model);
    await prisma.task.update({ where: { id: taskId }, data });
    const fmt = (n: number | undefined) => (n ?? 0).toLocaleString();
    const priced = isSubscriptionProvider(providerMode) ? " (at API prices)" : "";
    await log(
      taskId,
      `Tokens used this run: input ${fmt(run.inputTokens)}, output ${fmt(run.outputTokens)}, cache read ${fmt(run.cacheReadTokens)}, cache write ${fmt(run.cacheCreationTokens)}` +
        (thisRunCost !== null ? ` | Cost${priced}: $${thisRunCost.toFixed(5)}` : " | Cost: unknown (no price for this model)") +
        (priorHasUsage ? ` | Task total: input ${fmt(total.inputTokens)}, output ${fmt(total.outputTokens)}${cost !== null ? `, $${cost.toFixed(5)}` : ""}` : ""),
      "system",
    );
  };

  const current = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } });
  if (current?.status === "killed" || current?.status === "failed") {
    // Still save token usage even if killed
    await saveUsage();
    return;
  }

  // Save token usage regardless of result
  await saveUsage();

  // A team member that needs manual approval just finished: park the task until a human
  // approves its output (or asks for a revision) on the task page. Nothing is committed or
  // pushed yet — the workspace is kept as-is and the next run (re-queued by the approval,
  // with retryCount bumped so it reuses this workspace) carries on from the next member.
  if (result.awaitingApproval) {
    authFailedProvidersByTask.delete(taskId);
    if (resolvedAIProvider.throttledUntil) {
      await prisma.aIProvider.update({ where: { id: resolvedAIProvider.id }, data: { throttledUntil: null } });
    }
    try {
      fs.rmSync(path.join(getWorkspacePath(taskId), ".task-state.md"), { force: true });
    } catch { /* best effort */ }
    await prisma.task.update({ where: { id: taskId }, data: { status: AWAITING_APPROVAL_STATUS, nextRetryAt: null } });
    await log(taskId, "Task is waiting for manual approval before the team pipeline continues.", "system");
    return;
  }

  // The agent asked for tools it doesn't have (.tool-requests.json): park the task until the
  // user approves or declines. Like a team gate, nothing is committed or saved yet — the
  // resumed run (retryCount bumped) carries on in this workspace. A rate limit or dead login
  // is handled below as usual; the file stays and is picked up after that run.
  const wasKilled = (await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } }))?.status === "killed";
  if (!wasKilled && !result.authFailed && !result.retryAfter) {
    const parked = await collectToolRequest(prisma, taskId, getWorkspacePath(taskId), (m, level) => log(taskId, m, level ?? "system"))
      // Approval rules: public posts / external messages the agent prepared and connector calls
      // the gate blocked this run park the task the same way (src/lib/approval-gates-runtime.ts).
      || await collectAgentApprovalRequests(prisma, gateTask, getWorkspacePath(taskId), (m, level) => log(taskId, m, level ?? "system"));
    if (parked) {
      authFailedProvidersByTask.delete(taskId);
      if (resolvedAIProvider.throttledUntil) {
        await prisma.aIProvider.update({ where: { id: resolvedAIProvider.id }, data: { throttledUntil: null } });
      }
      return;
    }
  }

  // The provider's login is dead ("Failed to authenticate: OAuth session expired and could not
  // be refreshed", a revoked API key, …). That's not the task's fault and retrying on the same
  // connection can't fix it, so hand the task — and whatever work is already in its workspace —
  // to another enabled provider and resume from there. Returns false when there's nobody to
  // hand it to, in which case the task falls through to the ordinary failure path.
  async function handOffAfterAuthFailure(): Promise<boolean> {
    const provider = resolvedAIProvider!;
    const failed = authFailedProvidersByTask.get(taskId) ?? new Set<string>();
    failed.add(provider.id);
    authFailedProvidersByTask.set(taskId, failed);

    await log(taskId, `Provider "${providerName}" could not authenticate: ${result.error ?? "credentials expired"}. Its credentials need to be re-entered in Settings → AI Providers.`, "error");
    recordProviderAuthFailure({
      provider: { id: provider.id, name: provider.name, type: provider.type },
      source: "task_run",
      reason: result.error ?? "Credentials expired",
      taskId,
    });
    // Keep the smart picker off this connection until its login works again.
    await markProviderAuthFailed(provider.id);
    await notifyProviderAuthFailure(provider, result.error ?? "Credentials expired");

    if (!autoSwitch) {
      await log(taskId, noSwitchReason, "system");
      return false;
    }

    const altProvider = await findHandOffProvider([...failed], { smartPickableOnly: smartMode });
    if (!altProvider) {
      await log(taskId, "No other enabled, un-throttled provider is available to continue this task.", "system");
      return false;
    }

    await log(taskId, `Switching to "${altProvider.name}" and continuing the task from where it left off.`, "system");
    await writeTaskStateFile(taskId, task!.title, task!.repos, `Provider "${providerName}" failed to authenticate — switching to ${altProvider.name}`);
    await prisma.task.update({
      where: { id: taskId },
      data: {
        ...assignProvider(altProvider.id),
        status: "pending",
        retryCount: { increment: 1 },
        nextRetryAt: null,
      },
    });
    return true;
  }

  if (result.success || result.budgetExceeded) {
    authFailedProvidersByTask.delete(taskId);
    // It just ran, so its login works: the smart picker may choose it again.
    await clearProviderAuthFailed(resolvedAIProvider.id);
    // Clear any stale throttle flag — provider is working again
    if (resolvedAIProvider.throttledUntil) {
      await prisma.aIProvider.update({
        where: { id: resolvedAIProvider.id },
        data: { throttledUntil: null },
      });
    }

    // The task-state file describes an *interruption*, and buildPrompt() prefers it
    // over fresh logs. This run finished, so anything still on disk is from an older
    // attempt — drop it, or a later resume (manual retry, review iteration) gets fed
    // a stale "you were interrupted doing X" snapshot. The verification ledger is
    // deliberately kept: it's fingerprinted against the working tree, so it stays
    // valid across runs and expires itself when the source changes.
    try {
      fs.rmSync(path.join(getWorkspacePath(taskId), ".task-state.md"), { force: true });
    } catch { /* best effort */ }

    if (result.budgetExceeded) {
      const used = budgetTokensOf(result);
      if (task.costBudget) {
        const actualCost = thisRunCost ?? 0;
        await log(taskId, `Cost budget reached ($${actualCost.toFixed(4)} spent / $${task.costBudget.toFixed(2)} budget). Committing work completed so far.`, "system");
      } else {
        await log(taskId, `Token budget reached (${used.toLocaleString()} / ${task.tokenBudget?.toLocaleString()} tokens used). Committing work completed so far.`, "system");
      }
    }
    // Grab the last AI info log now — this is the same "result" summary shown on the task
    // detail page (see src/app/tasks/[id]/page.tsx) once the task is terminal. Computed here,
    // before any git/PR work below, since none of that work adds further "info"-level logs.
    const lastAILogEarly = await prisma.taskLog.findFirst({
      where: { taskId, level: "info", createdAt: { gte: runStartedAt } },
      orderBy: { createdAt: "desc" },
    });
    const lastAIMessage = lastAILogEarly?.content?.trim() || undefined;
    // Same message, but with any "## Test Plan" section it contains stripped out — that
    // section is already surfaced separately (via extractTestPlan below) in the PR body,
    // so keep the "## Result" section from duplicating it.
    // User preferences with PR rules ask the agent for a `PR title:` line (PR_TITLE_INSTRUCTION):
    // it becomes the PR's title and is left out of the body.
    const askedForPrTitle = !!userPreferencesSection && userPreferencesSection.includes(PR_TITLE_INSTRUCTION);
    const preferredPrTitle = askedForPrTitle ? extractPrTitle(lastAIMessage) : null;
    const resultForPR = (preferredPrTitle && lastAIMessage ? stripPrTitleLine(lastAIMessage) : lastAIMessage)
      ?.replace(/##\s*Test Plan\s*\n[\s\S]*?(?=\n##\s|$)/i, "")
      .trim() || undefined;
    const prTitle = preferredPrTitle ?? task.title;

    if (!isFileOutput) {
      // Files the agent left in output/ alongside its inline result (or its PR). A problem here
      // is logged (publishTaskOutputs' summary line) but doesn't fail a run whose real
      // deliverable is the answer or the commits.
      pendingOutputPublish.delete(taskId);
      await publishOutputs(false);
    }

    if (isFileOutput) {
      // Plugin hook (e.g. the video plugin reads output/manifest.json onto the task).
      if (workloadRuntime.afterRun) {
        try {
          await workloadRuntime.afterRun(workloadRunCtx);
        } catch (err: unknown) {
          await log(taskId, `Workload afterRun hook failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
      // Remote destination first: an upload that doesn't land (verified per object, like
      // verifyBranchPushed()) fails the task rather than letting it pass as completed. Then the
      // local Files section: everything for "local"/"both"; for remote-only outputs just the
      // small sidecars (transcripts, XML, thumbnails) — big media stays in the bucket and is
      // served through presigned URLs. Replaces a partial copy an earlier unfinished run left.
      pendingOutputPublish.delete(taskId);
      const published = await publishOutputs(false);
      if (!published.ok) hasErrors = true;
    } else if (!isReadOnly && task.repos.length > 0) {
      const gitCreds = await loadGitCredentials({ taskId });
      const commitShaMap: Record<string, string> = {};
      // Repo alias -> PR info, for every PR created below. A multi-repo task creates one
      // PR per repo, so this map (persisted to task.prUrls) is what PR-merge sync must
      // check in full — task.prUrl/prNumber below only ever mirror the *first* PR created,
      // kept for backward compatibility with the single-PR UI affordances.
      const prUrlsMap: Record<string, { url: string; number: number }> = {};
      // Tracks whether *any* repo had actual changes to commit. If every repo the
      // agent touched came back clean, there's nothing to review/merge — the task
      // is reported as "no_changes" instead of "completed" (see status update below)
      // so it isn't confused with a PR-creation failure.
      let anyRepoHadChanges = false;

      // Extract the test plan now (Claude has finished running) so we can include it in the PR body
      const infoLogsForPR = await prisma.taskLog.findMany({
        where: { taskId, level: "info", createdAt: { gte: runStartedAt } },
        orderBy: { createdAt: "asc" },
        select: { content: true },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const prTestPlan = extractTestPlan(infoLogsForPR.map((l: any) => l.content).join("\n"));
      let pushApproved = false;
      // Repos whose new agent branch had nothing on it and so was never pushed.
      let pushSkippedCount = 0;
      for (const repo of task.repos) {
        try {
          const { simpleGit } = await import("simple-git");
          const repoDest = getRepoDest(taskId, repo.alias);
          const git = simpleGit(repoDest, gitOptions()).env(safeEnv());
          // If the task was configured to start from a specific source branch, PRs should
          // target that branch instead of the global default — otherwise fall back to it.
          const repoBranch = (repo as { branch?: string | null }).branch || undefined;

          // Verify Claude left the repo on the expected branch. Claude has full git
          // access during execution and may have switched branches. Correct before commit.
          const branchStatus = await git.branch();
          const currentBranch = branchStatus.current;
          if (currentBranch !== branch) {
            await log(taskId, `Branch mismatch: agent worked on '${currentBranch}', expected '${branch}'. Correcting...`, "system");
            if (!workOnExistingBranch) {
              // Agent branch: force-create/reset the expected branch at current HEAD and switch
              // to it. Plain `git branch` fails if the branch already exists locally, which
              // happens whenever the agent branch was created during workspace setup and Claude
              // then checked out a different branch name of its own choosing.
              await git.checkout(["-B", branch]);
            } else {
              // Target branch: merge current branch's commits into the target before pushing.
              // pushBranch() then puts them on top of whatever origin has by now.
              const mergeSource = currentBranch;
              await git.checkout(branch);
              try {
                await git.merge([mergeSource]);
              } catch (mergeErr) {
                await git.raw(["merge", "--abort"]).catch(() => {});
                await git.checkout(mergeSource).catch(() => {});
                throw mergeErr;
              }
            }
          }

          const commitMsg = result.budgetExceeded
            ? `agent: partial task "${task.title}" (token budget reached)`
            : `agent: complete task "${task.title}"`;
          const { sha: commitSha, hadChanges: dirtyTreeHadChanges } = await commitAll(git, commitMsg, gitCreds);
          // commitAll only catches changes still sitting uncommitted in the working tree at
          // this point. If the agent already committed its own work mid-run (the normal case —
          // see the baseline snapshot above), the tree is clean here and commitAll reports
          // false even though the branch has moved. Compare the resulting HEAD against the
          // pre-run baseline to catch that case too; either signal being true means this repo
          // has real commits to push/PR.
          const headAfterCommit = (commitSha || (await git.revparse(["HEAD"]).catch(() => "")).trim() || undefined);
          const baseSha = baseHeadShaMap[repo.alias];
          const hadChanges = resolveRepoHadChanges(dirtyTreeHadChanges, baseSha, headAfterCommit);
          // Only record the sha when something was actually committed this run (either just
          // now, or earlier by the agent) — falling back to a pre-existing HEAD sha here would
          // point at unrelated prior history and mask the fact that this run made no changes.
          if (headAfterCommit && hadChanges) {
            commitShaMap[repo.alias] = headAfterCommit;
          }
          if (hadChanges) anyRepoHadChanges = true;
          // Approval rules: pushing straight to a protected branch waits for the user. The work
          // stays committed in the workspace; an approval makes the next run push-only. Asked
          // once per run (every repo pushes to the same branch).
          if (workOnExistingBranch && hadChanges && !pushApproved) {
            const details = await describePendingPush(git, repo.alias, branch, baseSha);
            const gate = await pushApprovalGate(prisma, gateTask, { branch, details, log: (m, level) => log(taskId, m, level ?? "system") });
            if (gate === "parked") return;
            pushApproved = true;
          }
          const pushTarget = branch; // already resolved above (targetBranch / main / agent branch)
          const providerSettings = await loadGitProviderSettings();
          const configuredBase = repoBranch || providerSettings.defaultBaseBranch;
          // A base branch from an agent's settings is never swapped for the default one: if it was
          // deleted during the run, the work is still pushed and opening the PR fails naming it.
          const prBaseBranch = repo.branchAgent ? configuredBase : await resolveBaseBranch(git, configuredBase);
          if (prBaseBranch !== configuredBase) {
            await log(taskId, `Base branch '${configuredBase}' doesn't exist on ${repo.alias}'s origin, using its default branch '${prBaseBranch}' instead.`, "system");
          }
          // Compare against the base too, not just this run's baseline: a retry of a task whose
          // earlier run committed (and maybe pushed) but never opened its PR has no *new*
          // commits, yet still needs pushing and its PR. Needed for the PR decision, and for
          // the push decision whenever this run itself changed nothing.
          const commitsAheadOfBase = !workOnExistingBranch && (task.createPR || !hadChanges)
            ? await countCommitsAheadOfBase(git, prBaseBranch)
            : null;
          // A brand-new agent branch identical to its base is not pushed: it would only leave
          // an empty branch on origin (daily health checks, untouched repos of a multi-repo
          // task). Any doubt pushes — see decidePushAction().
          const pushDecision = decidePushAction({
            workOnExistingBranch: !!workOnExistingBranch,
            hadChanges,
            baselineCaptured: baseSha !== undefined,
            commitsAheadOfBase,
            branchOnRemote: !workOnExistingBranch && !hadChanges && commitsAheadOfBase === 0
              ? await remoteBranchExists(git, branch)
              : null,
          });
          if (pushDecision.action === "skip") {
            pushSkippedCount++;
            await log(taskId, `No changes in ${repo.alias}, nothing was pushed.`, "system");
            continue;
          }
          // Another task may have pushed to this branch while the agent worked: its commits are
          // kept, ours go on top. A conflict fails the push, and the retry has the agent resolve it.
          // The sha this task recorded last time tells its own earlier push from someone else's.
          const { rebasedOnto } = await pushBranch(repoDest, pushTarget, gitCreds, !!workOnExistingBranch, parseCommitShas(task.commitSha)[repo.alias]);
          if (rebasedOnto) {
            await log(taskId, `origin/${pushTarget} got new commits during the run, so this task's commits were put on top of them (${rebasedOnto.slice(0, 7)}).`, "system");
          }
          // Don't take the push's word for it — confirm origin actually has this HEAD.
          // Throws into the catch below (hasErrors) so a task whose work never reached
          // the remote can't be reported as completed.
          const pushedSha = await verifyBranchPushed(repoDest, pushTarget, gitCreds);
          if (rebasedOnto && commitShaMap[repo.alias]) commitShaMap[repo.alias] = pushedSha;
          await log(taskId, `Pushed ${repo.alias} to ${pushTarget} (${pushedSha.slice(0, 7)})`, "system");
          const prSummary = await generatePRSummary(task.title, pushTarget, !!task.createPR && !workOnExistingBranch);
          await prisma.task.update({ where: { id: taskId }, data: { prSummary } });

          const prDecision = decidePrAction({
            createPR: !!task.createPR,
            workOnExistingBranch: !!workOnExistingBranch,
            hasToken: !!gitCreds.token,
            hadChanges,
            commitsAheadOfBase,
          });

          if (prDecision.action === "no_changes" || (!hadChanges && prDecision.action === "skip")) {
            // GitHub/GitLab reject PR/MR creation with a "no commits between branches"
            // error when the branch is identical to base — trying anyway just produces
            // a confusing "PR creation failed" state for a run that didn't actually fail.
            await log(taskId, `No changes to commit for ${repo.alias}, skipping PR creation.`, "system");
          } else if (prDecision.action === "error") {
            await log(taskId, `PR required for ${repo.alias} but not created: ${prDecision.reason}`, "error");
            await prisma.task.update({ where: { id: taskId }, data: { prError: prDecision.reason } });
            hasErrors = true;
          } else if (prDecision.action === "create") {
            // The branch carries work for review even if this particular run added no
            // new commits (see commitsAheadOfBase above) — it must not end as no_changes.
            anyRepoHadChanges = true;
            const prHost = resolvePrHost(repo.url, providerSettings);
            const token = gitCreds.token as string;
            const findExisting = () => findOpenPullRequest(prHost, { repoUrl: repo.url, branch, token });
            try {
              // A task the GitHub integration created from an issue closes it when merged.
              const issue = await issueForTask(taskId).catch(() => null);
              const prBody = [
                `This PR was created automatically by AI Task Manager.\n\nTask: ${task.title}\n\n${task.description}`,
                resultForPR ? `## Result\n\n${resultForPR}` : "",
                prTestPlan ? `## Test Plan\n\n${prTestPlan}` : "",
                issue && issue.repoUrl === repo.url ? closingLine(issue.issueNumber) : "",
              ].filter(Boolean).join("\n\n");

              // Adopt an already-open PR for this branch (a retry, or the agent opened
              // one itself) — creating another would fail with "already exists".
              let pr = await findExisting().catch(() => null);
              let adopted = !!pr;
              if (!pr) {
                try {
                  pr = await createPullRequest(prHost, { repoUrl: repo.url, branch, title: prTitle, body: prBody, token, base: prBaseBranch });
                } catch (createErr) {
                  // Lost a race with another creator — fall back to whatever is open now.
                  pr = await findExisting().catch(() => null);
                  if (!pr) throw createErr;
                  adopted = true;
                }
              }
              prUrlsMap[repo.alias] = { url: pr.url, number: pr.number };
              await prisma.task.update({
                where: { id: taskId },
                data: {
                  prUrls: JSON.stringify(prUrlsMap),
                  prError: null,
                  // What we wrote, so a later edit by the user is noticed once as a style
                  // signal (pr-sync.ts → user preferences). Only for a PR we opened ourselves.
                  ...(!adopted && Object.keys(prUrlsMap).length === 1 ? { prSnapshot: JSON.stringify({ title: prTitle, bodyHash: bodyHash(prBody.replace(/\r\n/g, "\n").trim()) }) } : {}),
                  // Only mirror into the legacy single-PR fields the first time — later
                  // repos in this loop must not clobber the first PR's url/number.
                  ...(Object.keys(prUrlsMap).length === 1 ? { prUrl: pr.url, prNumber: pr.number } : {}),
                },
              });
              await log(taskId, adopted ? `Using existing PR: ${pr.url}` : `PR created: ${pr.url}`, "system");
            } catch (prErr: unknown) {
              const msg = prErr instanceof Error ? prErr.message : String(prErr);
              // A PR was explicitly requested and the branch has work — failing to open
              // it is a task failure, not a footnote on a "completed" task. The retry
              // picks the pushed branch back up and opens the PR then.
              await log(taskId, `PR creation failed for ${repo.alias}: ${msg}`, "error");
              await prisma.task.update({ where: { id: taskId }, data: { prError: msg } });
              hasErrors = true;
            }
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          await log(taskId, `Git push error for ${repo.alias}: ${msg}`, "error");
          if (err instanceof RemoteBranchConflictError) {
            await prisma.task.update({ where: { id: taskId }, data: { hasConflict: true, conflictMessage: `${repo.alias}: ${msg}` } });
          }
          hasErrors = true;
        }
      }
      // Persist commit SHAs so the UI can link to them
      if (Object.keys(commitShaMap).length > 0) {
        await prisma.task.update({
          where: { id: taskId },
          data: { commitSha: JSON.stringify(commitShaMap) },
        });
      }
      // No repo pushed the agent branch: it exists only in the workspace, so don't show its
      // name (checkout/rebase actions, API) as if it were on origin.
      if (!workOnExistingBranch && pushSkippedCount === task.repos.length) {
        await prisma.task.update({ where: { id: taskId }, data: { branchName: null } });
      }
      noChangesOnly = !hasErrors && !anyRepoHadChanges;
    }
    // "Review PR" follow-up: the task was re-run on its existing branch specifically to
    // review its own PR (see src/app/api/tasks/[id]/review-pr/route.ts), and the prompt
    // asked the agent to end with a message written as a standalone review comment. Post
    // that final message to every PR this task is attached to so the round-trip lands
    // back in GitHub/GitLab/Bitbucket without the user copying anything manually.
    // Read-only review tasks (queued by a "Pull request review" webhook for someone else's
    // PR) post the same way; once posted there's nothing left to review here, so they go
    // straight to Done (which also keeps PR sync from tracking a PR that isn't ours).
    // A review queued by a Git host integration's scheduled poll (Settings → Integrations):
    // post the agent's .pr-review.json as inline comments plus a summary comment, and record
    // the commit as reviewed (src/lib/pr-review-runtime.ts). Other review tasks fall through.
    let polledReviewHandled = false;
    if (!hasErrors && isReviewPr && isReadOnly) {
      const polled = await postPolledReview({ taskId, lastAIMessage });
      if (polled.kind === "posted") {
        polledReviewHandled = true;
        reviewPostedReadOnly = true;
        await log(
          taskId,
          `Posted review on PR: ${polled.url}${polled.inline ? ` (${polled.inline} inline comment${polled.inline === 1 ? "" : "s"})` : ""}${polled.folded ? `, ${polled.folded} line comment${polled.folded === 1 ? "" : "s"} outside the diff added to the summary` : ""}`,
          "system",
        );
      } else if (polled.kind === "failed") {
        polledReviewHandled = true;
        await log(taskId, `Failed to post the review on the pull request: ${polled.error}`, "error");
      }
    }
    if (!polledReviewHandled && !hasErrors && task.repos.length > 0 && isReviewPr && lastAIMessage) {
      try {
        const gitCreds = await loadGitCredentials({ taskId });
        if (gitCreds.token) {
          const providerSettings = await loadGitProviderSettings();
          const prMap = parsePRUrls(task.prUrls);
          if (Object.keys(prMap).length === 0 && task.prUrl && task.prNumber) {
            const alias = task.repos[0]?.alias;
            if (alias) prMap[alias] = { url: task.prUrl, number: task.prNumber };
          }
          for (const [alias, info] of Object.entries(prMap)) {
            const repo = task.repos.find((r: { alias: string; url: string }) => r.alias === alias);
            if (!repo) continue;
            try {
              await commentOnPullRequest(resolvePrHost(repo.url, providerSettings), { repoUrl: repo.url, number: info.number, body: lastAIMessage, token: gitCreds.token });
              await log(taskId, `Posted review comment on PR: ${info.url}`, "system");
              if (isReadOnly) reviewPostedReadOnly = true;
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              await log(taskId, `Failed to post review comment for ${alias}: ${msg}`, "error");
            }
          }
        } else {
          await log(taskId, "Skipped posting review comment, no git access token configured (Settings → Git).", isReadOnly ? "error" : "system");
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        await log(taskId, `Review comment step failed: ${msg}`, "error");
      }
    }

    // Neutralize the review-request section in the persisted context once this review
    // run has finished (successfully or not) so a later, unrelated retry doesn't silently
    // re-enter "review PR" mode (overridden description + auto-posting another comment).
    // Clicking "Review PR" again builds a fresh section from scratch, so this is safe.
    if (isReviewPr && task.context) {
      const sectionRegex = new RegExp(`${REVIEW_PR_MARKER}[\\s\\S]*?(?=\\n##\\s|$)`);
      const neutralized = task.context.replace(sectionRegex, `${REVIEW_PR_MARKER}\n_(Reviewed: see PR comment for this task's review notes.)_`);
      if (neutralized !== task.context) {
        await prisma.task.update({ where: { id: taskId }, data: { context: neutralized } });
      }
    }

    // A "fix merge conflict" run just finished (successfully or not) — re-check this
    // task's PR mergeability/CI status right away instead of leaving the card showing
    // the stale "conflicting" chip until the next periodic poll or a manual Refresh
    // click. Non-fatal: if the check fails, the existing periodic sync / manual
    // Refresh still catches it eventually.
    //
    // This must happen BEFORE the task's status is flipped to a terminal value below.
    // The kanban board only polls /api/tasks on an interval while at least one task is
    // in an active status (pending/running/paused/throttled) — the instant this task's
    // status lands as "completed"/"failed", the frontend's poll loop stops. If the
    // mergeableState refresh happened after that status write (as it used to), the
    // board would have already stopped polling by the time the fresh mergeableState
    // landed, so the conflict badge would stay stuck showing "conflicting" until a
    // manual refresh or page reload. Doing it first means the status flip the frontend
    // observes always carries the up-to-date mergeableState alongside it.
    if (isRebaseOnly) {
      try {
        await syncTaskPRStatuses(prisma, { taskId });
      } catch (err) {
        console.error("Post-rebase PR status sync error (non-fatal):", err);
      }
    }

    if (!hasErrors) {
      const infoLogs = await prisma.taskLog.findMany({
        where: { taskId, level: "info", createdAt: { gte: runStartedAt } },
        orderBy: { createdAt: "asc" },
        select: { content: true },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const testPlan = extractTestPlan(infoLogs.map((l: any) => l.content).join("\n"));
      await prisma.task.update({
        where: { id: taskId },
        data: {
          ...(testPlan ? { testPlan } : {}),
          // No point putting a no-op run "in review" — there's no diff/PR to review.
          ...(!isReadOnly && task.repos.length > 0 && !noChangesOnly ? { reviewStatus: "in_review" } : {}),
          // A retried task keeps the reviewStatus its earlier run left behind. If this
          // run made no changes and there's no PR open, clear a stale "in_review" so the
          // card doesn't sit in In Review with nothing to look at (see columnFor()).
          ...(noChangesOnly && task.reviewStatus === "in_review" && !task.prUrl && Object.keys(parsePRUrls(task.prUrls)).length === 0
            ? { reviewStatus: null }
            : {}),
        },
      });
    }

    if (hasErrors) {
      await prisma.task.update({ where: { id: taskId }, data: { status: "failed" } });
      await log(taskId, "Task failed due to errors.", "error");
      try {
        const notif = await getNotificationSettings(prisma);
        const appHost = await getAppHost(prisma);
        const freshTask = await prisma.task.findUnique({ where: { id: taskId } });
        const notifResult = await sendTaskNotification(notif, "failed", { ...(freshTask ?? task), provider: providerName }, lastAIMessage, appHost);
        if (notifResult.sent) {
          await log(taskId, `Notification sent to ${notif.emailAddress}`, "system");
        } else {
          await log(taskId, `Notification skipped: ${notifResult.reason}`, "system");
        }
        await notifyEmailSourceIfPresent(taskId, freshTask?.sourceEmail, "failed", { ...(freshTask ?? task) }, providerName, lastAIMessage, appHost);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await log(taskId, `Notification error: ${msg}`, "system");
        console.error("Notification error (non-fatal):", err);
      }
    } else {
      const finalStatus = noChangesOnly ? "no_changes" : "completed";
      // The run flagged its result for the user (.needs-attention.json): recorded before the
      // status flips, so the board, the Inbox and the Slack poller see it together. A flagged run
      // stays in In Review until the flag is dealt with. Never fails the run.
      let runFlag: CollectedRunFlag | null = null;
      if (!isRebaseOnly && !isReviewPr && !isInternalPlanningRun(task.labels)) {
        try {
          runFlag = await collectRunFlag(prisma, task, getWorkspacePath(taskId), (m, level) => log(taskId, m, level ?? "system"));
        } catch (err) {
          await log(taskId, `Couldn't record the run's flag: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
      await prisma.task.update({ where: { id: taskId }, data: { status: finalStatus, failedAttempts: 0 } });
      // Repo memory: a run that succeeded after failing is a learning moment (background).
      if (!noChangesOnly && task.failedAttempts > 0) {
        triggerMemoryExtraction(taskId, { kind: "completed" }, { failedAttempts: task.failedAttempts });
      }
      if (noChangesOnly) {
        await log(
          taskId,
          isReviewPr
            ? "No changes requested. Review found nothing to fix. The pull request is still open."
            : "Task finished with no code changes, nothing to commit or open a PR for.",
          "system",
        );
      } else if (isReviewPr && isReadOnly) {
        if (reviewPostedReadOnly) {
          await prisma.task.update({ where: { id: taskId }, data: { reviewStatus: "done" } });
          // Done without the user looking at it: an agent sees it as "marked done automatically".
          void recordAgentFeedback(taskId, "approved", "auto");
          await log(taskId, "Pull request review finished and posted, moved to Done.", "system");
        } else {
          await log(taskId, "Pull request review finished, but it couldn't be posted on the pull request. The review is in this task's result.", "system");
        }
      } else if (isReviewPr) {
        await log(taskId, "Changes requested: review made revisions and pushed them to the pull request.", "system");
      } else {
        await log(taskId, "Task completed successfully.", "system");
      }

      // Turn any subtasks the agent asked for into real tasks.
      if (task.allowSubtasks && !isRebaseOnly && !isReviewPr) {
        await createRequestedSubtasks(task);
      }

      // Keep any files the agent asked to save for later tasks, and its Skills Library changes.
      if (!isRebaseOnly && !isReviewPr) {
        await saveRequestedLibraryFiles(taskId);
        await applyRequestedSkillUpdates(getWorkspacePath(taskId), (m) => log(taskId, m, "system"));
      }

      // Spawn a follow-up validation task if requested
      if (task.createValidationTask) {
        try {
          const maxPos2 = await prisma.task.aggregate({ _max: { position: true } });
          const validationContext = [
            `You are a validation agent. Your job is to verify that the following task was completed correctly.`,
            ``,
            `## Original Task`,
            `**Title:** ${task.title}`,
            `**Description:** ${task.description}`,
            task.context ? `**Additional Instructions:** ${task.context}` : null,
            ``,
            `## Your Validation Steps`,
            `1. Review the work done by the previous agent (check the repository, files changed, output produced).`,
            `2. Verify it matches the original task description and expected outcome.`,
            `3. Identify any issues, missing steps, or errors.`,
            `4. If validation passes, print a clear success summary.`,
            `5. If validation fails, describe exactly what is wrong and what changes are needed to fix it. Output the marker \`---TASK_COMPLETE---\` at the end only when you have finished your validation report.`,
          ].filter((l) => l !== null).join("\n");

          const validationTask = await prisma.task.create({
            data: {
              title: `Validate: ${task.title}`,
              description: `Validate that the task "${task.title}" was completed successfully and meets the requirements.`,
              context: validationContext,
              provider: task.provider,
              model: task.model,
              pushToMain: false,
              targetBranch: null,
              createPR: false,
              position: (maxPos2._max.position ?? -1) + 1,
              priority: task.priority,
              effort: task.effort,
              toolAccess: task.toolAccess ?? null,
              aiProviderId: task.aiProviderId || null,
              useSmartProvider: Boolean(task.useSmartProvider),
              dependsOnTaskId: taskId,
              repos: {
                create: task.repos.map((r: Parameters<typeof copyTaskRepo>[0]) => copyTaskRepo(r, { target: false })),
              },
            },
          });
          await log(taskId, `Validation task created: ${validationTask.id} ("${validationTask.title}")`, "system");
        } catch (validationErr) {
          const msg = validationErr instanceof Error ? validationErr.message : String(validationErr);
          await log(taskId, `Warning: failed to create validation task: ${msg}`, "system");
          console.error("Validation task creation error (non-fatal):", validationErr);
        }
      }

      try {
        const notif = await getNotificationSettings(prisma);
        const appHost = await getAppHost(prisma);
        const freshTask = await prisma.task.findUnique({ where: { id: taskId } });
        const notifResult = await sendTaskNotification(notif, "completed", { ...(freshTask ?? task), provider: providerName }, lastAIMessage, appHost, runFlag);
        if (notifResult.sent) {
          await log(taskId, `Notification sent to ${notif.emailAddress}`, "system");
        } else {
          await log(taskId, `Notification skipped: ${notifResult.reason}`, "system");
        }
        await notifyEmailSourceIfPresent(taskId, freshTask?.sourceEmail, "completed", { ...(freshTask ?? task) }, providerName, lastAIMessage, appHost);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await log(taskId, `Notification error: ${msg}`, "system");
        console.error("Notification error (non-fatal):", err);
      }
    }
  } else if (result.shouldRetry) {
    const throttledUntil = result.retryAfter ?? new Date(Date.now() + 3600000);

    // Record when this provider's limit resets
    await prisma.aIProvider.update({
      where: { id: resolvedAIProvider.id },
      data: { throttledUntil },
    });

    if (autoSwitch) {
      // Smart mode: the picker chooses the next provider (the throttle was just recorded above,
      // so it skips this one); otherwise any usable connection.
      const altProvider = await findHandOffProvider(resolvedAIProvider.id, { smartPickableOnly: smartMode });

      if (altProvider) {
        await log(taskId, `Provider "${providerName}" is throttled (resets ${throttledUntil.toISOString()}). Auto-switching to "${altProvider.name}".`, "system");
        await writeTaskStateFile(taskId, task.title, task.repos, `Rate limited — switching to ${altProvider.name}`);
        await prisma.task.update({
          where: { id: taskId },
          data: {
            ...assignProvider(altProvider.id),
            status: "pending",
            retryCount: { increment: 1 },
            nextRetryAt: null,
          },
        });
        return;
      }

      // All providers are throttled — schedule with whichever resets soonest
      const soonestProvider = await findSoonestThrottledProvider(undefined, undefined, { smartPickableOnly: smartMode });

      if (soonestProvider?.throttledUntil) {
        await log(taskId, `All providers are throttled. Scheduling to use "${soonestProvider.name}" at ${soonestProvider.throttledUntil.toISOString()}.`, "system");
        await writeTaskStateFile(taskId, task.title, task.repos, "All providers throttled");
        await prisma.task.update({
          where: { id: taskId },
          data: {
            ...assignProvider(soonestProvider.id),
            status: "throttled",
            retryCount: { increment: 1 },
            nextRetryAt: soonestProvider.throttledUntil,
          },
        });
        await log(taskId, `Task paused. Will retry at ${soonestProvider.throttledUntil.toISOString()} with "${soonestProvider.name}".`, "system");
        return;
      }
    }

    // Auto-switch disabled, provider pinned, or no alternate found — retry with same provider
    if (providerPinned) await log(taskId, `Provider "${providerName}" is out of capacity (resets ${throttledUntil.toISOString()}). ${noSwitchReason} Waiting for it to reset.`, "system");
    await writeTaskStateFile(taskId, task.title, task.repos, "Rate limited / throttled by API");
    await prisma.task.update({
      where: { id: taskId },
      data: {
        status: "throttled",
        retryCount: { increment: 1 },
        nextRetryAt: throttledUntil,
      },
    });
    await log(taskId, `Task paused. Will retry at ${throttledUntil.toISOString()}`, "system");
  } else if (result.authFailed && await handOffAfterAuthFailure()) {
    return;
  } else {
    authFailedProvidersByTask.delete(taskId);
    const timedOut = result.error === "Task timed out";
    const stopReason = timedOut ? "Task timed out" : `Task failed: ${result.error ?? "unknown error"}`;
    await writeTaskStateFile(taskId, task.title, task.repos, stopReason);

    // Check if auto-retry on failure is enabled and we haven't exceeded the limit
    // Note: task.retryCount tracks all retries (including rate-limit ones). We use a
    // separate counter stored in the task state so auto-failure-retries don't stack
    // on top of rate-limit retries. For simplicity we use retryCount here — the setting
    // is a cap on total attempts, which is the most user-expected behaviour.
    const autoRetrySetting = await prisma.setting.findUnique({ where: { key: "max_auto_retries" } });
    const maxAutoRetries = autoRetrySetting?.value ? parseInt(autoRetrySetting.value, 10) : 0;
    const autoRetryEnabled = !isNaN(maxAutoRetries) && maxAutoRetries > 0 && !timedOut;
    const autoRetryExhausted = task.retryCount >= maxAutoRetries;

    if (autoRetryEnabled && !autoRetryExhausted) {
      await log(taskId, `Task failed (attempt ${task.retryCount + 1}/${maxAutoRetries + 1}): ${result.error ?? "unknown error"}. Auto-retrying…`, "system");
      await prisma.task.update({
        where: { id: taskId },
        data: {
          status: "pending",
          retryCount: { increment: 1 },
          failedAttempts: { increment: 1 },
        },
      });
      return;
    }

    await prisma.task.update({
      where: { id: taskId },
      data: { status: timedOut ? "timedout" : "failed", failedAttempts: { increment: 1 } },
    });
    if (!timedOut) {
      await log(taskId, `Task failed: ${result.error ?? "unknown error"}`, "error");
      try {
        const lastAILog2 = await prisma.taskLog.findFirst({
          where: { taskId, level: "info", createdAt: { gte: runStartedAt } },
          orderBy: { createdAt: "desc" },
        });
        const notif = await getNotificationSettings(prisma);
        const appHost = await getAppHost(prisma);
        const freshTask = await prisma.task.findUnique({ where: { id: taskId } });
        const notifResult = await sendTaskNotification(notif, "failed", { ...(freshTask ?? task), provider: providerName }, lastAILog2?.content?.trim() || undefined, appHost);
        if (notifResult.sent) {
          await log(taskId, `Notification sent to ${notif.emailAddress}`, "system");
        } else {
          await log(taskId, `Notification skipped: ${notifResult.reason}`, "system");
        }
        await notifyEmailSourceIfPresent(taskId, freshTask?.sourceEmail, "failed", { ...(freshTask ?? task) }, providerName, lastAILog2?.content?.trim() || undefined, appHost);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await log(taskId, `Notification error: ${msg}`, "system");
        console.error("Notification error (non-fatal):", err);
      }
    }
  }
}

const AUTH_FAILURE_NOTIFY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Providers each task has already failed to authenticate with during this worker's lifetime,
// so a hand-off after a dead login never bounces back to a connection that just failed.
const authFailedProvidersByTask = new Map<string, Set<string>>();

// Tell the user a connection's login is dead — at most once per cooldown, like the periodic
// credential check does, so a burst of tasks hitting the same provider sends one email.
async function notifyProviderAuthFailure(
  provider: { id: string; name: string; authFailureNotifiedAt?: Date | null },
  detail: string,
): Promise<void> {
  const fresh = await prisma.aIProvider.findUnique({ where: { id: provider.id }, select: { authFailureNotifiedAt: true } }).catch(() => null);
  const lastNotified = (fresh?.authFailureNotifiedAt ?? provider.authFailureNotifiedAt)?.getTime() ?? 0;
  if (Date.now() - lastNotified < AUTH_FAILURE_NOTIFY_COOLDOWN_MS) return;
  try {
    const notif = await getNotificationSettings(prisma);
    const appHost = await getAppHost(prisma);
    await sendProviderAuthFailureNotification(notif, provider.name, detail, appHost);
    await prisma.aIProvider.update({ where: { id: provider.id }, data: { authFailureNotifiedAt: new Date() } });
  } catch (err) {
    console.error(`Failed to send auth failure notification for ${provider.name}:`, err);
  }
}

// Proactively record that a provider is out of tokens, using the OAuth usage API's own
// reset time when we have it (falls back to a conservative default otherwise). This is what
// the pre-flight check in runTask() consults before ever cloning a repo or spawning the CLI
// for a task, so a spent subscription throttles new tasks immediately instead of each one
// discovering the outage independently by failing.
async function setProviderThrottledFromUsage(
  providerId: string,
  metrics: ProviderHealthStatus["usageMetrics"],
  fallback?: Date,
  maxUsagePercent: number = 100,
): Promise<void> {
  const throttledUntil = usageResetTime(metrics, maxUsagePercent) ?? fallback ?? new Date(Date.now() + 3600000);
  try {
    await prisma.aIProvider.update({ where: { id: providerId }, data: { throttledUntil } });
  } catch (err) {
    console.error(`Failed to record proactive throttle for provider ${providerId}:`, err);
  }
}

async function refreshCliCredentials(): Promise<void> {
  const { homedir } = await import("os");
  const providers = await prisma.aIProvider.findMany({
    where: { type: "cli", isEnabled: true },
  });

  // A provider currently powering a running task shares its on-disk credentials file with
  // the liveness probe spawned below. Racing an OAuth refresh against the task's own
  // in-flight refresh can burn the rotated refresh token, producing a real-but-misleading
  // "credentials expired" result (and a false auth-failure notification). Skip the probe
  // for those providers — the running task is itself live proof the credentials work.
  const busyProviderIds = new Set(
    (
      await prisma.task.findMany({
        where: { status: "running", aiProviderId: { not: null } },
        select: { aiProviderId: true },
      })
    ).map((t: { aiProviderId: string | null }) => t.aiProviderId!),
  );

  const healthResults: ProviderHealthStatus[] = [];
  const checkedAt = new Date().toISOString();

  // Load existing cache so we can fall back to last-known usage metrics on rate-limit
  const CACHE_KEY = "health_check_results";
  let existingCache: HealthCheckCache = { results: [], checkedAt };
  try {
    const cacheRow = await prisma.setting.findUnique({ where: { key: CACHE_KEY } });
    if (cacheRow?.value) existingCache = JSON.parse(cacheRow.value);
  } catch { /* ignore */ }

  for (const provider of providers) {
    const effectiveConfigDir = provider.configDir?.trim() || path.join(homedir(), ".claude");
    const credFile = path.join(effectiveConfigDir, ".credentials.json");

    // Write DB credentials to disk before running. A concurrent task or health check may have
    // refreshed *this provider's* token, and overwriting that with the stale DB copy would burn
    // the rotated refresh token — but a config dir holding a *different* connection's login is
    // overwritten regardless, or the probe below would run (and report) against the wrong
    // account. See src/lib/providers/cli-credentials.ts.
    if (provider.credentialsJson) {
      try {
        syncCredentialsToDisk({
          providerId: provider.id,
          dir: effectiveConfigDir,
          fileName: ".credentials.json",
          credentialsJson: provider.credentialsJson,
          expiresAtOf: extractExpiresAt,
          otherProviderCredentials: await otherProviderCredentials(provider.id),
        });
      } catch (err) {
        console.error(`Credential refresh: failed to write creds for ${provider.name}:`, err);
        continue;
      }
    }

    if (!fs.existsSync(credFile)) continue;

    // Ask the OAuth usage API first — the liveness prompt below costs tokens, so if the
    // subscription is already spent there is nothing to learn from running it (it can only
    // fail). Skip it and report the usage limit instead of a bogus liveness failure.
    const existingResult = existingCache.results.find((r) => r.providerId === provider.id);
    // Read through the shared usage cache (provider-usage-cache.ts): one upstream request at
    // most per TTL, none while the usage API is backing us off.
    let preCheckMetrics: ProviderHealthStatus["usageMetrics"] = existingResult?.usageMetrics;
    let preCheckRateLimited: boolean | undefined;
    let usageMetricsAt: string | undefined = existingResult?.usageMetricsAt;
    let usageNextRefreshAt: string | undefined;
    // Figures fit to act on: recent enough, with windows that have reset since rolled to 0%.
    let decisionUsage: ProviderHealthStatus["usageMetrics"];
    try {
      const onDiskCreds = fs.readFileSync(credFile, "utf8").trim();
      const preToken = onDiskCreds ? extractOAuthAccessToken(onDiskCreds) : null;
      if (preToken) {
        const snap = await getProviderUsage(provider.id, preToken);
        if (snap.metrics) {
          preCheckMetrics = snap.metrics;
          usageMetricsAt = snap.fetchedAt ?? undefined;
        }
        if (snap.rateLimited) preCheckRateLimited = true;
        usageNextRefreshAt = snap.nextRefreshAt ?? undefined;
        decisionUsage = decisionMetrics(snap) ?? undefined;
      }
    } catch { /* non-fatal — fall through to the live check */ }

    // What the CLI itself will do about usage credits — the account-level flags on the usage
    // payload aren't enough on their own. See readCliExtraUsage().
    const cliExtraUsage = readCliExtraUsage(provider.configDir);

    // Normally a spent window means the probe below can only fail, so we skip it. The exception
    // is the account-says-yes/CLI-says-no disagreement: the CLI's cached gate only refreshes on
    // a real request, so skipping the probe is what would make a stale block permanent. Run it.
    // A provider over its usage cap (`maxUsagePercent`) is held back regardless of credits —
    // the user asked us to leave the rest of the window alone, so there's nothing to probe.
    const overCap = isOverUsageCap(decisionUsage, provider.maxUsagePercent);
    if (overCap || (isUsageExhausted(decisionUsage, cliExtraUsage.state) && !creditGateMayBeStale(decisionUsage, cliExtraUsage))) {
      healthResults.push({
        providerId: provider.id,
        providerName: provider.name,
        providerType: "cli",
        authStatus: "ok",
        livenessStatus: "skipped",
        livenessSkipReason: describeUsageExhaustion(decisionUsage, cliExtraUsage, provider.maxUsagePercent),
        usageExhausted: true,
        healthy: false,
        checkedAt,
        usageMetrics: preCheckMetrics,
        usageRateLimited: preCheckRateLimited,
        usageMetricsAt,
        usageNextRefreshAt,
      });
      // Record the provider as throttled *before* any task tries to use it, using the usage
      // API's own reset time. This is what lets the task picker skip/reschedule work up front
      // instead of every pending task discovering the outage independently by failing.
      await setProviderThrottledFromUsage(provider.id, decisionUsage, undefined, provider.maxUsagePercent);
      continue;
    }

    if (busyProviderIds.has(provider.id)) {
      healthResults.push({
        providerId: provider.id,
        providerName: provider.name,
        providerType: "cli",
        authStatus: "ok",
        livenessStatus: "skipped",
        livenessSkipReason: "Liveness check skipped: a task is currently running on this provider.",
        healthy: true,
        checkedAt,
        usageMetrics: preCheckMetrics,
        usageRateLimited: preCheckRateLimited,
        usageMetricsAt,
        usageNextRefreshAt,
      });
      continue;
    }

    // Run a minimal claude command to trigger OAuth token refresh + liveness check
    const { exitCode: credCheckCode, output: credCheckOutput } = await new Promise<{ exitCode: number | null; output: string }>((resolve) => {
      const child = spawnAgent(
        "claude",
        ["-p", "OK", "--output-format", "text", "--dangerously-skip-permissions", "--max-turns", "1"],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...agentBaseEnv(),
            ...claudeEntrypointEnv(),
            CLAUDE_CONFIG_DIR: effectiveConfigDir,
            PATH: [process.env.PATH ?? "", process.env.CLAUDE_PATH].filter(Boolean).join(":"),
          },
        },
      );
      let output = "";
      child.stdout.on("data", (d: Buffer) => { output += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { output += d.toString(); });
      const timer = setTimeout(() => { child.kill("SIGTERM"); resolve({ exitCode: null, output }); }, 30000);
      child.on("close", (code: number | null) => { clearTimeout(timer); resolve({ exitCode: code, output }); });
      child.on("error", () => { clearTimeout(timer); resolve({ exitCode: 1, output }); });
    });

    // "Reached max turns (1)" means Claude ran and responded — it's alive.
    // Some CLI versions exit non-zero on max-turns; treat that as a successful liveness check.
    const reachedMaxTurns = /reached max turns/i.test(credCheckOutput);
    const livenessOk = credCheckCode === 0 || reachedMaxTurns;

    // A usage/rate limit in the CLI output isn't a liveness failure — the account simply
    // has no tokens left to answer with. Report it as such instead of "Liveness failed".
    const usageLimitMessage = livenessOk ? null : detectUsageLimit(credCheckOutput);

    if (!livenessOk) {
      const isAuthError = !usageLimitMessage
        && /failed to authenticate|invalid.*credential|401|unauthorized|please log in|authentication failed/i.test(credCheckOutput);
      const msg = usageLimitMessage
        ? `Credential refresh: "${provider.name}" is out of tokens: ${usageLimitMessage}`
        : `Credential refresh: CLI exited with code ${credCheckCode ?? "null"} for "${provider.name}"${isAuthError ? " (credentials have expired and need to be re-entered)" : ""}`;
      console.warn(msg);
      if (isAuthError) {
        recordProviderAuthFailure({
          provider: { id: provider.id, name: provider.name, type: "cli" },
          source: "credential_check",
          reason: credCheckOutput.trim().split("\n").slice(0, 3).join("\n") || msg,
        });
        await markProviderAuthFailed(provider.id);
        const lastNotified = provider.authFailureNotifiedAt?.getTime() ?? 0;
        if (Date.now() - lastNotified >= AUTH_FAILURE_NOTIFY_COOLDOWN_MS) {
          try {
            const notif = await getNotificationSettings(prisma);
            const appHost = await getAppHost(prisma);
            const errorSnippet = credCheckOutput.trim().split("\n").slice(0, 3).join("\n");
            await sendProviderAuthFailureNotification(notif, provider.name, errorSnippet || msg, appHost);
            await prisma.aIProvider.update({ where: { id: provider.id }, data: { authFailureNotifiedAt: new Date() } });
          } catch (notifErr) {
            console.error("Credential refresh: failed to send auth failure notification:", notifErr);
          }
        }
      } else {
        // Clear the flag once healthy so a future expiry triggers a fresh notification
        if (provider.authFailureNotifiedAt) {
          await prisma.aIProvider.update({ where: { id: provider.id }, data: { authFailureNotifiedAt: null } });
        }
      }
    }

    if (livenessOk) await clearProviderAuthFailed(provider.id);

    // Sync refreshed credentials back to DB
    let currentCredsJson: string | null = provider.credentialsJson ?? null;
    try {
      // Ownership-guarded, like every other sync-back: never pull a login out of a config dir
      // that belongs to a different connection.
      if (fs.existsSync(credFile) && canAdoptDiskCredentials(effectiveConfigDir, provider.id)) {
        const freshCreds = fs.readFileSync(credFile, "utf8").trim();
        if (freshCreds && freshCreds !== (provider.credentialsJson ?? "").trim()) {
          await prisma.aIProvider.update({ where: { id: provider.id }, data: { credentialsJson: freshCreds } });
          console.log(`Credential refresh: updated credentials for ${provider.name}`);
          currentCredsJson = freshCreds;
        }
      }
    } catch (err) {
      console.error(`Credential refresh: failed to sync creds for ${provider.name}:`, err);
    }

    // Usage figures after the probe. This used to be a second upstream request per provider
    // (right after the pre-check one), a big part of why the usage API kept rate-limiting us.
    // The shared cache answers it now: a request only if the pre-check had no token to use and
    // the cache is stale; otherwise the figures we already have.
    let usageMetrics: ProviderHealthStatus["usageMetrics"] = preCheckMetrics;
    let usageRateLimited: boolean | undefined = preCheckRateLimited;
    if (currentCredsJson) {
      const token = extractOAuthAccessToken(currentCredsJson);
      if (token) {
        const snap = await getProviderUsage(provider.id, token);
        if (snap.metrics) {
          usageMetrics = snap.metrics;
          usageMetricsAt = snap.fetchedAt ?? undefined;
        }
        usageRateLimited = snap.rateLimited ? true : undefined;
        usageNextRefreshAt = snap.nextRefreshAt ?? undefined;
        decisionUsage = decisionMetrics(snap) ?? undefined;
      }
    }

    // Either the CLI told us we're rate limited, or the usage API says the window is spent.
    const overUsageCap = isOverUsageCap(decisionUsage, provider.maxUsagePercent);
    const outOfTokens = overUsageCap || (!livenessOk && (!!usageLimitMessage || isUsageExhausted(decisionUsage, cliExtraUsage.state)));

    healthResults.push({
      providerId: provider.id,
      providerName: provider.name,
      providerType: "cli",
      authStatus: "ok",
      livenessStatus: livenessOk ? "ok" : (outOfTokens ? "skipped" : "error"),
      livenessError: livenessOk || outOfTokens ? undefined : credCheckOutput.trim().slice(0, 200),
      livenessSkipReason: outOfTokens
        ? (overUsageCap ? describeUsageExhaustion(decisionUsage, cliExtraUsage, provider.maxUsagePercent) : (usageLimitMessage ?? describeUsageExhaustion(decisionUsage, cliExtraUsage)))
        : undefined,
      usageExhausted: outOfTokens ? true : undefined,
      healthy: livenessOk,
      checkedAt,
      usageMetrics,
      usageRateLimited,
      usageMetricsAt,
      usageNextRefreshAt,
    });

    if (outOfTokens) {
      // Same reasoning as the pre-check branch above: mark it throttled now, using the reset
      // time we just learned, so tasks stop trying (and failing) against this provider.
      await setProviderThrottledFromUsage(provider.id, decisionUsage, usageLimitMessage ? new Date(Date.now() + 3600000) : undefined, provider.maxUsagePercent);
    } else if (provider.throttledUntil) {
      // Usage has recovered (or we have no evidence it's still exhausted) — clear a
      // previously-recorded proactive throttle so tasks aren't held back needlessly.
      await prisma.aIProvider.update({ where: { id: provider.id }, data: { throttledUntil: null } }).catch(() => {});
    }
  }

  // Merge CLI results into health check cache, preserving non-CLI provider results
  if (healthResults.length > 0) {
    try {
      const refreshedIds = new Set(healthResults.map((r) => r.providerId));
      // A rate-limited usage fetch keeps the last known figures rather than dropping them.
      const withUsage = healthResults.map((r) =>
        withLastKnownUsage(r, existingCache.results.find((e: ProviderHealthStatus) => e.providerId === r.providerId)),
      );
      const merged: HealthCheckCache = {
        results: [...existingCache.results.filter((r: ProviderHealthStatus) => !refreshedIds.has(r.providerId)), ...withUsage],
        checkedAt,
      };
      await prisma.setting.upsert({
        where: { key: CACHE_KEY },
        create: { key: CACHE_KEY, value: JSON.stringify(merged) },
        update: { value: JSON.stringify(merged) },
      });
    } catch (err) {
      console.error("Credential refresh: failed to update health check cache:", err);
    }
  }
}

async function triggerRecurringTasks() {
  const now = new Date();
  const templates = await prisma.task.findMany({
    where: { isRecurringTemplate: true, isEnabled: true, cronExpression: { not: null } },
    include: { repos: true },
  });
  for (const t of templates) {
    try {
      // Run cap: maxRuns === null means unlimited. Once the template has spawned its
      // allotted number of instances it stays in the list (so the UI can show "5 / 5 runs")
      // but never fires again unless the user raises the cap or resets the counter.
      if (hasReachedRunLimit(t)) continue;
      // The scheduled tasks page shows this same slot as the next run: keep nextRunAt() in
      // src/lib/schedule-list.ts in step with any change here.
      const interval = CronExpressionParser.parse(t.cronExpression!, {
        currentDate: t.lastScheduledAt ?? t.createdAt,
      });
      const next = interval.next().toDate();
      if (next > now) continue;
      // Same run fields as "Run now" and start_task (createRunsFromTemplate). Only the cron
      // moves the schedule on and counts the run toward maxRuns, just below.
      await createRunsFromTemplate(t, 1, prisma);
      const updated = await prisma.task.update({
        where: { id: t.id },
        data: { lastScheduledAt: now, runCount: { increment: 1 } },
      });
      console.log(
        `Spawned instance for recurring task: ${t.title}` +
          (t.maxRuns != null ? ` (run ${updated.runCount} of ${t.maxRuns})` : "")
      );
      if (t.maxRuns != null && updated.runCount >= t.maxRuns) {
        console.log(`Recurring task "${t.title}" reached its ${t.maxRuns}-run limit and will not run again.`);
      }
    } catch (err) {
      console.error(`Failed to process recurring task ${t.id}:`, err);
    }
  }
}

async function syncPRStatuses(): Promise<void> {
  const syncSetting = await prisma.setting.findUnique({ where: { key: "git_pr_status_sync_enabled" } });
  if (syncSetting?.value !== "true") return;

  // Delegates to the shared helper (also used by the manual "Sync PR status" API route) so
  // multi-repo tasks — which create one PR per repo — only move to Done once every one of
  // their PRs is merged, instead of as soon as a single (possibly mismatched) PR looks merged.
  await syncTaskPRStatuses(prisma);
}

async function requeueTasks(tasks: { id: string; title: string; repos: Array<{ alias: string }> }[], reason: string): Promise<void> {
  if (tasks.length === 0) return;
  for (const t of tasks) {
    await writeTaskStateFile(t.id, t.title, t.repos, reason);
  }
  // Only rows still running: a task that finished in the meantime keeps its result.
  await prisma.task.updateMany({
    where: { id: { in: tasks.map((t) => t.id) }, status: "running" },
    data: { status: "pending", retryCount: { increment: 1 }, workerId: null },
  });
  for (const t of tasks) {
    console.log(`  - Reset to pending: ${t.id} (${t.title})`);
  }
}

async function liveOtherWorkerIds(): Promise<string[]> {
  const staleBefore = new Date(Date.now() - HEARTBEAT_STALE_MS);
  const rows: { id: string }[] = await prisma.workerHeartbeat.findMany({
    where: { lastSeenAt: { gte: staleBefore }, id: { not: WORKER_ID } },
    select: { id: true },
  });
  return rows.map((w) => w.id);
}

async function recoverInterruptedTasks() {
  // With several workers on one database, only reset tasks this worker was running (same
  // WORKER_ID), unclaimed legacy rows, or tasks whose worker stopped heart-beating — never a
  // task another live worker is in the middle of.
  const liveIds = await liveOtherWorkerIds();
  const interrupted = await prisma.task.findMany({
    where: {
      status: "running",
      isRecurringTemplate: false,
      ...(liveIds.length > 0 ? { OR: [{ workerId: null }, { workerId: { notIn: liveIds } }] } : {}),
    },
    select: { id: true, title: true, repos: true },
  });
  if (interrupted.length === 0) return;
  console.log(`Recovering ${interrupted.length} interrupted task(s) from previous run...`);
  await requeueTasks(interrupted, "Worker process restarted unexpectedly");
}

/**
 * Periodic sweep for tasks left running by another worker that is gone (its heartbeat row is
 * missing or stale): a worker that was OOM-killed or lost its pod during a rolling update, while
 * this one was already up and past its startup recovery. Never touches this worker's own tasks
 * or a live worker's.
 */
async function recoverOrphanedTasks() {
  const liveIds = await liveOtherWorkerIds();
  const orphaned = await prisma.task.findMany({
    where: {
      status: "running",
      isRecurringTemplate: false,
      workerId: { notIn: [WORKER_ID, ...liveIds] },
    },
    select: { id: true, title: true, repos: true },
  });
  if (orphaned.length === 0) return;
  console.log(`Recovering ${orphaned.length} task(s) left running by a worker that is gone...`);
  await requeueTasks(orphaned, "Its worker stopped and the task was picked up again");
}

/**
 * Graceful shutdown (SIGTERM from Kubernetes or Docker, Ctrl-C locally). Puts this worker's
 * running tasks back in the queue and removes its heartbeat row so another worker (the new pod
 * of a rolling update) resumes them within one poll, then exits. The container then stops,
 * taking the agent processes with it. Without a handler, Node as PID 1 ignores SIGTERM and the
 * pod sits out its whole grace period before being killed.
 */
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: requeueing this worker's running tasks and exiting.`);
  try {
    const mine = await prisma.task.findMany({
      where: { status: "running", workerId: WORKER_ID, isRecurringTemplate: false },
      select: { id: true, title: true, repos: true },
    });
    await requeueTasks(mine, "The worker was restarted (for example by an upgrade)");
    await prisma.workerHeartbeat.deleteMany({ where: { id: WORKER_ID } });
  } catch (err) {
    console.error("Graceful shutdown failed; tasks are recovered by the next worker instead:", err);
  }
  process.exit(0);
}

/** This worker's probed capabilities (ffmpeg, whisper, …), refreshed with the heartbeat. */
let workerCapabilities: string[] = [];
let lastCapabilityProbeAt = 0;

async function refreshCapabilityHeartbeat(force = false): Promise<void> {
  if (!force && Date.now() - lastCapabilityProbeAt < HEARTBEAT_INTERVAL_MS) return;
  lastCapabilityProbeAt = Date.now();
  try {
    workerCapabilities = await probeCapabilities();
    await writeHeartbeat(prisma, workerCapabilities, currentComponentStatuses());
  } catch (err) {
    console.error("Capability heartbeat failed:", err);
  }
}

async function updateWorkerHeartbeat(): Promise<void> {
  try {
    const now = new Date().toISOString();
    await prisma.setting.upsert({
      where: { key: "worker_last_seen" },
      create: { key: "worker_last_seen", value: now },
      update: { value: now },
    });
  } catch { /* non-fatal — heartbeat is best-effort */ }
}

/**
 * A pending/paused task row as loaded by the pick-up query, narrowed to the
 * fields the scheduling code actually reads. Declared explicitly because the
 * generated prisma client types `findMany` loosely here.
 */
interface EligibleTask extends ConcurrencyTask, PlanningRunCandidate {
  title: string;
}

/**
 * Tasks currently occupying a slot, with the repos they touch — the input for
 * per-repo concurrency limits.
 *
 * Deliberately unions two sources: everything the DB says is `running` (covers
 * tasks another worker or a previous process owns) and the ids this process has
 * handed to runTask() but which may not have flipped to `running` in the DB
 * yet. Without that second half a repo could briefly look free and get a second
 * task started against it.
 */
async function getInFlightTasksWithRepos(
  inProcessIds: Set<string>,
): Promise<(ConcurrencyTask & PlanningRunCandidate)[]> {
  const ids = Array.from(inProcessIds);
  return prisma.task.findMany({
    where: {
      OR: [
        { status: "running" },
        // Tasks this process has just picked up (not yet flipped to "running") count too —
        // but a task that has parked itself waiting for approval never holds a repo slot,
        // even in the moment before its run's bookkeeping lets go of it.
        ...(ids.length > 0 ? [{ id: { in: ids }, status: { notIn: [...PARKED_TASK_STATUSES] } }] : []),
      ],
    },
    select: { id: true, agentId: true, outputType: true, labels: true, repos: { select: { url: true } } },
  });
}

/**
 * Agent planning runs currently in flight, as `task id -> agent id` (see
 * isAgentPlanningRun in src/lib/repo-concurrency.ts). They skip both
 * concurrency limits, so the worker needs to know which tasks they are.
 */
async function getPlanningRuns(): Promise<Map<string, string>> {
  const cycles: { taskId: string | null; agentId: string }[] = await prisma.agentCycle.findMany({
    where: { status: "planning", taskId: { not: null } },
    select: { taskId: true, agentId: true },
  });
  return planningRunIndex(cycles);
}

/** Tasks this process has picked up and not finished with: what the global limit counts. */
const runningTasks = new Set<string>();

/** Starts a picked-up task without waiting for it. runTask() claims it, so a lost race just returns. */
function launchTask(task: { id: string; title: string }): void {
  console.log(`Processing task: ${task.id} (${task.title})`);
  runningTasks.add(task.id);
  traceTaskRun(prisma, task.id, () => runTask(task.id))
    .catch((err) => {
      console.error(`Unhandled error for task ${task.id}:`, err);
      prisma.task.update({ where: { id: task.id }, data: { status: "failed", startImmediatelyAt: null } }).catch(() => {});
    })
    .finally(() => {
      runningTasks.delete(task.id);
    });
}

/** How often a waiting worker looks for a task to start immediately. */
const IMMEDIATE_CHECK_MS = 1000;

/**
 * Waits until the next poll, or until a task is marked "Start immediately". The app and the worker
 * only share the database, so the wake-up is one indexed query a second. It must match the pick-up
 * query in main(): waking for a task that query won't return would make the loop spin.
 */
async function waitForNextPoll(ms: number, workloads: string[]): Promise<void> {
  const until = Date.now() + ms;
  for (let left = ms; left > 0; left = until - Date.now()) {
    await sleep(Math.min(left, IMMEDIATE_CHECK_MS));
    const waiting = await prisma.task
      .findFirst({ where: immediateTaskWhere(new Date(), Array.from(runningTasks), workloads), select: { id: true } })
      .catch(() => null);
    if (waiting) return;
  }
}

async function loadAllSettings(): Promise<Record<string, string>> {
  const rows: { key: string; value: string }[] = await prisma.setting.findMany();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

async function main() {
  // OpenTelemetry export is configured in Settings → Observability and re-read
  // every 15s, so toggling it takes effect without restarting the worker.
  await initTelemetry({ role: "worker", loadSettings: loadAllSettings, pollIntervalMs: 15_000 });
  console.log(`Worker started (id ${WORKER_ID}).`);
  console.log(isolationWarning() ?? "Agents run isolated from this app's data.");
  // Downloaded plugin components (Settings → Plugins) go on this process's PATH, which the
  // capability probes and every agent spawn inherit; the Library's folder is announced too.
  refreshInstalledComponents();
  applyToolsEnvironment();
  process.env.CTM_LIBRARY_DIR = getLibraryDir();
  await refreshCapabilityHeartbeat(true);
  console.log(`Worker capabilities: ${workerCapabilities.length > 0 ? workerCapabilities.join(", ") : "none beyond the base toolchain"}`);
  await recoverInterruptedTasks();
  // One-time conversion of the removed per-repo settings (repository-scoped approval rules →
  // agent + global rules, saved-repo cleanup), before any task's approval gates run.
  // Idempotent; rule reads in the app run it too (src/lib/repo-settings-removal-runtime.ts).
  await ensureRepoSettingsRemoved().catch((err) => console.error("Converting repository approval rules failed:", err));
  // Tasks left with a "Needs attention" chip from before a re-run closed the flag. Idempotent.
  await closeStaleRunFlags(prisma)
    .then((n) => { if (n > 0) console.log(`Closed ${n} stale flag(s) on tasks that have run again since.`); })
    .catch((err) => console.error("Closing stale run flags failed:", err));
  // Liveness ping on its own timer, not the poll loop, so a slow pass through the loop
  // (recurring tasks, a long DB call) can't make this worker look gone to the others.
  const pingTimer = setInterval(() => {
    if (shuttingDown) return;
    prisma.workerHeartbeat
      .updateMany({ where: { id: WORKER_ID }, data: { lastSeenAt: new Date() } })
      .catch((err: unknown) => console.error("Heartbeat ping failed:", err));
  }, HEARTBEAT_PING_MS);
  pingTimer.unref();
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  // Default-on plugins (design) seed their starter teams on the first start after an
  // upgrade; never re-creates a team the user deleted or renamed.
  seedEnabledStarterTeams(prisma)
    .then((created) => { if (created.length > 0) console.log(`Seeded starter team(s): ${created.join(", ")}`); })
    .catch((err) => console.error("Starter team seeding failed:", err));
  // docker-compose has no separate integrations container: the Slack bot runs here
  // (src/integrations/service.ts). Off where the deployment turns integrations off.
  if (integrationsInWorker()) {
    void import("../integrations/service")
      .then(({ startIntegrations }) => startIntegrations())
      .catch((err) => console.error("[integrations] Failed to start:", err));
  }

  registerWorkerGauges(prisma, runningTasks);
  registerDbSizeGauges(resolveDbPath());
  // Tasks we've already told "you're waiting on a per-repo concurrency slot".
  // Cleared when the task finally starts, so a task that's held back twice
  // (e.g. after being requeued) explains itself again.
  const repoLimitNotified = new Set<string>();
  let lastCleanupAt = 0;
  const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  // Daily database backup (src/lib/db-backup.ts). Due by the newest file's age, so restarts don't add extra ones.
  let lastBackupCheckAt = 0;
  let backupRunning = false;
  const BACKUP_CHECK_INTERVAL_MS = 10 * 60 * 1000;
  // Finished tasks' repo clones (Settings → Data → Disk space). One pass at a time.
  let lastWorkspaceSweepAt = 0;
  let workspaceSweepRunning = false;
  const WORKSPACE_SWEEP_INTERVAL_MS = 30 * 60 * 1000;
  let lastCredRefreshAt = 0;
  // Claude CLI OAuth access tokens are short-lived (issued for a few hours) and the
  // refresh token only gets exercised when we actually run the CLI. A 4-hour cadence
  // left long idle stretches (overnight, low-traffic periods) where the access token
  // sat expired between checks — by the time a task or the next scheduled refresh ran,
  // the CLI had to fall back on a refresh token that itself may have gone stale, which
  // surfaced as "credentials expired" failures. Refresh every 30 minutes instead so the
  // token is renewed well before it can lapse (also matches the Hail Mary cadence below).
  const CRED_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
  let lastHailMaryAt = 0;
  // Check for Hail Mary eligibility every 30 minutes (aligned with credential-refresh cadence)
  const HAIL_MARY_CHECK_INTERVAL_MS = 30 * 60 * 1000;
  let lastPRSyncAt = 0;
  let lastOrphanSweepAt = Date.now();
  // A worker that died without shutting down cleanly has its tasks requeued within
  // HEARTBEAT_STALE_MS plus this.
  const ORPHAN_SWEEP_INTERVAL_MS = 10 * 1000;
  const PR_SYNC_INTERVAL_MS = 2 * 60 * 1000;
  let restartPendingWarnedAt = 0;
  // Skills Library: watched Git repos are pulled on their own interval (default 5 min);
  // the poll only checks which are due. One pass at a time.
  let skillSyncRunning = false;
  let prReviewPollRunning = false;
  let lastPrReviewPollAt = 0;
  const PR_REVIEW_POLL_TICK_MS = 30 * 1000;
  const RESTART_WARN_INTERVAL_MS = 60 * 1000;
  // Agents: queue due/triggered wakes, run queued cycles up to their planning task, finish cycles
  // whose planning run ended, enforce budgets. One pass at a time (src/lib/agents-store.ts).
  let agentTickRunning = false;
  let lastAgentTickAt = 0;
  let proposalRevisionRunning = false;
  const AGENT_TICK_INTERVAL_MS = 30 * 1000;

  while (true) {
    // Shutting down: stop heart-beating and picking up work until the process exits.
    if (shuttingDown) {
      await sleep(1000);
      continue;
    }
    // Heartbeat: let the UI know this worker process is alive
    void updateWorkerHeartbeat();
    // Capabilities + WorkerHeartbeat row, re-probed every HEARTBEAT_INTERVAL_MS.
    void refreshCapabilityHeartbeat();
    // Download/remove plugin components the user asked for in Settings → Plugins (one at a
    // time, in the background; re-probes as soon as something changed).
    void reconcileComponents(prisma, () => refreshCapabilityHeartbeat(true)).then(
      // Tasks whose approved tool request is now installed here go back in the queue.
      () => advanceToolRequests(prisma, workerCapabilities),
    ).catch((err) => console.error("Advancing tool requests failed:", err));

    // A backup restore swaps out the SQLite file this process has open. Only
    // restart while idle so we don't yank a running task's DB connection out
    // from under it — we'll notice again on the next poll (5s) once it's free.
    if (isRestartPending()) {
      if (runningTasks.size === 0) {
        restartForRestore("Detected a completed database restore");
        // In dev (no supervisor to relaunch us) restartForRestore just logs and
        // returns instead of exiting — fall through and keep polling as before.
      } else if (Date.now() - restartPendingWarnedAt >= RESTART_WARN_INTERVAL_MS) {
        restartPendingWarnedAt = Date.now();
        console.log(
          `Database restore detected — waiting for ${runningTasks.size} running task(s) to finish before restarting.`,
        );
      }
    }

    await triggerRecurringTasks();

    // Proposals the user asked to change: on every poll, so the rewrite is back in seconds.
    if (!proposalRevisionRunning) {
      proposalRevisionRunning = true;
      proposalRevisionTick()
        .then((n) => { if (n > 0) console.log(`Agents: rewrote ${n} proposal(s) on request.`); })
        .catch((err) => console.error("Proposal revision tick failed:", err))
        .finally(() => { proposalRevisionRunning = false; });
    }

    if (!agentTickRunning && Date.now() - lastAgentTickAt >= AGENT_TICK_INTERVAL_MS) {
      lastAgentTickAt = Date.now();
      agentTickRunning = true;
      runAgentCycleTick()
        .then(({ queued, processed, finalized, blocked }) => {
          if (queued.length > 0) console.log(`Agents: woke ${queued.join(", ")}.`);
          if (processed > 0 || finalized > 0) console.log(`Agents: ran ${processed} cycle(s), finished ${finalized}.`);
          if (blocked.length > 0) console.log(`Agents: blocked on budget: ${blocked.join(", ")}.`);
        })
        .catch((err) => console.error("Agent cycle tick failed:", err))
        .finally(() => { agentTickRunning = false; });
    }

    if (Date.now() - lastOrphanSweepAt >= ORPHAN_SWEEP_INTERVAL_MS) {
      lastOrphanSweepAt = Date.now();
      recoverOrphanedTasks().catch((err) => console.error("Orphaned task sweep failed:", err));
    }

    if (!backupRunning && Date.now() - lastBackupCheckAt >= BACKUP_CHECK_INTERVAL_MS) {
      lastBackupCheckAt = Date.now();
      backupRunning = true;
      backupDatabaseIfDue(resolveDbPath())
        .then((file) => { if (file) console.log(`Backup: saved ${file}`); })
        .catch((err) => console.error("Backup: the daily database backup failed:", err))
        .finally(() => { backupRunning = false; });
    }

    if (Date.now() - lastCleanupAt >= CLEANUP_INTERVAL_MS) {
      lastCleanupAt = Date.now();
      runCleanup(prisma)
        .then(({ deleted }) => { if (deleted > 0) console.log(`Cleanup: removed ${deleted} old task(s)`); })
        .catch((err) => console.error("Cleanup error:", err));
    }

    if (!workspaceSweepRunning && Date.now() - lastWorkspaceSweepAt >= WORKSPACE_SWEEP_INTERVAL_MS) {
      lastWorkspaceSweepAt = Date.now();
      workspaceSweepRunning = true;
      sweepWorkspaces(prisma)
        .then((removed) => { if (removed > 0) console.log(`Cleanup: removed ${removed} finished task repo clone(s)`); })
        .catch((err) => console.error("Workspace sweep error:", err))
        .finally(() => { workspaceSweepRunning = false; });
    }

    if (Date.now() - lastCredRefreshAt >= CRED_REFRESH_INTERVAL_MS) {
      lastCredRefreshAt = Date.now();
      refreshCliCredentials().catch((err) => console.error("Credential refresh error:", err));
    }

    if (Date.now() - lastPRSyncAt >= PR_SYNC_INTERVAL_MS) {
      lastPRSyncAt = Date.now();
      syncPRStatuses().catch((err) => console.error("PR status sync error:", err));
    }

    // Git host integrations' scheduled PR reviews: each integration is only polled once its
    // own interval has passed, so this tick just checks which are due.
    if (!prReviewPollRunning && Date.now() - lastPrReviewPollAt >= PR_REVIEW_POLL_TICK_MS) {
      lastPrReviewPollAt = Date.now();
      prReviewPollRunning = true;
      // Then comment on GitHub issues whose task has ended (Issues → tasks).
      pollPrReviewIntegrations()
        .catch((err) => console.error("PR review poll error:", err))
        .then(() => reportIssueTaskOutcomes())
        .catch((err) => console.error("Issue task report error:", err))
        .finally(() => { prReviewPollRunning = false; });
    }

    if (!skillSyncRunning) {
      skillSyncRunning = true;
      syncDueSkillRepos()
        .then((results) => {
          for (const r of results) if (!r.ok && r.status === "error") console.error(`Skills sync failed: ${r.message}`);
        })
        .catch((err) => console.error("Skills sync error:", err))
        .finally(() => { skillSyncRunning = false; });
    }

    // Hail Mary burst detector: non-blocking, runs on its own interval.
    // Fires-and-forgets so it never delays normally scheduled jobs.
    if (Date.now() - lastHailMaryAt >= HAIL_MARY_CHECK_INTERVAL_MS) {
      lastHailMaryAt = Date.now();
      runHailMaryDetector(prisma).catch((err) =>
        console.error("Hail Mary detector error:", err),
      );
    }

    // "Start immediately" (src/lib/immediate-start.ts): these start whatever the limits below say.
    // They go into runningTasks like any other run, so normal tasks still count them.
    const workloads = runnableWorkloads(await getEnabledPlugins(prisma), workerCapabilities);
    const immediateTasks: { id: string; title: string }[] = await prisma.task.findMany({
      where: immediateTaskWhere(new Date(), Array.from(runningTasks), workloads),
      orderBy: { startImmediatelyAt: "asc" },
      select: { id: true, title: true },
    });
    for (const task of immediateTasks) launchTask(task);

    const concurrentSetting = await prisma.setting.findUnique({ where: { key: "concurrent_tasks" } });
    const parsedConcurrent = concurrentSetting?.value ? parseInt(concurrentSetting.value, 10) : 1;
    const concurrentLimit = isNaN(parsedConcurrent) || parsedConcurrent < 1 ? 1 : parsedConcurrent;

    const throttleSetting = await prisma.setting.findUnique({ where: { key: "task_throttle_per_hour" } });
    const throttleLimit = throttleSetting?.value ? parseInt(throttleSetting.value, 10) : 0;
    if (throttleLimit > 0) {
      const started = await tasksStartedInLastHour(prisma);
      if (started >= throttleLimit) {
        console.log(`Throttle limit reached (${started}/${throttleLimit} tasks in last hour). Waiting...`);
        const oneHourAgo = new Date(Date.now() - 3600000);
        const oldestLog = await prisma.taskLog.findFirst({
          where: { content: { startsWith: START_LOG_PREFIX }, level: "system", createdAt: { gte: oneHourAgo } },
          orderBy: { createdAt: "asc" },
        });
        const throttleLiftsAt = oldestLog
          ? new Date(oldestLog.createdAt.getTime() + 3600000)
          : new Date(Date.now() + 3600000);
        const now = new Date();
        await prisma.task.updateMany({
          where: {
            isRecurringTemplate: false,
            isEnabled: true,
            status: "pending",
            startImmediatelyAt: null,
            AND: [{ OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] }],
          },
          data: { status: "throttled", nextRetryAt: throttleLiftsAt },
        });
        await waitForNextPoll(60000, workloads);
        continue;
      } else {
        // Throttle is under the limit — free any tasks stuck waiting due to old/changed throttle settings
        const now = new Date();
        await prisma.task.updateMany({
          where: {
            isRecurringTemplate: false,
            status: "throttled",
            retryCount: 0,
            nextRetryAt: { gt: now },
            // One of these is waiting on a provider's rate limit, never on this limit.
            startImmediatelyAt: null,
          },
          data: { nextRetryAt: now },
        });
      }
    }

    // Smart tasks parked on a throttle wake as soon as the picker has another provider for them,
    // rather than waiting out the reset they were scheduled for.
    await releaseSmartTasksWaitingOnThrottle(prisma).catch((err) => console.error("Smart throttle release failed:", err));

    // Agent planning runs are exempt from both concurrency limits (src/lib/repo-concurrency.ts):
    // a running one doesn't use up a slot, and a queued one starts even when the worker is full.
    const planningRuns = await getPlanningRuns();
    const isPlanningRun = (t: PlanningRunCandidate) => isAgentPlanningRun(t, planningRuns);
    const inFlight = await getInFlightTasksWithRepos(runningTasks);
    const exemptInFlight = new Set(inFlight.filter(isPlanningRun).map((t) => t.id));
    const availableSlots = availableTaskSlots(concurrentLimit, runningTasks, exemptInFlight);

    if (availableSlots > 0 || planningRuns.size > 0) {
      const now = new Date();
      // Fetch every eligible task (not just `take`) so we can rank by priority before
      // slicing to the number of open slots — Prisma's orderBy sorts the `priority`
      // string column alphabetically, which doesn't match urgent > high > normal > low,
      // so the priority-aware ordering is applied in JS via comparePriorityThenPosition.
      // runnableTaskWhere() (src/lib/review-only.ts, unit-tested) also excludes
      // review-only tickets, which must never run whatever their status.
      // Only workloads that are enabled *and* whose required tools this worker has.
      // A task marked "Start immediately" since the check above is left for the next one.
      const runnable = { ...runnableTaskWhere(now, Array.from(runningTasks), workloads), startImmediatelyAt: null };
      const eligibleTasks = await prisma.task.findMany({
        // No free slot: only a planning run can start, so only look at those.
        where: availableSlots > 0 ? runnable : { ...runnable, id: { in: Array.from(planningRuns.keys()) } },
        orderBy: { position: "asc" },
        include: { repos: { select: { url: true } } },
      });
      const ranked = eligibleTasks.sort(comparePriorityThenPosition);

      // Per-repo caps: a repo can limit how many of its tasks run at once (see
      // src/lib/repo-concurrency.ts). Tasks whose repos are all under their cap
      // start as usual; the rest are skipped this cycle so a serialized repo
      // never blocks the tasks queued behind it for other repos.
      const repoLimits = buildRepoConcurrencyLimits(await getSavedRepos(prisma));
      // Explicit type argument: prisma's findMany is untyped (`any`) here, so
      // inference would otherwise collapse T to the bare ConcurrencyTask
      // constraint and lose `title` on the selected rows below.
      const { selected: tasks, blocked } = selectTasksWithinRepoLimits<EligibleTask>(ranked, {
        limits: repoLimits,
        // Only worth the extra query when at least one repo is actually capped.
        // A running planning run never holds a repo slot.
        running: repoLimits.size > 0
          ? countTasksPerRepo(inFlight.filter((t) => !exemptInFlight.has(t.id)))
          : new Map<string, number>(),
        availableSlots,
        isExempt: isPlanningRun,
      });

      for (const block of blocked) {
        // Explain the wait once per task per hold, so the timeline says why a
        // task is sitting in Pending without spamming a log line every 5s.
        if (repoLimitNotified.has(block.task.id)) continue;
        repoLimitNotified.add(block.task.id);
        const message = repoLimitWaitMessage(block);
        console.log(`Task ${block.task.id} held back — ${message}`);
        await log(block.task.id, message, "system").catch(() => {});
      }

      // Forget tasks that are no longer held back (started, deleted, or their
      // repo freed up). Keeps the set bounded and lets a task that gets held
      // back again later explain itself again.
      const stillBlocked = new Set(blocked.map((b) => b.task.id));
      for (const id of repoLimitNotified) {
        if (!stillBlocked.has(id)) repoLimitNotified.delete(id);
      }

      for (const task of tasks) launchTask(task);

      if (tasks.length === 0) {
        await waitForNextPoll(5000, workloads);
      }
    } else {
      await waitForNextPoll(5000, workloads);
    }
  }
}

main().catch(console.error);

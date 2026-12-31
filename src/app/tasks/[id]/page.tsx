import { notFound } from "next/navigation";
import { parseCustomPricing } from "@/lib/custom-pricing";
import { displayChangesSummary } from "@/lib/changes-summary";
import Link from "next/link";
import type { Metadata } from "next";
import type React from "react";
import {
  AlertTriangle, Bot, CalendarClock, CheckCircle2, ClipboardList, Clock, ExternalLink, FileText, FolderOpen,
  GitBranch, GitCommitHorizontal, GitPullRequest, Info, MinusCircle, Pencil, PlayCircle, Repeat, ScrollText,
  ListTree, SquareTerminal, Tag, Users, Eye, StickyNote, Clapperboard, Database,
  Package, Settings2, Brain, SlidersHorizontal, ShieldCheck, Flag,
} from "lucide-react";
import { hasOpenFlag } from "@/lib/run-flags";
import { openRunFlagForTask } from "@/lib/run-flags-store";
import { taskMemoryStats } from "@/lib/repo-memory";
import { taskPreferenceStats } from "@/lib/user-preferences";
import { formatCost, formatTokens } from "@/lib/token-cost";
import { CronExpressionParser } from "cron-parser";
import { prisma } from "@/lib/db";
import { cookies } from "next/headers";
import { TASKS_VIEW_COOKIE, resolveTasksHome } from "@/lib/tasks-home";
import { getProvider } from "@/lib/smart-provider";
import { StatusBadge } from "@/components/StatusBadge";
import { PriorityBadge } from "@/components/PriorityBadge";
import { LogViewer } from "@/components/LogViewer";
import { TeamProgressTracker } from "@/components/TeamProgressTracker";
import { ToolRequestCard } from "@/components/ToolRequestCard";
import { TaskApprovalsPanel } from "@/components/approvals/TaskApprovalsPanel";
import { toPublicRequest, type ApprovalRequestRow } from "@/lib/approval-rules-store";
import { parseToolRequestState } from "@/lib/agent-packages";
import { parseTeamProgress } from "@/lib/team-progress";
import { TaskComposer } from "@/components/TaskComposer";
import { canMessageTask } from "@/lib/task-message-mode";
import { LocalDateTime } from "@/components/LocalDateTime";
import { DeleteTaskButton } from "@/components/DeleteTaskButton";
import { RetryTaskButton } from "@/components/RetryTaskButton";
import { ResumeTaskButton } from "@/components/ResumeTaskButton";
import { KillTaskButton } from "@/components/KillTaskButton";
import { ToggleRecurringButton } from "@/components/ToggleRecurringButton";
import { RunBacklogTaskButton } from "@/components/RunBacklogTaskButton";
import { RunNowButton } from "@/components/RunNowButton";
import { StartImmediatelyButton } from "@/components/StartImmediatelyButton";
import { canStartImmediately } from "@/lib/start-immediately-flow";
import { EditThrottledButton } from "@/components/EditThrottledButton";
import { DisableTaskButton } from "@/components/DisableTaskButton";
import { buttonVariants } from "@/components/ui/button";
import type { TaskStatus } from "@/lib/types";
import { getDisplayStatus } from "@/lib/types";
import { isFileBasedOutput, isReadOnlyOutput, isResultOutput, getTaskFilesHref, TASK_FILES_LINK_SELECT } from "@/lib/output-type";
import { formatRunUsage, hasReachedRunLimit } from "@/lib/max-runs";
import { SMART_CHOICE } from "@/lib/effort";
import { LiveTokenUsage } from "@/components/LiveTokenUsage";
import { TaskExec } from "@/components/TaskExec";
import { CopyButton } from "@/components/CopyButton";
import { MarkdownContent } from "@/components/MarkdownContent";
import { FailureDiagnosis } from "@/components/FailureDiagnosis";
import { CompletionVerifier } from "@/components/CompletionVerifier";
import { FileOutputViewer } from "@/components/FileOutputViewer";
import { TaskActionsDropdown } from "@/components/TaskActionsDropdown";
import { RecurringAdvancedOptions } from "@/components/RecurringAdvancedOptions";
import { BackLink } from "@/components/BackLink";
import { TaskDetailTabs, type TaskDetailTab } from "@/components/TaskDetailTabs";
import { getCheckoutCommand, getCommitUrl, getBranchUrl, getCompareUrl, parseCommitShas, parsePRUrls } from "@/lib/git-urls";
import { TestPlanDisplay } from "@/components/TestPlanDisplay";
import { loadGitProviderSettings } from "@/lib/git-auth";
import { githubCommitUrl, readReviewMetadata } from "@/lib/review-only";
import { fetchReviewPrState } from "@/lib/review-pr-state";
import { ReviewMetadataDetails } from "@/components/ReviewMetadataDetails";
import { ReviewDecisionButtons } from "@/components/ReviewDecisionButtons";
import { BoardColumnSelect } from "@/components/BoardColumnSelect";
import { columnFor, hasNothingToReview } from "@/lib/kanban-column";
import type { Task } from "@/lib/types";
import { workloadBadge, parseStoredWorkloadOptions } from "@/lib/workloads";
import { loadRunHistory } from "@/lib/run-history-runtime";
import { earlierRunsWithResults, type RunSummary } from "@/lib/run-history";
import { EarlierRuns } from "@/components/EarlierRuns";
import { explainWhyNotRunnable } from "@/lib/capabilities";
import { getEnabledPlugins, listHeartbeats } from "@/lib/workload-settings";
import { workloadPluginOrDefault } from "@/plugins/registry";
import { isLocalInput, readStoredStorageSpec, isVideoName, contentTypeFor, parseRemoteOutputs } from "@/lib/storage";
import { readStoredManifest } from "@/lib/output-manifest";
import { parseFileReviews } from "@/lib/file-review";
import { isDesignTask } from "@/lib/design-handoff";
import { listTaskOutputFiles } from "@/lib/design-handoff-runtime";
import { RemoteFilesPanel } from "@/components/storage/RemoteFilesPanel";
import { FileReviewPanel } from "@/components/FileReviewPanel";
import { ImplementDesignButton } from "@/components/ImplementDesignButton";
import { TaskOutputViewer } from "@/components/TaskOutputViewer";
import { listTaskOutputViewer } from "@/lib/task-output-viewer-runtime";

function getNextRunDates(cronExpression: string, lastScheduledAt: Date | null, count = 5): Date[] {
  try {
    const interval = CronExpressionParser.parse(cronExpression, {
      currentDate: lastScheduledAt ?? undefined,
    });
    return Array.from({ length: count }, () => interval.next().toDate());
  } catch {
    return [];
  }
}


function relativeTime(date: Date): string {
  const ms = date.getTime() - Date.now();
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.round(ms / 3600000);
  if (hrs < 24) return `in ${hrs}h`;
  return `in ${Math.round(hrs / 24)}d`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const secs = Math.floor(ms / 1000);
  const mins = Math.floor(secs / 60);
  const hrs = Math.floor(mins / 60);
  if (hrs > 0) return `${hrs}h ${mins % 60}m`;
  if (mins > 0) return `${mins}m ${secs % 60}s`;
  return `${secs}s`;
}

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const task = await prisma.task.findUnique({ where: { id }, select: { title: true, description: true, status: true } });
  if (!task) return { title: "Task Not Found – AI Task Manager" };
  const rawStatusLabel = task.status.replace(/_/g, " ");
  const statusLabel = rawStatusLabel.charAt(0).toUpperCase() + rawStatusLabel.slice(1);
  return {
    title: `${task.title} [${statusLabel}] – AI Task Manager`,
    description: task.description.slice(0, 160),
  };
}

export default async function TaskDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ from?: string }> }) {
  const { id } = await params;
  const { from } = await searchParams;
  // "← Tasks" goes back to the tasks view the user came from / last used (list or board), not
  // always the list — e.g. straight after creating a task. See src/lib/tasks-home.ts.
  const [cookieStore, homeRows] = await Promise.all([
    cookies(),
    prisma.setting.findMany({ where: { key: { in: ["home_page", "task_board_enabled"] } } }),
  ]);
  const homeSettings = new Map<string, string>(homeRows.map((r: { key: string; value: string }) => [r.key, r.value] as const));
  const backHref = resolveTasksHome({
    from,
    lastView: cookieStore.get(TASKS_VIEW_COOKIE)?.value,
    homePage: homeSettings.get("home_page"),
    boardEnabled: homeSettings.get("task_board_enabled") !== "false",
  });
  const task = await prisma.task.findUnique({
    where: { id },
    include: {
      repos: true,
      aiProvider: true,
      team: { include: { members: { orderBy: { position: "asc" }, select: { id: true, name: true, requiresApproval: true } } } },
      dependsOn: { select: { id: true, title: true, status: true } },
      dependents: { select: { id: true, title: true, status: true } },
      parentTask: { select: { id: true, title: true, status: true } },
      subtasks: { select: { id: true, title: true, status: true }, orderBy: { position: "asc" } },
      // Just what the "View files" link needs: the task's folder and its version folders.
      files: TASK_FILES_LINK_SELECT,
    },
  });

  if (!task) notFound();

  // Review-only ticket (src/lib/review-only.ts): never runs, so there are no logs,
  // cost or agent-written summary — the page shows the ticket and its review metadata.
  const reviewOnly = task.reviewOnly;
  const reviewMeta = readReviewMetadata(task);
  const reviewPrState = reviewOnly ? await fetchReviewPrState(reviewMeta.prUrl) : null;

  type AnyTask = typeof task & {
    aiProvider?: { id: string; name: string; type: string; model: string | null; isEnabled: boolean; throttledUntil?: Date | null; customPricing?: string | null } | null;
    team?: { id: string; name: string; members: { id: string; name: string; requiresApproval: boolean }[] } | null;
    dependsOn?: { id: string; title: string; status: string } | null;
    dependents?: Array<{ id: string; title: string; status: string }>;
    attachments?: string | null;
    costBudget?: number | null;
    tokenBudget?: number | null;
    notes?: string | null;
    labels?: string | null;
    systemPrompt?: string | null;
  };
  const typedTask = task as AnyTask;
  const aiProvider = typedTask.aiProvider ?? null;
  const team = typedTask.team ?? null;
  const toolRequest = parseToolRequestState((task as { toolRequest?: string | null }).toolRequest);
  // What approval rules stopped on this task (src/lib/approval-rules.ts) — the Approvals tab.
  const approvalRequests = ((await prisma.approvalRequest.findMany({ where: { taskId: task.id }, orderBy: { requestedAt: "desc" }, take: 50 })) as ApprovalRequestRow[]).map(toPublicRequest);

  // If no task-specific provider, the worker resolves one at run time — via the per-task
  // useSmartProvider flag or the global smart_provider_picker setting — rather than always
  // using the org's default provider. Only fall back to displaying the default when smart
  // picking isn't in play, so a smart-picked task isn't mislabeled as using "(default)".
  let isSmartPick = false;
  let displayProvider = aiProvider;
  // A pinned provider that has since been *disabled* will not be the one that runs this task —
  // the worker falls through to smart pick → default → any enabled connection. Show what will
  // actually run it, so a switched-off connection doesn't look like it's still in use.
  // Deliberately limited to disabled (not throttled): with `auto_switch_provider` off, a
  // rate-limited provider really is the one the task waits for.
  const willBeSubstituted =
    !!aiProvider &&
    !aiProvider.isEnabled &&
    ["pending", "throttled", "paused", "backlog"].includes(task.status);
  if (willBeSubstituted) {
    const { provider: resolved, source } = await getProvider({
      explicitProviderId: task.aiProviderId,
      useSmartProvider: task.useSmartProvider,
    });
    isSmartPick = source === "smart";
    displayProvider = resolved as typeof displayProvider;
  }
  if (!displayProvider && !willBeSubstituted) {
    // Ask the same resolver the worker uses, so the label names the provider that would
    // actually run this task rather than a default that may be disabled or throttled.
    const { provider: resolved, source } = await getProvider({ useSmartProvider: task.useSmartProvider });
    isSmartPick = source === "smart";
    displayProvider = isSmartPick ? null : resolved;
  }

  // The run flagged its result for the user (src/lib/run-flags.ts): its reason, as a banner.
  const openFlag = hasOpenFlag(task) ? await openRunFlagForTask(prisma, task.id).catch(() => null) : null;

  const TERMINAL_STATUSES_FOR_DURATION = ["completed", "no_changes", "failed", "killed", "timedout"] as const;
  // In Review <-> Done is the one board move a user makes by hand (same rule as the
  // board card's Column picker); a no-change run with no open PR is pinned to Done.
  const boardColumn = columnFor(task as unknown as Task);
  const reviewColumn = !reviewOnly && !task.isRecurringTemplate && !hasNothingToReview(task)
    && (boardColumn === "in_review" || boardColumn === "done") ? boardColumn : null;
  const isTerminalTask = TERMINAL_STATUSES_FOR_DURATION.includes(task.status as typeof TERMINAL_STATUSES_FOR_DURATION[number]);
  const isRunning = task.status === "running";
  // Recurring templates can be capped to a maximum number of scheduled runs (maxRuns);
  // once the cap is hit the worker stops spawning instances, so suppress "next runs" here.
  const runLimitReached = task.isRecurringTemplate && hasReachedRunLimit(task);

  // Every run the task has had (first run, retries, follow-ups), oldest first — the log keeps
  // them all, and the Result tab lists what the earlier ones ended with (src/lib/run-history.ts).
  const runsPromise: Promise<RunSummary[]> = (isRunning || isTerminalTask) && !task.isRecurringTemplate
    ? loadRunHistory(prisma, id)
    : Promise.resolve([]);
  const [instances, recurringTemplate, taskDuration, taskStartedAt, lastAiMessage, gitProviderSettings, logCount, errorLogCount] = await Promise.all([
    task.isRecurringTemplate
      ? prisma.task.findMany({ where: { recurringTemplateId: id }, orderBy: { createdAt: "desc" } })
      : Promise.resolve([]),
    task.recurringTemplateId
      ? prisma.task.findUnique({ where: { id: task.recurringTemplateId }, select: { id: true, title: true } })
      : Promise.resolve(null),
    // Duration of the latest run: its start line to the last log line. Earlier runs
    // (retries, follow-ups) stay in the log, so the first-ever start would overcount.
    isTerminalTask
      ? runsPromise.then(async (runs: RunSummary[]) => {
          const latest = runs[runs.length - 1];
          if (!latest) return null;
          const endLog = await prisma.taskLog.findFirst({
            where: { taskId: id },
            orderBy: { createdAt: "desc" },
            select: { createdAt: true },
          });
          if (!endLog) return null;
          return new Date(endLog.createdAt).getTime() - new Date(latest.startedAt).getTime();
        })
      : Promise.resolve(null),
    // For running tasks: the latest run's start, so the client can show a live elapsed timer
    (isRunning || isTerminalTask)
      ? runsPromise.then((runs: RunSummary[]) => {
          const latest = runs[runs.length - 1];
          return latest ? new Date(latest.startedAt).toISOString() : null;
        })
      : Promise.resolve(null),
    // For completed/failed tasks: the latest run's last AI message as a result summary
    isTerminalTask
      ? runsPromise.then((runs: RunSummary[]) => {
          const latest = runs[runs.length - 1];
          return latest?.result && latest.resultAt ? { content: latest.result, createdAt: new Date(latest.resultAt).toISOString() } : null;
        })
      : Promise.resolve(null),
    // "Push directly to main" actually pushes to whatever Settings > Git's default base
    // branch is configured as (see worker/index.ts), which isn't necessarily literally
    // "main" — fetch it so the display below names the real target branch.
    loadGitProviderSettings(),
    // Whether this task has any history — a follow-up re-queues a finished task to
    // "pending", and its earlier conversation should stay visible while it waits.
    task.isRecurringTemplate ? Promise.resolve(0) : prisma.taskLog.count({ where: { taskId: id } }),
    // Error lines in the activity log, flagged on the Activity tab so they aren't missed.
    task.isRecurringTemplate ? Promise.resolve(0) : prisma.taskLog.count({ where: { taskId: id, level: "error" } }),
  ]);
  const gitDefaultBaseBranch = gitProviderSettings.defaultBaseBranch;
  // Earlier runs' results (retries, follow-ups), newest first — shown under the latest result.
  const earlierRuns = earlierRunsWithResults(await runsPromise);

  // ── Workload plugin: badge, waiting reason, options, storage, remote outputs, file review,
  // and the design → coding hand-off ──────────────────────────────────────────────────────
  const workloadLabel = workloadBadge(task.workload);
  const workloadPlugin = workloadPluginOrDefault(task.workload);
  const workloadOptions = parseStoredWorkloadOptions(task.workloadOptions);
  const outputManifest = readStoredManifest(task.outputManifest);
  const fileReviewState = parseFileReviews(task.fileReviews);
  const remoteManifest = parseRemoteOutputs(task.remoteOutputs);
  const storageSpec = readStoredStorageSpec(task);
  const showFileReview = !task.isRecurringTemplate && task.status === "completed" && task.reviewStatus === "in_review"
    && !!outputManifest && outputManifest.deliverables.length > 0;
  const showImplementDesign = !task.isRecurringTemplate && isDesignTask(task)
    && (task.status === "completed" || task.status === "no_changes");

  // The sidebar's output-files viewer (hidden while there are none; it re-reads the listing
  // itself while the task runs). Templates and review-only tickets never produce output.
  const showOutputViewer = !reviewOnly && !task.isRecurringTemplate;
  const [waitingReason, storageConnections, sourceTask, implementedTasks, outputFiles, outputViewerListing] = await Promise.all([
    task.isRecurringTemplate
      ? Promise.resolve(null)
      : (async () => {
          const [enabled, heartbeats] = await Promise.all([getEnabledPlugins(prisma), listHeartbeats(prisma)]);
          return explainWhyNotRunnable(task, { enabled, heartbeats, now: new Date() });
        })(),
    (() => {
      const ids = [
        ...storageSpec.inputs.flatMap((i) => (isLocalInput(i) ? [] : [i.connectionId])),
        ...(storageSpec.output.connectionId ? [storageSpec.output.connectionId] : []),
      ];
      return ids.length > 0
        ? prisma.storageConnection.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, bucket: true } })
        : Promise.resolve([] as { id: string; name: string; bucket: string }[]);
    })(),
    task.sourceTaskId
      ? prisma.task.findUnique({ where: { id: task.sourceTaskId }, select: { id: true, title: true, status: true } })
      : Promise.resolve(null),
    prisma.task.findMany({ where: { sourceTaskId: id }, select: { id: true, title: true, status: true } }),
    // Local File rows for this task's output, so deliverables that are also kept locally
    // (video sidecars, every design file) can be previewed/downloaded without hitting remote
    // storage — see listTaskOutputFiles() in src/lib/design-handoff-runtime.ts.
    outputManifest && outputManifest.deliverables.length > 0 ? listTaskOutputFiles(prisma, id) : Promise.resolve([]),
    showOutputViewer ? listTaskOutputViewer(id).catch(() => null) : Promise.resolve(null),
  ]);
  const storageConnectionById = new Map<string, { id: string; name: string; bucket: string }>(
    storageConnections.map((c: { id: string; name: string; bucket: string }) => [c.id, c]),
  );
  const outputFileIdByPath = new Map(outputFiles.map((f: { path: string; row: { id: string } }) => [f.path, f.row.id]));
  const fileReviewDeliverables = outputManifest
    ? outputManifest.deliverables.map((d) => {
        const video = isVideoName(d.file);
        const image = /^image\//.test(contentTypeFor(d.file));
        const poster = d.type === "edit" || video
          ? outputManifest.deliverables.find((o) => o.type === "thumbnail")?.file
          : undefined;
        return {
          file: d.file,
          type: d.type,
          title: d.title,
          notes: d.notes,
          durationSeconds: d.durationSeconds,
          producedBy: d.producedBy ?? null,
          fileId: outputFileIdByPath.get(d.file) ?? null,
          posterFileId: poster ? outputFileIdByPath.get(poster) ?? null : null,
          isVideo: video,
          isImage: image,
        };
      })
    : [];

  // Default-tab inputs (see `defaultTab` below):
  // - Completed tasks with a result → the Result tab
  // - Running tasks → Activity (live feed is most useful)
  // - Paused/throttled → Activity (show what happened before the rate limit hit)
  // - Failed/killed/timedout → Activity (diagnose what went wrong)
  // - Pending tasks → the prompt (nothing else to look at yet), or Activity when
  //   a follow-up has re-queued a task that already has history
  const isResultOpen = !task.isRecurringTemplate && (task.status === "completed" || task.status === "no_changes") && lastAiMessage !== null;
  const hasLogs = logCount > 0;
  const isLogsOpen = !task.isRecurringTemplate && (
    task.status === "running" ||
    task.status === "paused" ||
    task.status === "throttled" ||
    task.status === "awaiting_approval" ||
    (task.status === "pending" && hasLogs) ||
    (isTerminalTask && task.status !== "completed" && task.status !== "no_changes")
  );
  const showLogs = !reviewOnly && !task.isRecurringTemplate && (task.status !== "pending" || hasLogs);
  const showComposer = !reviewOnly && !task.isRecurringTemplate && canMessageTask(task.status);
  const showTerminal = !reviewOnly && !task.isRecurringTemplate && (isTerminalTask || isRunning);

  // Multi-repo tasks create one PR per repo (see worker/index.ts); task.prUrl/prNumber only
  // ever mirror the first one, so use the full per-repo map for display so every repo's PR
  // (and merged state) shows up here instead of just the first repo's.
  const prUrlsMap = parsePRUrls(task.prUrls);
  const prUrlEntries = Object.entries(prUrlsMap);
  // Per-repo commit SHAs from the worker's direct-push commit (see worker/index.ts). Used to
  // link straight to the commit when a task pushed directly to a branch without opening a PR.
  // The worker's "Changes summary" used to be headed "PR: <title>" even for tasks that only
  // pushed to a branch — reword it as a branch push when no PR exists.
  const changesSummary = displayChangesSummary(task.prSummary, prUrlEntries.length > 0 || !!task.prUrl);
  const commitShaMap = parseCommitShas((task as { commitSha?: string | null }).commitSha);
  const directCommitEntries = prUrlEntries.length === 0 && !task.prUrl
    ? task.repos
        .map((r: { alias: string; url: string }) => {
          const sha = commitShaMap[r.alias];
          const href = sha ? getCommitUrl(r.url, sha) : null;
          return href ? { alias: r.alias, href } : null;
        })
        .filter((e: { alias: string; href: string } | null): e is { alias: string; href: string } => e !== null)
    : [];

  let labelList: string[] = [];
  if (typedTask.labels) {
    try { labelList = JSON.parse(typedTask.labels) as string[]; } catch { /* ignore */ }
  }
  let attachments: Array<{ id: string; name: string; mimeType: string }> = [];
  if (typedTask.attachments) {
    try { attachments = JSON.parse(typedTask.attachments) as typeof attachments; } catch { /* ignore malformed JSON */ }
  }

  const nextRuns = task.isRecurringTemplate && task.cronExpression && !runLimitReached
    ? getNextRunDates(task.cronExpression, task.lastScheduledAt ? new Date(task.lastScheduledAt) : null)
    : [];
  const isScheduledInFuture = !!task.scheduledFor && task.status === "pending" && new Date(task.scheduledFor) > new Date();
  const providerLabel = displayProvider?.name ?? (isSmartPick ? "Smart pick" : task.provider);
  // "Smart" (or unset) is a choice, not a model: once a run has started, show what it used.
  const modelLabel = task.model === SMART_CHOICE
    ? (task.lastRunModel ? `${task.lastRunModel} (smart pick)` : "Smart model")
    : task.model ?? task.lastRunModel ?? displayProvider?.model ?? null;
  const effortLabel = task.effort === SMART_CHOICE
    ? (task.lastRunEffort ? `${task.lastRunEffort} (smart pick)` : "Smart effort")
    : task.effort ?? task.lastRunEffort ?? null;

  // ── Main column tabs ──────────────────────────────────────────────────────
  // What used to be a stack of collapsible cards is one tabbed panel; the sidebar
  // keeps the metadata. Only tabs with something to show are included.
  const showResultTab = !reviewOnly && !task.isRecurringTemplate && (
    task.status === "failed" ||
    task.status === "completed" ||
    (isTerminalTask && !!lastAiMessage) ||
    (isTerminalTask && earlierRuns.length > 0) ||
    !!changesSummary ||
    !!task.testPlan
  );
  const showDeliverablesTab = showFileReview || (!!remoteManifest && remoteManifest.files.length > 0);
  const showTeamTab = !!team && !task.isRecurringTemplate;
  const showActivityTab = showLogs;
  const toolRequestNeedsUser = toolRequest?.status === "pending";
  const approvalsNeedUser = task.status === "awaiting_approval" && approvalRequests.some((r) => r.status === "pending");
  const teamNeedsUser = showTeamTab && task.status === "awaiting_approval" && !toolRequestNeedsUser && !approvalsNeedUser;
  const promptLabel = task.isRecurringTemplate ? "Prompt template" : reviewOnly ? "Description" : "Prompt";

  const tabs: TaskDetailTab[] = [];
  if (showResultTab) {
    tabs.push({
      id: "result",
      label: task.status === "failed" && !lastAiMessage ? "Diagnosis" : "Result",
      icon: <CheckCircle2 />,
      content: (
        <PanelStack>
          {task.status === "failed" && <FailureDiagnosis taskId={task.id} />}
          {isTerminalTask && lastAiMessage && (
            <FileOutputViewer
              taskId={task.id}
              content={lastAiMessage.content}
              contentTimestamp={new Date(lastAiMessage.createdAt).toISOString()}
              branchName={task.branchName ?? null}
            />
          )}
          {/* Completion verification result — triggered from the Actions dropdown */}
          {task.status === "completed" && <CompletionVerifier taskId={task.id} />}
          {changesSummary && (
            <PanelSection
              title="Changes summary"
              icon={<GitCommitHorizontal className="size-4" />}
              action={<CopyButton text={changesSummary} label="Copy changes summary to clipboard" />}
            >
              <MarkdownContent content={changesSummary} />
            </PanelSection>
          )}
          {task.testPlan && (
            <PanelSection title="Test plan" icon={<ClipboardList className="size-4" />}>
              <TestPlanDisplay testPlan={task.testPlan} />
            </PanelSection>
          )}
          {task.status === "completed" && !lastAiMessage && !changesSummary && !task.testPlan && (
            <p className="text-sm text-muted-foreground">The agent didn&apos;t leave a written result for this run.</p>
          )}
          {isTerminalTask && <EarlierRuns runs={earlierRuns} />}
        </PanelStack>
      ),
    });
  }
  if (showDeliverablesTab) {
    tabs.push({
      id: "deliverables",
      label: "Deliverables",
      icon: <FolderOpen />,
      attention: showFileReview,
      content: (
        <PanelStack>
          {/* Per-deliverable review (Approve / Request changes) — only while a file-based
              output is sitting in review, see src/lib/file-review.ts. */}
          {showFileReview && (
            <PanelSection title="Review deliverables" icon={<FileText className="size-4" />}>
              <FileReviewPanel taskId={task.id} deliverables={fileReviewDeliverables} initialReviews={fileReviewState} />
            </PanelSection>
          )}
          {/* Remote storage outputs (S3/S3-compatible) — RemoteFilesPanel renders its own heading. */}
          {remoteManifest && remoteManifest.files.length > 0 && (
            <div className="min-w-0"><RemoteFilesPanel taskId={task.id} /></div>
          )}
        </PanelStack>
      ),
    });
  }
  if (approvalRequests.length > 0) {
    tabs.push({
      id: "approvals",
      label: "Approvals",
      icon: <ShieldCheck />,
      attention: approvalsNeedUser,
      count: approvalsNeedUser ? approvalRequests.filter((r) => r.status === "pending").length : undefined,
      content: <TaskApprovalsPanel requests={approvalRequests} taskAwaiting={task.status === "awaiting_approval"} />,
    });
  }
  if (toolRequest) {
    tabs.push({
      id: "tools",
      label: "Tool request",
      icon: <Package />,
      attention: toolRequestNeedsUser,
      // Keyed by request: a later request from the same task gets a fresh card (buttons, note).
      content: <ToolRequestCard key={toolRequest.requestedAt} taskId={task.id} initial={toolRequest} />,
    });
  }
  if (showTeamTab) {
    tabs.push({
      id: "team",
      label: "Team",
      icon: <Users />,
      count: team!.members.length,
      attention: teamNeedsUser,
      content: (
        <TeamProgressTracker
          taskId={task.id}
          initialStatus={task.status}
          initialProgress={parseTeamProgress(task.teamProgress)}
          initialRoster={team!.members}
          model={modelLabel}
          providerType={displayProvider?.type ?? task.provider ?? null}
          customPricing={parseCustomPricing(displayProvider?.customPricing)}
        />
      ),
    });
  }
  if (showActivityTab) {
    tabs.push({
      id: "activity",
      label: "Activity",
      icon: <ScrollText />,
      errorCount: errorLogCount,
      content: <LogViewer taskId={task.id} initialStatus={task.status} />,
    });
  }
  if (task.isRecurringTemplate) {
    tabs.push({
      id: "instances",
      label: "Instances",
      icon: <Repeat />,
      count: instances.length,
      content: instances.length > 0 ? (
        <div className="flex flex-col gap-1 -mx-2">
          {instances.map((inst: { id: string; createdAt: Date; status: string }) => (
            <Link key={inst.id} href={`/tasks/${inst.id}`} className="flex items-center justify-between rounded-md px-2 py-2 hover:bg-muted text-sm transition-colors">
              <span className="text-muted-foreground">{new Date(inst.createdAt).toLocaleString()}</span>
              <StatusBadge status={inst.status as TaskStatus} />
            </Link>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No instances yet. The worker will spawn one when the cron schedule fires.</p>
      ),
    });
  }
  tabs.push({
    id: "prompt",
    label: promptLabel,
    icon: <FileText />,
    content: (
      <PanelStack>
        <MarkdownContent content={task.description} />
        {task.context && (
          <PanelSection title="Context">
            <MarkdownContent content={task.context} />
          </PanelSection>
        )}
        {reviewOnly && typedTask.notes && (
          <PanelSection title="Notes" icon={<StickyNote className="size-4" />}>
            <p className="text-muted-foreground whitespace-pre-wrap break-words text-sm">{typedTask.notes}</p>
          </PanelSection>
        )}
        {attachments.length > 0 && (
          <PanelSection title="Attachments">
            <div className="flex flex-wrap gap-3">
              {attachments.map((att) => (
                <div key={att.id} className="flex flex-col items-center gap-1">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`/api/attachments/${att.id}.${att.name.split(".").pop()}`}
                    alt={att.name}
                    className="w-24 h-24 object-cover rounded-lg border border-border"
                  />
                  <span className="text-xs text-muted-foreground truncate max-w-24">{att.name}</span>
                </div>
              ))}
            </div>
          </PanelSection>
        )}
        {typedTask.systemPrompt && (
          <PanelSection title="Custom system prompt">
            <pre className="text-xs text-muted-foreground whitespace-pre-wrap font-mono bg-muted/50 rounded-md px-3 py-2 max-h-40 overflow-y-auto">{typedTask.systemPrompt}</pre>
          </PanelSection>
        )}
      </PanelStack>
    ),
  });
  if (showTerminal) {
    tabs.push({
      id: "terminal",
      label: "Terminal",
      icon: <SquareTerminal />,
      content: <TaskExec taskId={task.id} repos={task.repos.map((r: { alias: string }) => ({ alias: r.alias }))} />,
    });
  }
  if (task.isRecurringTemplate) {
    tabs.push({
      id: "options",
      label: "Advanced options",
      icon: <Settings2 />,
      content: <RecurringAdvancedOptions taskId={task.id} isHailMary={task.isHailMary ?? false} />,
    });
  }

  // Which tab opens first: whatever needs the user, else the most useful view for the
  // task's state (live activity while it runs or after it failed, the result once it's
  // done, the prompt while it waits to start).
  const defaultTab =
    approvalsNeedUser ? "approvals"
    : toolRequestNeedsUser ? "tools"
    : teamNeedsUser ? "team"
    : showFileReview ? "deliverables"
    : reviewOnly ? "prompt"
    : task.isRecurringTemplate ? (instances.length > 0 ? "instances" : "prompt")
    : isLogsOpen ? "activity"
    : isResultOpen ? "result"
    : task.status === "failed" && showResultTab ? "result"
    : "prompt";

  return (
    <div className="w-full">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <header className="mb-6">
        <BackLink href={backHref} label={backHref === "/tasks/kanban" ? "← Board" : "← Tasks"} />
        <div className="flex items-start gap-3">
          {task.isRecurringTemplate && <Repeat className="size-5 text-sky-400 mt-1.5 shrink-0" />}
          <h1 className="text-2xl font-bold leading-tight min-w-0 flex-1 break-words">{task.title}</h1>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
          {!task.isRecurringTemplate && (
            <span className="flex items-center gap-1.5">
              {reviewOnly ? (
                <span
                  title="Review-only ticket: a reminder to review work done elsewhere. It never runs an agent."
                  className="inline-flex items-center gap-1 text-xs bg-sky-500/10 text-sky-400 px-1.5 py-0.5 rounded-full border border-sky-500/20"
                >
                  <Eye className="size-3" />
                  Review only · {task.reviewStatus === "done" ? "Done" : "In Review"}
                </span>
              ) : (
                <StatusBadge status={getDisplayStatus({ status: task.status, isEnabled: task.isEnabled ?? true, toolRequest: task.toolRequest }) as TaskStatus} />
              )}
              <PriorityBadge priority={typedTask.priority} />
              {typedTask.hasConflict && (
                <span
                  title={typedTask.conflictMessage || "Merge conflict detected while syncing this branch"}
                  className="inline-flex items-center gap-1 text-xs bg-destructive/10 text-destructive px-1.5 py-0.5 rounded-full border border-destructive/20"
                >
                  <AlertTriangle className="size-3" />
                  Conflict
                </span>
              )}
              {typedTask.noChanges && (
                <span
                  title="This PR merged with no code changes, so it wasn't auto-moved to Done."
                  className="inline-flex items-center gap-1 text-xs bg-muted text-muted-foreground px-1.5 py-0.5 rounded-full border border-border"
                >
                  <MinusCircle className="size-3" />
                  No changes
                </span>
              )}
            </span>
          )}
          {task.isRecurringTemplate && task.cronExpression && (
            <span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded">{task.cronExpression}</span>
          )}
          {!reviewOnly && (
            <span className="inline-flex items-center gap-1">
              <Bot className="size-3.5" />
              <span className="text-foreground/90">{team ? team.name : providerLabel}</span>
              {!team && modelLabel && <span>· {modelLabel}</span>}
            </span>
          )}
          {taskDuration !== null && taskDuration !== undefined && (
            <span className="inline-flex items-center gap-1">
              <Clock className="size-3.5" />
              {formatDuration(taskDuration)}
            </span>
          )}
          {recurringTemplate && (
            <span className="inline-flex items-center gap-1">
              <Repeat className="size-3.5" />
              <Link href={`/tasks/${recurringTemplate.id}`} className="text-sky-400 hover:underline">
                {recurringTemplate.title}
              </Link>
            </span>
          )}
        </div>

        {/* Action bar */}
        <div className="flex flex-wrap items-center gap-2 mt-4 pt-4 border-t border-border">
          {task.isRecurringTemplate && (
            <ToggleRecurringButton taskId={task.id} isEnabled={task.isEnabled ?? true} />
          )}
          {task.isRecurringTemplate && (
            <RunNowButton taskId={task.id} mode="recurring" />
          )}
          {!task.isRecurringTemplate && !task.isEnabled && task.status === "pending" && (
            <RunBacklogTaskButton taskId={task.id} />
          )}
          {!task.isRecurringTemplate && task.isEnabled && task.status === "pending" && (
            <DisableTaskButton taskId={task.id} />
          )}
          {!task.isRecurringTemplate && task.isEnabled && isScheduledInFuture && (
            <RunNowButton taskId={task.id} mode="scheduled" />
          )}
          {canStartImmediately(task) && <StartImmediatelyButton taskId={task.id} />}
          {!task.isRecurringTemplate && task.isEnabled && (task.status === "running" || task.status === "pending" || task.status === "paused" || task.status === "awaiting_approval") && (
            <KillTaskButton taskId={task.id} />
          )}
          {!task.isRecurringTemplate && task.status === "throttled" && <ResumeTaskButton taskId={task.id} />}
          {reviewOnly && <ReviewDecisionButtons taskId={task.id} reviewStatus={task.reviewStatus} />}
          {reviewColumn && <BoardColumnSelect key={reviewColumn} taskId={task.id} column={reviewColumn} />}
          {reviewOnly && reviewMeta.prUrl && (
            <a href={reviewMeta.prUrl} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <GitPullRequest className="size-4 mr-1.5" />View PR{reviewPrState?.state === "merged" ? " ✓" : ""}
            </a>
          )}
          {reviewOnly && !reviewMeta.prUrl && reviewMeta.commits.length === 1 && githubCommitUrl(reviewMeta, reviewMeta.commits[0]) && (
            <a href={githubCommitUrl(reviewMeta, reviewMeta.commits[0])!} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <ExternalLink className="size-4 mr-1.5" />View Commit
            </a>
          )}
          {!reviewOnly && !task.isRecurringTemplate && isTerminalTask && (
            <div className="relative">
              <RetryTaskButton
                taskId={task.id}
                currentProviderId={task.aiProviderId}
                description={task.description}
                context={task.context ?? null}
              />
            </div>
          )}
          {(task.isRecurringTemplate || task.status === "pending" || reviewOnly) && (
            <Link href={`/tasks/${task.id}/edit`} className={buttonVariants({ variant: "secondary", size: "sm" })}>
              <Pencil className="size-4 mr-1.5" />Edit
            </Link>
          )}
          {!task.isRecurringTemplate && task.status === "throttled" && (
            <EditThrottledButton taskId={task.id} />
          )}
          {prUrlEntries.map(([alias, pr]) => (
            <a key={alias} href={pr.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <GitPullRequest className="size-4 mr-1.5" />View PR{prUrlEntries.length > 1 ? ` (${alias})` : ""}{pr.merged ? " ✓" : ""}
            </a>
          ))}
          {prUrlEntries.length === 0 && task.prUrl && (
            <a href={task.prUrl} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <GitPullRequest className="size-4 mr-1.5" />View PR
            </a>
          )}
          {/* Direct-push tasks (no PR) still produce a commit — offer the same kind of
              quick-jump button "View PR" gives, pointed at the commit instead. */}
          {directCommitEntries.map((e: { alias: string; href: string }) => (
            <a key={e.alias} href={e.href} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <ExternalLink className="size-4 mr-1.5" />View Commit{directCommitEntries.length > 1 ? ` (${e.alias})` : ""}
            </a>
          ))}
          {!task.isRecurringTemplate && isFileBasedOutput(task.outputType) && task.status === "completed" && (
            <Link
              href={getTaskFilesHref(task.files)}
              className={buttonVariants({ variant: "secondary", size: "sm" })}
            >
              <FolderOpen className="size-4 mr-1.5" />View files
            </Link>
          )}
          {showImplementDesign && <ImplementDesignButton taskId={task.id} />}
          <div className="ml-auto flex items-center gap-2">
            {/* Actions dropdown: Verify Completion + Export (terminal tasks only), plus
                secondary navigation actions (Duplicate, Browse workspace) that don't need
                to live in the primary button row. */}
            <TaskActionsDropdown
              taskId={task.id}
              taskStatus={task.status}
              isTerminalTask={isTerminalTask && !reviewOnly}
              isRecurringTemplate={task.isRecurringTemplate}
              outputType={task.outputType}
              title={task.title}
              description={task.description}
              context={task.context ?? null}
              notes={typedTask.notes ?? null}
              labels={typedTask.labels ?? null}
              prSummary={changesSummary}
              prUrl={task.prUrl ?? null}
              branchName={task.branchName ?? null}
              createdAt={new Date(task.createdAt).toISOString()}
              inputTokens={task.inputTokens ?? null}
              outputTokens={task.outputTokens ?? null}
              cacheReadTokens={task.cacheReadTokens ?? null}
              cacheCreationTokens={task.cacheCreationTokens ?? null}
              estimatedCost={task.estimatedCost ?? null}
              providerName={displayProvider?.name ?? task.provider ?? null}
              model={modelLabel}
              repos={task.repos.map((r: { alias: string; url: string }) => ({ alias: r.alias, url: r.url }))}
              lastAiMessage={lastAiMessage ?? null}
            />
            <DeleteTaskButton taskId={task.id} />
          </div>
        </div>
      </header>

      {/* The sidebar track scales with the page (≈ a quarter of it, 17–24rem) instead of
          being pinned at 20rem, so the cards keep up as the window grows and give the
          main column room back as it shrinks. Below lg it stacks under the main column. */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_clamp(17rem,26%,24rem)] items-start">
        {/* ── Main column: status banners, then the tabbed task content ───── */}
        <main className="flex flex-col gap-4 min-w-0">
          {isScheduledInFuture && (
            <Banner tone="info" icon={<CalendarClock className="size-4" />}>
              Scheduled for {new Date(task.scheduledFor!).toLocaleString(undefined, { timeZoneName: "short" })}
              {" "}({relativeTime(new Date(task.scheduledFor!))})
            </Banner>
          )}
          {typedTask.hasConflict && (
            <Banner tone="danger" icon={<AlertTriangle className="size-4" />}>
              Merge conflict detected{typedTask.conflictMessage ? `: ${typedTask.conflictMessage}` : " while syncing this branch"}
            </Banner>
          )}
          {!task.prUrl && task.prError && (
            <Banner tone="warning" icon={<AlertTriangle className="size-4" />}>
              PR creation failed: {task.prError}
            </Banner>
          )}
          {openFlag && (
            <Banner tone={openFlag.level === "urgent" ? "danger" : "warning"} icon={<Flag className="size-4" />}>
              <strong>{openFlag.level === "urgent" ? "Urgent: " : "Flagged for your attention: "}</strong>
              {openFlag.reason}
              {openFlag.count > 1 ? ` (raised by ${openFlag.count} runs)` : ""}
              {" "}<Link href="/inbox" className="underline">Deal with it in the Inbox</Link>
            </Banner>
          )}
          {task.status === "no_changes" && (
            <Banner tone="muted" icon={<CheckCircle2 className="size-4" />}>
              No code changes were made, nothing to commit or open a PR for.
            </Banner>
          )}

          {waitingReason && (
            <Banner tone="warning" icon={<AlertTriangle className="size-4" />}>
              {waitingReason}
            </Banner>
          )}

          <TaskDetailTabs taskId={task.id} tabs={tabs} defaultTab={defaultTab} />

          {/* Prompt composer — outside the tabs so it's always reachable whichever tab is
              open, and sticks to the bottom of the viewport while scrolling. */}
          {showComposer && (
            <div className="sticky bottom-4 z-20">
              <TaskComposer
                taskId={task.id}
                status={task.status}
                teamMembers={team?.members.map((m: { id: string; name: string }) => ({ id: m.id, name: m.name })) ?? []}
                runSettings={{ aiProviderId: task.aiProviderId ?? null, useSmartProvider: !!task.useSmartProvider, model: task.model ?? null, effort: task.effort ?? null }}
              />
            </div>
          )}
        </main>

        {/* ── Sidebar: metadata ───────────────────────────────────────────── */}
        {/* Stacked (below lg) the cards tile two-up instead of stretching full width. */}
        <aside className="grid gap-4 min-w-0 items-start sm:grid-cols-2 lg:flex lg:flex-col lg:items-stretch">
          {reviewOnly && (
            <SidebarCard title="To review" icon={<Eye className="size-4" />}>
              <ReviewMetadataDetails meta={reviewMeta} prState={reviewPrState} />
            </SidebarCard>
          )}

          {/* Token usage + retry/resume info */}
          {!reviewOnly && !task.isRecurringTemplate && (
            task.inputTokens != null ||
            task.outputTokens != null ||
            task.status === "running" ||
            task.retryCount > 0 ||
            task.reviewIterationCount > 0 ||
            (task.status === "throttled" && task.nextRetryAt)
          ) && (
            <LiveTokenUsage
              taskId={task.id}
              inputTokens={task.inputTokens ?? null}
              outputTokens={task.outputTokens ?? null}
              cacheReadTokens={task.cacheReadTokens ?? null}
              cacheCreationTokens={task.cacheCreationTokens ?? null}
              estimatedCost={task.estimatedCost ?? null}
              status={task.status}
              provider={task.provider}
              model={task.model ?? null}
              customPricing={parseCustomPricing(aiProvider?.customPricing)}
              costBudget={typedTask.costBudget ?? null}
              tokenBudget={typedTask.tokenBudget ?? null}
              startedAt={taskStartedAt}
              retryCount={task.retryCount}
              reviewIterationCount={task.reviewIterationCount}
              nextRetryAt={task.nextRetryAt ? new Date(task.nextRetryAt).toISOString() : null}
            />
          )}

          {/* Repo memory overhead: lessons injected into the prompt + background extraction. */}
          {(() => {
            const mem = taskMemoryStats(task);
            if (!mem || (mem.injectedTokens === 0 && !mem.extraction)) return null;
            return (
              <SidebarCard title="Repo memory" icon={<Brain className="size-4" />}>
                <DetailRow label="Lessons injected">
                  {mem.injectedLessonIds.length} (~{formatTokens(mem.injectedTokens)} tokens)
                </DetailRow>
                {mem.extraction && (
                  <DetailRow label="Lesson extraction">
                    {formatTokens(mem.extraction.inputTokens + mem.extraction.outputTokens)} tokens
                    {mem.extraction.estimatedCostUsd != null && ` · ${formatCost(mem.extraction.estimatedCostUsd)}`}
                  </DetailRow>
                )}
              </SidebarCard>
            );
          })()}

          {/* User preference overhead: the style section injected into the prompt + background extraction. */}
          {(() => {
            const pref = taskPreferenceStats(task);
            if (!pref || (pref.injectedTokens === 0 && !pref.extraction)) return null;
            return (
              <SidebarCard title="Your preferences" icon={<SlidersHorizontal className="size-4" />}>
                <DetailRow label="Preferences injected">
                  {pref.injectedPreferenceIds.length} (~{formatTokens(pref.injectedTokens)} tokens)
                </DetailRow>
                {pref.extraction && (
                  <DetailRow label="Preference extraction">
                    {formatTokens(pref.extraction.inputTokens + pref.extraction.outputTokens)} tokens
                    {pref.extraction.estimatedCostUsd != null && ` · ${formatCost(pref.extraction.estimatedCostUsd)}`}
                  </DetailRow>
                )}
                <Link href="/settings/preferences" className="text-xs text-sky-400 hover:underline">Manage preferences</Link>
              </SidebarCard>
            );
          })()}

          {task.isRecurringTemplate && (
            <SidebarCard title="Schedule" icon={<CalendarClock className="size-4" />}>
              {task.cronExpression && (
                <DetailRow label="Cron"><code className="text-xs bg-muted px-1.5 py-0.5 rounded">{task.cronExpression}</code></DetailRow>
              )}
              <DetailRow label="Runs">
                {formatRunUsage(task)}
                {task.maxRuns == null && <span className="text-muted-foreground"> (unlimited)</span>}
              </DetailRow>
              {runLimitReached && (
                <p className="text-xs text-amber-400">Limit reached, no further runs will be scheduled.</p>
              )}
              {nextRuns.length > 0 && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Next runs</p>
                  <ul className="flex flex-col gap-0.5">
                    {nextRuns.map((d, i) => (
                      <li key={i} className="text-xs text-sky-400 tabular-nums">
                        {d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: true })}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </SidebarCard>
          )}

          <SidebarCard title="Details" icon={<Info className="size-4" />}>
            {!reviewOnly && <DetailRow label="Provider">
              {providerLabel}
              {displayProvider && !aiProvider && <span className="text-muted-foreground"> (default)</span>}
              {!displayProvider && isSmartPick && <span className="text-muted-foreground"> (resolved at run time)</span>}
              {willBeSubstituted && (
                <span className="block text-xs text-muted-foreground">
                  replacing &ldquo;{aiProvider?.name}&rdquo;, which is disabled
                </span>
              )}
            </DetailRow>}
            {!reviewOnly && modelLabel && <DetailRow label="Model"><span className="font-mono text-xs">{modelLabel}</span></DetailRow>}
            {!reviewOnly && !team && effortLabel && <DetailRow label="Effort"><span className="font-mono text-xs">{effortLabel}</span></DetailRow>}
            {!reviewOnly && task.outputType && task.outputType !== "repository" && (
              <DetailRow label="Output">
                {isResultOutput(task.outputType) ? "Result only" : task.outputType === "design" ? "Design" : "File(s)"}
              </DetailRow>
            )}
            {!reviewOnly && workloadLabel && (
              <DetailRow label="Workload">
                {workloadLabel}
                {Object.keys(workloadOptions).length > 0 && (
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {workloadPlugin.fields
                      .map((f) => {
                        const v = workloadOptions[f.key];
                        if (v === undefined) return null;
                        const text = Array.isArray(v)
                          ? v.map((x) => f.type === "multiselect" ? (f.options.find((o) => o.value === x)?.label ?? x) : x).join(", ")
                          : f.type === "select"
                          ? (f.options.find((o) => o.value === v)?.label ?? String(v))
                          : String(v);
                        return text ? `${f.label}: ${text}` : null;
                      })
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </DetailRow>
            )}
            {team && (
              <DetailRow label="Team">
                <Link href="/teams" className="hover:underline">{team.name}</Link>
                <span className="block text-xs text-muted-foreground">
                  {team.members.map((m: { name: string }) => m.name).join(" → ") || "no members"}
                </span>
              </DetailRow>
            )}
            {taskDuration !== null && taskDuration !== undefined && (
              <DetailRow label="Duration">{formatDuration(taskDuration)}</DetailRow>
            )}
            <DetailRow label="Created"><LocalDateTime iso={new Date(task.createdAt).toISOString()} /></DetailRow>
            {typedTask.costBudget != null && (
              <DetailRow label="Cost budget"><span className="font-mono">${typedTask.costBudget.toFixed(2)}</span></DetailRow>
            )}
            {labelList.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {labelList.map((label) => (
                  <span key={label} className="inline-flex items-center gap-1 text-xs bg-primary/10 text-primary/80 px-2 py-0.5 rounded-full border border-primary/20">
                    <Tag className="size-3 shrink-0" />
                    {label}
                  </span>
                ))}
              </div>
            )}
          </SidebarCard>

          {showOutputViewer && (
            <TaskOutputViewer taskId={task.id} status={task.status} initial={outputViewerListing} />
          )}

          {(storageSpec.inputs.length > 0 || storageSpec.output.mode !== "local") && (
            <SidebarCard title="Storage" icon={<Database className="size-4" />}>
              {storageSpec.inputs.map((input, i) => {
                const label = storageSpec.inputs.length > 1 ? `Input ${i + 1}` : "Input";
                if (isLocalInput(input)) {
                  return (
                    <DetailRow key={i} label={label}>
                      Uploaded files
                      <span className="block text-xs text-muted-foreground">
                        {input.local.map((f) => f.name).join(", ")}
                      </span>
                    </DetailRow>
                  );
                }
                const conn = storageConnectionById.get(input.connectionId);
                return (
                  <DetailRow key={i} label={label}>
                    {conn ? `${conn.name} (${conn.bucket})` : input.connectionId}
                    <span className="block text-xs text-muted-foreground">
                      {input.prefix ? `prefix: ${input.prefix}` : `${input.keys?.length ?? 0} key(s)`}
                    </span>
                  </DetailRow>
                );
              })}
              {storageSpec.output.mode !== "local" && (
                <DetailRow label="Output">
                  {(() => {
                    const conn = storageConnectionById.get(storageSpec.output.connectionId ?? "");
                    return conn ? `${conn.name} (${conn.bucket})` : storageSpec.output.connectionId;
                  })()}
                  <span className="block text-xs text-muted-foreground">
                    {storageSpec.output.mode === "both" ? "remote + local" : "remote only"}
                    {storageSpec.output.prefix ? ` · ${storageSpec.output.prefix}` : ""}
                  </span>
                </DetailRow>
              )}
            </SidebarCard>
          )}

          {(sourceTask || implementedTasks.length > 0) && (
            <SidebarCard title="Design hand-off" icon={<Clapperboard className="size-4" />}>
              {sourceTask && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Implemented from</p>
                  <Link href={`/tasks/${sourceTask.id}`} className="flex items-center justify-between gap-2 text-sm hover:underline">
                    <span className="truncate">{sourceTask.title}</span>
                    <span className="text-xs capitalize text-muted-foreground shrink-0">{sourceTask.status}</span>
                  </Link>
                </div>
              )}
              {implementedTasks.length > 0 && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Implemented as</p>
                  <ul className="flex flex-col gap-1">
                    {implementedTasks.map((t: { id: string; title: string; status: string }) => (
                      <li key={t.id}>
                        <Link href={`/tasks/${t.id}`} className="flex items-center justify-between gap-2 text-sm hover:underline">
                          <span className="truncate">{t.title}</span>
                          <span className="text-xs capitalize text-muted-foreground shrink-0">{t.status}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </SidebarCard>
          )}

          {task.repos.length > 0 && (
            <SidebarCard title={task.repos.length > 1 ? "Repositories" : "Repository"} icon={<GitBranch className="size-4" />}>
              <ul className="flex flex-col gap-2">
                {task.repos.map((r: { id: string; alias: string; url: string; branch?: string | null }) => (
                  <li key={r.id} className="text-sm min-w-0">
                    <span className="bg-muted px-1.5 py-0.5 rounded font-mono text-xs">{r.alias}</span>
                    <span className="block text-xs text-muted-foreground break-all mt-1">{r.url}</span>
                    {r.branch && (
                      <span className="block text-xs text-muted-foreground mt-0.5">
                        base: <code className="bg-muted px-1 rounded">{r.branch}</code>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {task.repos.some((r: { url: string }) => r.url) && (
                <DetailRow label="On finish">
                  {isReadOnlyOutput(task.outputType)
                    ? isResultOutput(task.outputType)
                      ? "Read-only context, result shown above"
                      : "Read-only context, no commits"
                    : task.pushToMain
                    ? <>Push to <code className="text-xs bg-muted px-1 rounded">{gitDefaultBaseBranch}</code></>
                    : task.createPR
                    ? "Open a PR"
                    : task.targetBranch
                    ? <>Push to <code className="text-xs bg-muted px-1 rounded">{task.targetBranch}</code></>
                    : "Push to agent branch"}
                </DetailRow>
              )}
              {task.repos.some((r: { alias: string }) => commitShaMap[r.alias]) && (
                <DetailRow label={task.repos.filter((r: { alias: string }) => commitShaMap[r.alias]).length > 1 ? "Commits" : "Commit"}>
                  <span className="flex flex-col gap-0.5">
                    {task.repos.map((r: { id: string; alias: string; url: string }) => {
                      const sha = commitShaMap[r.alias];
                      if (!sha) return null;
                      const commitHref = getCommitUrl(r.url, sha);
                      const shortSha = sha.slice(0, 7);
                      return (
                        <span key={r.id} className="flex items-center gap-1 min-w-0">
                          <GitCommitHorizontal className="size-3.5 text-muted-foreground shrink-0" />
                          {commitHref ? (
                            <a href={commitHref} target="_blank" rel="noopener noreferrer" className="font-mono text-xs text-blue-400 hover:underline" title={sha}>
                              {shortSha}
                            </a>
                          ) : (
                            <code className="font-mono text-xs bg-muted px-1 rounded" title={sha}>{shortSha}</code>
                          )}
                          {task.repos.length > 1 && (
                            <span className="text-xs text-muted-foreground truncate">({r.alias})</span>
                          )}
                          <CopyButton text={sha} label="Copy commit ID" successMessage="Copied commit ID" />
                        </span>
                      );
                    })}
                  </span>
                </DetailRow>
              )}
              {task.branchName && (
                <div className="flex flex-col gap-1.5 pt-2 border-t border-border">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <GitBranch className="size-3.5 text-muted-foreground shrink-0" />
                    <code className="bg-muted px-1.5 py-0.5 rounded text-xs truncate touch:whitespace-normal touch:break-all min-w-0" title={task.branchName}>{task.branchName}</code>
                    <CopyButton text={getCheckoutCommand(task.branchName)} label="Copy checkout command" successMessage="Copied checkout command" />
                  </div>
                  {task.repos.map((r: { id: string; alias: string; url: string }) => {
                    const branchHref = getBranchUrl(r.url, task.branchName!);
                    const compareHref = getCompareUrl(r.url, task.branchName!);
                    if (!branchHref && !compareHref) return null;
                    const suffix = task.repos.length > 1 ? ` (${r.alias})` : "";
                    return (
                      <div key={r.id} className="flex flex-wrap gap-x-3 gap-y-1 items-center">
                        {!prUrlsMap[r.alias] && !task.prUrl && branchHref && (
                          <a href={branchHref} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-400 hover:underline">
                            View branch{suffix}
                          </a>
                        )}
                        {compareHref && (
                          <a href={compareHref} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-400 hover:underline">
                            View diff{suffix}
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </SidebarCard>
          )}

          {(typedTask.dependsOn || (typedTask.dependents?.length ?? 0) > 0) && (
            <SidebarCard title="Dependencies" icon={<PlayCircle className="size-4" />}>
              {typedTask.dependsOn && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Waits for</p>
                  <Link href={`/tasks/${typedTask.dependsOn.id}`} className="flex items-center justify-between gap-2 text-sm hover:underline">
                    <span className="truncate">{typedTask.dependsOn.title}</span>
                    <span className={`text-xs capitalize shrink-0 ${typedTask.dependsOn.status === "completed" ? "text-green-400" : "text-yellow-400"}`}>
                      {typedTask.dependsOn.status}
                    </span>
                  </Link>
                </div>
              )}
              {(typedTask.dependents?.length ?? 0) > 0 && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Triggers on completion</p>
                  <ul className="flex flex-col gap-1">
                    {typedTask.dependents!.map((d: { id: string; title: string; status: string }) => (
                      <li key={d.id}>
                        <Link href={`/tasks/${d.id}`} className="flex items-center justify-between gap-2 text-sm hover:underline">
                          <span className="truncate">{d.title}</span>
                          <span className="text-xs capitalize text-muted-foreground shrink-0">{d.status}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </SidebarCard>
          )}

          {(task.parentTask || task.allowSubtasks || task.subtasks.length > 0) && (
            <SidebarCard title="Subtasks" icon={<ListTree className="size-4" />}>
              {task.parentTask && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Created by</p>
                  <Link href={`/tasks/${task.parentTask.id}`} className="flex items-center justify-between gap-2 text-sm hover:underline">
                    <span className="truncate">{task.parentTask.title}</span>
                    <span className="text-xs capitalize text-muted-foreground shrink-0">{task.parentTask.status}</span>
                  </Link>
                </div>
              )}
              {task.subtasks.length > 0 ? (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Created {task.subtasks.length} subtask{task.subtasks.length === 1 ? "" : "s"}</p>
                  <ul className="flex flex-col gap-1">
                    {task.subtasks.map((st: { id: string; title: string; status: string }) => (
                      <li key={st.id}>
                        <Link href={`/tasks/${st.id}`} className="flex items-center justify-between gap-2 text-sm hover:underline">
                          <span className="truncate">{st.title}</span>
                          <span className={`text-xs capitalize shrink-0 ${st.status === "completed" ? "text-green-400" : "text-muted-foreground"}`}>{st.status}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : task.allowSubtasks && (
                <p className="text-xs text-muted-foreground">
                  The agent may create subtasks. They&apos;ll be listed here once this task finishes.
                </p>
              )}
            </SidebarCard>
          )}
        </aside>
      </div>
    </div>
  );
}

/** Stacks a tab panel's sections, with a divider between each one that renders. */
function PanelStack({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-col min-w-0 divide-y divide-border [&>*]:py-5 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
      {children}
    </div>
  );
}

/** A titled section inside a tab panel (no card of its own — the tab panel is the card). */
function PanelSection({
  title,
  icon,
  action,
  children,
}: {
  title: string;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="min-w-0">
      <div className="flex items-center gap-2 mb-2">
        {icon && <span className="text-muted-foreground shrink-0">{icon}</span>}
        <h3 className="text-sm font-semibold min-w-0 break-words">{title}</h3>
        {action && <span className="ml-auto flex items-center">{action}</span>}
      </div>
      {children}
    </section>
  );
}

function SidebarCard({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-border bg-card text-card-foreground shadow-sm">
      <h2 className="flex items-center gap-2 px-4 pt-3.5 pb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {icon}
        {title}
      </h2>
      <div className="px-4 pb-4 flex flex-col gap-2.5">{children}</div>
    </section>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

const BANNER_TONES = {
  info: "border-sky-500/30 bg-sky-500/5 text-sky-400",
  warning: "border-amber-500/30 bg-amber-500/5 text-amber-500",
  danger: "border-destructive/30 bg-destructive/5 text-destructive",
  muted: "border-border bg-muted/40 text-muted-foreground",
} as const;

function Banner({ tone, icon, children }: { tone: keyof typeof BANNER_TONES; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className={`flex items-start gap-2 rounded-lg border px-4 py-3 text-sm ${BANNER_TONES[tone]}`}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

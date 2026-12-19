// GitHub issues → tasks (Settings → Integrations → GitHub → "Issues → tasks").
//
// Polling piggybacks on the Git host integration poll (pr-review-runtime.ts calls
// pollIssueTasks() for each watched repository when the capability is on): every open issue
// carrying the configured label that has no task yet gets one — a coding task on the
// repository that opens a pull request — and, optionally, a "picked up" comment. The worker
// adds "Closes #N" to that pull request's body (issueForTask() in pr-review-store.ts).
//
// Reporting back runs on every worker tick (reportIssueTaskOutcomes()): once an issue's task
// ends, a comment with the pull request (or why there isn't one) and the agent's summary is
// posted on the issue. The outcome is recorded on the track, so it's posted once; retrying
// the task posts again only if it ends differently. Pure rules live in issue-tasks.ts.
import { prisma } from "@/lib/db";
import { createGitHubPRComment, parseRepoPath } from "./pr-creator";
import { httpFetch } from "./http-fetch";
import { getAppHost } from "./notifications";
import { createTaskFromInput } from "./task-actions";
import { hostIntegrationToken } from "./pr-review-store";
import {
  buildIssueOutcomeComment,
  buildIssuePickupComment,
  buildIssueTaskContext,
  buildIssueTaskDescription,
  issueOutcome,
  issueOutcomeKey,
  issueTaskTitle,
  parseGitHubIssues,
  planIssueTasks,
  summaryForIssue,
  taskLink,
  type IssueTaskConfig,
  type OpenIssue,
} from "./issue-tasks";

/** Only the GitHub integration has this capability. */
export const ISSUE_TASK_INTEGRATION_ID = "github";
const MAX_PAGES = 3;
/** A failed report is retried after this long. */
const REPORT_RETRY_MS = 10 * 60_000;

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

async function listLabelledIssues(repoUrl: string, label: string, token: string): Promise<OpenIssue[]> {
  const repoPath = parseRepoPath(repoUrl);
  const out: OpenIssue[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await httpFetch(
      `https://api.github.com/repos/${repoPath}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } },
    );
    if (!res.ok) throw new Error(`GitHub issue list failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as unknown[];
    out.push(...parseGitHubIssues(body));
    if (!Array.isArray(body) || body.length < 100) break;
  }
  return out;
}

/**
 * One repository's issues: queue a task for every labelled open issue that has none yet.
 * Throws on API errors (the poll shows them on the integration's card); a problem with one
 * issue is returned instead so the others still go ahead.
 */
export async function pollIssueTasks(opts: {
  integrationId: string;
  config: IssueTaskConfig;
  repoUrl: string;
  token: string;
  ownerUserId?: string;
}): Promise<string[]> {
  const { integrationId, config, repoUrl, token } = opts;
  const open = await listLabelledIssues(repoUrl, config.issueLabel, token);
  const tracked = await prisma.issueTaskTrack.findMany({ where: { integrationId, repoUrl }, select: { issueNumber: true } });
  const todo = planIssueTasks(open, tracked.map((t: { issueNumber: number }) => t.issueNumber), { label: config.issueLabel });
  if (todo.length === 0) return [];

  const owner = opts.ownerUserId
    ? await prisma.user.findUnique({ where: { id: opts.ownerUserId }, select: { id: true } })
    : null;
  const appHost = config.issuePickupComment ? await getAppHost(prisma).catch(() => null) : null;
  const errors: string[] = [];

  for (const issue of todo) {
    // Reserve the issue first: the unique key means it can never get two tasks.
    let trackId: string;
    try {
      const track = await prisma.issueTaskTrack.create({
        data: { integrationId, repoUrl, issueNumber: issue.number, issueUrl: issue.url, title: issue.title },
      });
      trackId = track.id;
    } catch {
      continue; // already tracked (another poll got there first)
    }

    const created = await createTaskFromInput({
      createdByUserId: owner?.id ?? null,
      title: issueTaskTitle(issue),
      description: buildIssueTaskDescription(issue, repoUrl),
      context: buildIssueTaskContext(issue, config.issueInstructions),
      repos: [{ url: repoUrl }],
      workload: "coding",
      outputType: "repository",
      createPR: true,
      pushToMain: false,
      labels: ["github-issue"],
    });
    if (!created.ok) {
      // Free the issue so the next poll tries again once the problem is fixed.
      await prisma.issueTaskTrack.delete({ where: { id: trackId } }).catch(() => {});
      errors.push(`${repoUrl} issue #${issue.number}: ${created.message}`);
      continue;
    }
    const taskId = created.value.id;
    await prisma.issueTaskTrack.update({ where: { id: trackId }, data: { taskId } });

    if (config.issuePickupComment) {
      try {
        await createGitHubPRComment({ repoUrl, number: issue.number, token, body: buildIssuePickupComment({ taskUrl: taskLink(appHost, taskId) }) });
      } catch (err) {
        await prisma.issueTaskTrack.update({ where: { id: trackId }, data: { lastError: `Couldn't comment on the issue: ${errorText(err)}` } });
      }
    }
  }
  return errors;
}

/**
 * Comment on every issue whose task has ended since its outcome was last reported: the pull
 * request it opened, or that it finished without changes, failed or was cancelled.
 */
export async function reportIssueTaskOutcomes(now = new Date()): Promise<void> {
  const tracks = await prisma.issueTaskTrack.findMany({
    where: { taskId: { not: null }, integration: { isEnabled: true } },
    include: { integration: { select: { config: true } } },
  });
  if (tracks.length === 0) return;
  const tasks = await prisma.task.findMany({
    where: { id: { in: tracks.map((t: { taskId: string | null }) => t.taskId).filter((x: string | null): x is string => !!x) } },
    select: { id: true, status: true, prUrl: true, prUrls: true },
  });
  const taskById = new Map<string, { id: string; status: string; prUrl: string | null; prUrls: string | null }>(
    tasks.map((t: { id: string; status: string; prUrl: string | null; prUrls: string | null }) => [t.id, t]),
  );

  let appHost: string | null | undefined;
  for (const track of tracks as Array<{
    id: string; repoUrl: string; issueNumber: number; taskId: string | null; reportedState: string | null;
    lastError: string | null; updatedAt: Date; integration: { config: string | null } | null;
  }>) {
    const task = track.taskId ? taskById.get(track.taskId) : undefined;
    if (!task) continue; // the task was deleted: nothing more to report
    const outcome = issueOutcome(task);
    if (!outcome) continue;
    const key = issueOutcomeKey(outcome);
    if (key === track.reportedState) continue;
    if (track.lastError && now.getTime() - track.updatedAt.getTime() < REPORT_RETRY_MS) continue;

    // Claim the report so two workers never post the same comment.
    const claimed = await prisma.issueTaskTrack.updateMany({
      where: { id: track.id, reportedState: track.reportedState },
      data: { reportedState: key, reportedAt: now, lastError: null },
    });
    if (claimed.count !== 1) continue;

    try {
      const token = await hostIntegrationToken(track.integration?.config);
      if (!token) throw new Error("no access token (add one to the GitHub integration or in Settings → Git)");
      if (appHost === undefined) appHost = await getAppHost(prisma).catch(() => null);
      const lastMessage = await prisma.taskLog.findFirst({
        where: { taskId: task.id, level: "info" },
        orderBy: { createdAt: "desc" },
        select: { content: true },
      });
      const body = buildIssueOutcomeComment({
        outcome,
        summary: summaryForIssue(lastMessage?.content),
        taskUrl: taskLink(appHost, task.id),
      });
      await createGitHubPRComment({ repoUrl: track.repoUrl, number: track.issueNumber, token, body });
    } catch (err) {
      // Put the old state back so the report is retried after REPORT_RETRY_MS.
      await prisma.issueTaskTrack.update({
        where: { id: track.id },
        data: { reportedState: track.reportedState, lastError: `Couldn't comment on the issue: ${errorText(err)}` },
      });
      console.error(`Issue task report (${track.repoUrl}#${track.issueNumber}): ${errorText(err)}`);
    }
  }
}

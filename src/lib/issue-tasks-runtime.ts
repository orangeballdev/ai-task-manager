// GitHub issues → tasks (Settings → Integrations → GitHub → "Issues → tasks").
//
// Polling piggybacks on the Git host integration poll (pr-review-runtime.ts calls
// pollIssueTasks() for each watched repository when the capability is on): every open issue
// carrying the configured label that has no task yet gets one — a coding task on the
// repository that opens a pull request — and, optionally, a "picked up" comment. The worker
// adds "Closes #N" to that pull request's body (issueForTask() in pr-review-store.ts).
//
// On a public repository (or one whose visibility can't be read) a labelled issue must also
// pass the label-approval checks (decideIssueApproval() in issue-tasks.ts): the latest label
// event came from someone with write access, and the issue wasn't edited after it. An issue
// that fails gets one "not picked up" comment per label event (IssueLabelBlock) and is checked
// again on later polls; it is not tracked as done.
//
// Reporting back runs on every worker tick (reportIssueTaskOutcomes()): once an issue's task
// ends, a comment with the pull request (or why there isn't one) and the agent's summary is
// posted on the issue. The outcome is recorded on the track, so it's posted once; retrying
// the task posts again only if it ends differently. Pure rules live in issue-tasks.ts.
import { prisma } from "@/lib/db";
import { createGitHubPRComment, githubHeaders, parseRepoPath } from "./pr-creator";
import { httpFetch } from "./http-fetch";
import { getAppHost } from "./notifications";
import { createTaskFromInput } from "./task-actions";
import { hostIntegrationToken } from "./pr-review-store";
import {
  ISSUE_EDIT_QUERY,
  MAX_ISSUE_CHECKS_PER_POLL,
  MAX_ISSUE_TASKS_PER_POLL,
  buildIssueBlockedComment,
  buildIssueOutcomeComment,
  buildIssuePickupComment,
  buildIssueTaskContext,
  buildIssueTaskDescription,
  decideIssueApproval,
  hasWriteAccess,
  issueOutcome,
  issueOutcomeKey,
  issueTaskTitle,
  needsLabelApproval,
  outcomeReportDue,
  parseGitHubIssues,
  parseIssueEditInfo,
  parseRepoVisibility,
  planIssueTasks,
  shouldCommentOnBlock,
  summarizeIssueEvents,
  summaryForIssue,
  taskLink,
  type IssueApproval,
  type IssueTaskConfig,
  type OpenIssue,
  type RepoVisibility,
} from "./issue-tasks";

/** Only the GitHub integration has this capability. */
export const ISSUE_TASK_INTEGRATION_ID = "github";
const MAX_PAGES = 3;
/** Issue events read to find the latest label event (100 per page). */
const MAX_EVENT_PAGES = 10;
/** A failed report is retried after this long. */
const REPORT_RETRY_MS = 10 * 60_000;

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

async function githubGet(url: string, token: string): Promise<Response> {
  return httpFetch(url, { headers: githubHeaders(token) });
}

/**
 * The open issues carrying the label, most recently updated first, so that on a repository
 * with more than we read a newly labelled issue is still seen. `complete` is false then.
 */
async function listLabelledIssues(repoUrl: string, label: string, token: string): Promise<{ issues: OpenIssue[]; complete: boolean }> {
  const repoPath = parseRepoPath(repoUrl);
  const out: OpenIssue[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await githubGet(
      `https://api.github.com/repos/${repoPath}/issues?state=open&labels=${encodeURIComponent(label)}&sort=updated&direction=desc&per_page=100&page=${page}`,
      token,
    );
    if (!res.ok) throw new Error(`GitHub issue list failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as unknown[];
    out.push(...parseGitHubIssues(body));
    if (!Array.isArray(body) || body.length < 100) return { issues: out, complete: true };
  }
  return { issues: out, complete: false };
}

/** GET /repos/{owner}/{repo} → its visibility, or "unknown" (fail closed) with why. */
async function repoVisibility(repoPath: string, token: string): Promise<{ visibility: RepoVisibility; error?: string }> {
  try {
    const res = await githubGet(`https://api.github.com/repos/${repoPath}`, token);
    if (!res.ok) return { visibility: "unknown", error: `couldn't read the repository's visibility (${res.status}), so issues need a maintainer's label on unedited text` };
    const visibility = parseRepoVisibility(await res.json());
    return visibility === "unknown"
      ? { visibility, error: "GitHub didn't say whether the repository is public, so issues need a maintainer's label on unedited text" }
      : { visibility };
  } catch (err) {
    return { visibility: "unknown", error: `couldn't read the repository's visibility (${errorText(err)}), so issues need a maintainer's label on unedited text` };
  }
}

/** Everything the label-approval rules need for one issue, read from GitHub. */
class ApprovalChecker {
  /** Labeller → has write access, cached for this poll. */
  private permissions = new Map<string, boolean>();

  private repoPath: string;
  private token: string;
  private label: string;

  constructor(repoPath: string, token: string, label: string) {
    this.repoPath = repoPath;
    this.token = token;
    this.label = label;
  }

  async check(issue: OpenIssue, visibility: RepoVisibility): Promise<{ approval: IssueApproval; issue: OpenIssue; labeller: string }> {
    const { labelEvent, lastRenamedAt } = await this.events(issue.number);
    if (!labelEvent) {
      return { approval: decideIssueApproval({ visibility, labelEvent, labellerCanWrite: false, lastEditedAt: null }), issue, labeller: "" };
    }
    const labellerCanWrite = labelEvent.actor ? await this.canWrite(labelEvent.actor) : false;
    // The text the task is built from is read together with its edit time, so an edit made
    // after this point can't slip into the task.
    const edit = labellerCanWrite ? await this.editInfo(issue.number) : null;
    const approval = decideIssueApproval({
      visibility,
      labelEvent,
      labellerCanWrite,
      lastEditedAt: edit?.lastEditedAt ?? null,
      lastRenamedAt,
    });
    return {
      approval,
      issue: edit ? { ...issue, title: edit.title || issue.title, body: edit.body } : issue,
      labeller: labelEvent.actor,
    };
  }

  private async events(issueNumber: number) {
    const all: unknown[] = [];
    for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
      const res = await githubGet(`https://api.github.com/repos/${this.repoPath}/issues/${issueNumber}/events?per_page=100&page=${page}`, this.token);
      if (!res.ok) throw new Error(`GitHub issue events failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      const body = (await res.json()) as unknown;
      if (!Array.isArray(body)) break;
      all.push(...body);
      if (body.length < 100) return summarizeIssueEvents(all, this.label);
    }
    // More events than we read: a later label event may be missing, so don't trust any.
    return { labelEvent: null, lastRenamedAt: null };
  }

  private async canWrite(user: string): Promise<boolean> {
    const cached = this.permissions.get(user.toLowerCase());
    if (cached !== undefined) return cached;
    const res = await githubGet(`https://api.github.com/repos/${this.repoPath}/collaborators/${encodeURIComponent(user)}/permission`, this.token);
    let ok: boolean;
    if (res.status === 404) ok = false; // not a collaborator (or an app's bot account)
    else if (!res.ok) throw new Error(`GitHub collaborator permission failed (${res.status}; the token needs Metadata: read): ${(await res.text()).slice(0, 300)}`);
    else ok = hasWriteAccess(await res.json());
    this.permissions.set(user.toLowerCase(), ok);
    return ok;
  }

  private async editInfo(issueNumber: number) {
    const [owner, name] = this.repoPath.split("/");
    const res = await httpFetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...githubHeaders(this.token), "Content-Type": "application/json" },
      body: JSON.stringify({ query: ISSUE_EDIT_QUERY, variables: { owner, name, number: issueNumber } }),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL issue lookup failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const info = parseIssueEditInfo(await res.json());
    if (!info) throw new Error("GitHub GraphQL didn't return the issue's edit history");
    return info;
  }
}

/**
 * Record that a labelled issue wasn't approved and, once per label event, say why on the issue.
 * Returns a problem to show on the card when the comment couldn't be posted.
 */
async function noteBlockedIssue(opts: {
  integrationId: string;
  repoUrl: string;
  issue: OpenIssue;
  approval: Extract<IssueApproval, { approved: false }>;
  labeller: string;
  label: string;
  token: string;
}): Promise<string | null> {
  const { integrationId, repoUrl, issue, approval, token } = opts;
  const where = { integrationId_repoUrl_issueNumber: { integrationId, repoUrl, issueNumber: issue.number } };
  const prev = await prisma.issueLabelBlock.findUnique({ where, select: { labelEventKey: true } });
  const comment = shouldCommentOnBlock(prev?.labelEventKey, approval.key);
  await prisma.issueLabelBlock.upsert({
    where,
    create: { integrationId, repoUrl, issueNumber: issue.number, issueUrl: issue.url, title: issue.title, reason: approval.reason, labelEventKey: approval.key },
    update: { issueUrl: issue.url, title: issue.title, reason: approval.reason, labelEventKey: approval.key, ...(comment ? { lastError: null } : {}) },
  });
  if (!comment) return null;
  try {
    await createGitHubPRComment({
      repoUrl,
      number: issue.number,
      token,
      body: buildIssueBlockedComment({ reason: approval.reason, label: opts.label, labeller: opts.labeller }),
    });
    await prisma.issueLabelBlock.update({ where, data: { commentedAt: new Date() } });
    return null;
  } catch (err) {
    // Not retried: one comment per label event at most, even if this one didn't make it.
    const msg = `Couldn't comment on the issue: ${errorText(err)}`;
    await prisma.issueLabelBlock.update({ where, data: { lastError: msg } }).catch(() => {});
    return `${repoUrl} issue #${issue.number}: ${msg}`;
  }
}

/**
 * One repository's issues: queue a task for every labelled open issue that has none yet (and,
 * on a public repository, whose label a maintainer added to the current text).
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
  const { issues: open, complete } = await listLabelledIssues(repoUrl, config.issueLabel, token);
  // Forget issues that were waiting for approval but are no longer open and labelled. With a
  // partial list we can't tell, and forgetting one would repeat its "not picked up" comment.
  if (complete) {
    await prisma.issueLabelBlock.deleteMany({
      where: { integrationId, repoUrl, issueNumber: { notIn: open.map((i) => i.number) } },
    });
  }
  const tracked = await prisma.issueTaskTrack.findMany({ where: { integrationId, repoUrl }, select: { issueNumber: true } });
  // Every check of a blocked issue saves its row, so updatedAt is when it was last checked.
  const blocked = await prisma.issueLabelBlock.findMany({ where: { integrationId, repoUrl }, select: { issueNumber: true, updatedAt: true } });
  const candidates = planIssueTasks(open, tracked.map((t: { issueNumber: number }) => t.issueNumber), {
    label: config.issueLabel,
    limit: MAX_ISSUE_CHECKS_PER_POLL,
    blocked: blocked.map((b: { issueNumber: number; updatedAt: Date }) => ({ issueNumber: b.issueNumber, checkedAt: b.updatedAt })),
  });
  if (candidates.length === 0) return [];

  const errors: string[] = [];
  const repoPath = parseRepoPath(repoUrl);
  // Looked up once per repository per poll.
  const { visibility, error: visibilityError } = await repoVisibility(repoPath, token);
  if (visibilityError) errors.push(`${repoUrl}: ${visibilityError}`);
  const checker = needsLabelApproval(visibility) ? new ApprovalChecker(repoPath, token, config.issueLabel) : null;

  const owner = opts.ownerUserId
    ? await prisma.user.findUnique({ where: { id: opts.ownerUserId }, select: { id: true } })
    : null;
  const appHost = config.issuePickupComment ? await getAppHost(prisma).catch(() => null) : null;
  let created = 0;

  for (const candidate of candidates) {
    if (created >= MAX_ISSUE_TASKS_PER_POLL) break;
    let issue = candidate;
    if (checker) {
      let checked: Awaited<ReturnType<ApprovalChecker["check"]>>;
      try {
        checked = await checker.check(candidate, visibility);
      } catch (err) {
        errors.push(`${repoUrl} issue #${candidate.number}: ${errorText(err)}`);
        continue;
      }
      if (!checked.approval.approved) {
        const problem = await noteBlockedIssue({
          integrationId, repoUrl, issue: candidate, approval: checked.approval, labeller: checked.labeller, label: config.issueLabel, token,
        });
        if (problem) errors.push(problem);
        continue;
      }
      issue = checked.issue;
    }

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

    const result = await createTaskFromInput({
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
    if (!result.ok) {
      // Free the issue so the next poll tries again once the problem is fixed.
      await prisma.issueTaskTrack.delete({ where: { id: trackId } }).catch(() => {});
      errors.push(`${repoUrl} issue #${issue.number}: ${result.message}`);
      continue;
    }
    created++;
    const taskId = result.value.id;
    await prisma.issueTaskTrack.update({ where: { id: trackId }, data: { taskId } });
    await prisma.issueLabelBlock.deleteMany({ where: { integrationId, repoUrl, issueNumber: issue.number } });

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

/** When this worker last scanned for tasks to report; null until its first (full) scan. */
let lastReportScanAt: Date | null = null;
/** Overlap between scans, so a task updated while the previous scan ran isn't missed. */
const REPORT_SCAN_OVERLAP_MS = 60_000;

/**
 * Comment on every issue whose task has ended since its outcome was last reported: the pull
 * request it opened, or that it finished without changes, failed or was cancelled.
 *
 * Only tracks that may need a report are loaded: nothing reported yet, a failed report to
 * retry, or a task updated since the last scan (the first scan after start-up reads them all).
 * A task whose outcome was reported and that hasn't changed since is skipped.
 */
export async function reportIssueTaskOutcomes(now = new Date()): Promise<void> {
  const since = lastReportScanAt;
  const changedTaskIds: string[] = since
    ? (await prisma.task.findMany({
        where: { updatedAt: { gt: new Date(since.getTime() - REPORT_SCAN_OVERLAP_MS) } },
        select: { id: true },
      })).map((t: { id: string }) => t.id)
    : [];
  const tracks = await prisma.issueTaskTrack.findMany({
    where: {
      taskId: { not: null },
      integration: { isEnabled: true },
      ...(since ? { OR: [{ reportedState: null }, { lastError: { not: null } }, { taskId: { in: changedTaskIds } }] } : {}),
    },
    include: { integration: { select: { config: true } } },
  });
  lastReportScanAt = now;
  if (tracks.length === 0) return;
  const tasks = await prisma.task.findMany({
    where: { id: { in: tracks.map((t: { taskId: string | null }) => t.taskId).filter((x: string | null): x is string => !!x) } },
    select: { id: true, status: true, prUrl: true, prUrls: true, updatedAt: true },
  });
  type ReportTask = { id: string; status: string; prUrl: string | null; prUrls: string | null; updatedAt: Date };
  const taskById = new Map<string, ReportTask>(tasks.map((t: ReportTask) => [t.id, t]));

  let appHost: string | null | undefined;
  for (const track of tracks as Array<{
    id: string; repoUrl: string; issueNumber: number; taskId: string | null; reportedState: string | null;
    reportedAt: Date | null; lastError: string | null; updatedAt: Date; integration: { config: string | null } | null;
  }>) {
    const task = track.taskId ? taskById.get(track.taskId) : undefined;
    if (!task) continue; // the task was deleted: nothing more to report
    if (!outcomeReportDue(track, task)) continue;
    const outcome = issueOutcome(task);
    if (!outcome) continue;
    const key = issueOutcomeKey(outcome);
    if (key === track.reportedState) {
      // Changed but ended the way already reported: mark it checked so it isn't looked at
      // again (an earlier failed report was for an outcome that no longer applies).
      await prisma.issueTaskTrack.updateMany({ where: { id: track.id, reportedState: key }, data: { reportedAt: now, lastError: null } });
      continue;
    }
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

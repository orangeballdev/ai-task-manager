// Scheduled pull request reviews for the GitHub / GitLab / Bitbucket integrations
// (Settings → Integrations). The worker calls pollPrReviewIntegrations() from its loop;
// each enabled integration is polled on its own interval (claimed atomically on
// Integration.lastPolledAt, so several workers never poll the same host twice). A poll:
//   1. settles review tasks that finished without posting (that commit is marked failed,
//      so it isn't retried until new commits arrive);
//   2. lists each watched repo's open PRs and queues a read-only review task for every PR
//      whose head commit hasn't been reviewed (planReviews());
//   3. marks tracked PRs that are no longer open as merged (never reviewed again) or closed.
// When a review task finishes, the worker calls postPolledReview(): the agent's
// .pr-review.json becomes a summary comment plus inline comments on the diff lines.
// Pure rules live in pr-review-integrations.ts, the HTTP in pr-review-hosts.ts.
// The GitHub integration's other capability, "Issues → tasks", is polled in the same pass
// over the same repositories (issue-tasks-runtime.ts).
import fs from "fs";
import path from "path";
import { prisma } from "@/lib/db";
import { commentOnPullRequest, getPullRequestStatus, type PrHost, type PrHostProvider } from "./pr-creator";
import { forkFetchInstruction, type PullRequestInfo } from "./pr-webhook";
import { buildPolledReviewContext } from "./review-pr";
import { normalizePriority } from "./priority";
import { resolveRepoDefaults } from "./repos";
import { resolveTaskWorkload, workloadColumns } from "./task-actions";
import { getWorkspacePath } from "./workspace";
import {
  GIT_HOST_INTEGRATIONS,
  REVIEW_OUTPUT_FILE,
  anchorComments,
  buildSummaryBody,
  hostForRepo,
  isFinishedTaskStatus,
  isPollDue,
  normalizePrReviewConfig,
  parseReviewOutput,
  planReviews,
  repoAliasFromUrl,
  type GitHostIntegrationId,
  type OpenPr,
  type PrReviewIntegrationConfig,
  type ReviewComment,
  type TrackStatus,
} from "./pr-review-integrations";
import { fetchPullRequestDiff, listOpenPullRequests, postInlineComments, type PrDiff } from "./pr-review-hosts";
import { parseIntegrationConfig } from "./pr-review-store";
import { ISSUE_TASK_INTEGRATION_ID, pollIssueTasks } from "./issue-tasks-runtime";
import { normalizeIssueTaskConfig, type IssueTaskConfig } from "./issue-tasks";

const INTEGRATION_IDS = GIT_HOST_INTEGRATIONS.map((i) => i.id);

function providerOf(id: string): PrHostProvider {
  return GIT_HOST_INTEGRATIONS.find((i) => i.id === id)?.provider ?? "github";
}

async function sharedGitToken(): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key: "git_access_token" } });
  return row?.value?.trim() || null;
}

/** The token a host integration calls its API with: its own, else Settings → Git. */
export async function integrationToken(config: PrReviewIntegrationConfig): Promise<string | null> {
  return config.token || (await sharedGitToken());
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/**
 * Poll every enabled Git host integration whose interval has passed. The card's "Check
 * now" button clears lastPolledAt, so the worker picks that integration up on its next tick.
 */
export async function pollPrReviewIntegrations(now = new Date()): Promise<void> {
  const rows = await prisma.integration.findMany({ where: { id: { in: INTEGRATION_IDS }, isEnabled: true } });
  for (const row of rows) {
    const raw = parseIntegrationConfig(row.config);
    const config = normalizePrReviewConfig(raw);
    const issues = row.id === ISSUE_TASK_INTEGRATION_ID ? normalizeIssueTaskConfig(raw) : null;
    if (!config.prReview && !issues?.issueTasks) continue;
    if (config.repos.length === 0) continue;
    if (!isPollDue(row.lastPolledAt, config.pollMinutes, now)) continue;
    // Claim this poll: only the worker whose update matched the old timestamp goes ahead.
    const claimed = await prisma.integration.updateMany({
      where: { id: row.id, lastPolledAt: row.lastPolledAt ?? null },
      data: { lastPolledAt: now },
    });
    if (claimed.count !== 1) continue;
    let errors: string[];
    try {
      errors = await pollIntegration(row.id as GitHostIntegrationId, config, issues?.issueTasks ? issues : null);
    } catch (err) {
      errors = [errorText(err)];
    }
    await prisma.integration.update({
      where: { id: row.id },
      data: { lastPollError: errors.length ? errors.join("\n").slice(0, 2000) : null },
    });
    if (errors.length) console.error(`PR review poll (${row.id}): ${errors.join("; ")}`);
  }
}

/** One integration's poll. Returns the problems to show on its card (empty when all went well). */
async function pollIntegration(id: GitHostIntegrationId, config: PrReviewIntegrationConfig, issues: IssueTaskConfig | null): Promise<string[]> {
  if (config.prReview) await settleFinishedReviews(id);
  const token = await integrationToken(config);
  if (!token) return ["No access token: add one here or in Settings → Git."];
  const errors: string[] = [];
  for (const repoUrl of config.repos) {
    const resolved = hostForRepo(providerOf(id), repoUrl, config.baseUrl);
    if (!resolved.ok) {
      errors.push(resolved.error);
      continue;
    }
    if (config.prReview) {
      try {
        await pollRepo(id, config, resolved.host, repoUrl, token);
      } catch (err) {
        errors.push(`${repoUrl}: ${errorText(err)}`);
      }
    }
    if (issues) {
      try {
        errors.push(...(await pollIssueTasks({ integrationId: id, config: issues, repoUrl, token, ownerUserId: config.ownerUserId })));
      } catch (err) {
        errors.push(`${repoUrl} (issues): ${errorText(err)}`);
      }
    }
  }
  return errors;
}

/** Review tasks that ended without posting a review: mark that commit failed and free the PR. */
async function settleFinishedReviews(integrationId: string): Promise<void> {
  const pending = await prisma.prReviewTrack.findMany({
    where: { integrationId, pendingTaskId: { not: null } },
    select: { id: true, pendingTaskId: true, pendingSha: true },
  });
  if (pending.length === 0) return;
  const tasks = await prisma.task.findMany({
    where: { id: { in: pending.map((p: { pendingTaskId: string }) => p.pendingTaskId) } },
    select: { id: true, status: true },
  });
  const statusById = new Map<string, string>(tasks.map((t: { id: string; status: string }) => [t.id, t.status]));
  for (const p of pending as Array<{ id: string; pendingTaskId: string; pendingSha: string | null }>) {
    if (!isFinishedTaskStatus(statusById.get(p.pendingTaskId))) continue;
    await prisma.prReviewTrack.updateMany({
      where: { id: p.id, pendingTaskId: p.pendingTaskId },
      data: { pendingTaskId: null, pendingSha: null, failedSha: p.pendingSha },
    });
  }
}

async function pollRepo(id: GitHostIntegrationId, config: PrReviewIntegrationConfig, host: PrHost, repoUrl: string, token: string): Promise<void> {
  const open = await listOpenPullRequests(host, { repoUrl, token });
  const tracked = await prisma.prReviewTrack.findMany({ where: { integrationId: id, repoUrl } });
  const plan = planReviews(
    open,
    tracked.map((t: { prNumber: number; status: string; lastReviewedSha: string | null; pendingSha: string | null; pendingTaskId: string | null; failedSha: string | null }) => ({
      prNumber: t.prNumber,
      status: t.status as TrackStatus,
      lastReviewedSha: t.lastReviewedSha,
      pendingSha: t.pendingSha,
      pendingTaskId: t.pendingTaskId,
      failedSha: t.failedSha,
    })),
    { skipDrafts: config.skipDrafts },
  );

  // Keep what the card shows (title, head commit, reopened PRs) current for every open PR.
  for (const pr of open) {
    const t = tracked.find((x: { prNumber: number }) => x.prNumber === pr.number);
    if (t && t.status !== "merged" && (t.title !== pr.title || t.headSha !== pr.headSha || t.status !== "open" || t.prUrl !== pr.url)) {
      await prisma.prReviewTrack.update({ where: { id: t.id }, data: { title: pr.title, headSha: pr.headSha, prUrl: pr.url, status: "open" } });
    }
  }

  for (const { pr, previousSha } of plan.review) {
    const taskId = await queueReviewTask(id, config, host, repoUrl, pr, previousSha);
    await prisma.prReviewTrack.upsert({
      where: { integrationId_repoUrl_prNumber: { integrationId: id, repoUrl, prNumber: pr.number } },
      create: {
        integrationId: id,
        repoUrl,
        prNumber: pr.number,
        prUrl: pr.url,
        title: pr.title,
        status: "open",
        headSha: pr.headSha,
        pendingSha: pr.headSha,
        pendingTaskId: taskId,
        lastTaskId: taskId,
      },
      update: { prUrl: pr.url, title: pr.title, status: "open", headSha: pr.headSha, pendingSha: pr.headSha, pendingTaskId: taskId, lastTaskId: taskId },
    });
  }

  // PRs that were open and aren't any more: merged ones are never tracked for review again.
  for (const prNumber of plan.gone) {
    const t = tracked.find((x: { prNumber: number }) => x.prNumber === prNumber);
    if (!t) continue;
    let status: TrackStatus = "closed";
    try {
      const s = await getPullRequestStatus(host, { repoUrl, number: prNumber, token });
      status = s.merged ? "merged" : s.state === "open" || s.state === "opened" ? "open" : "closed";
    } catch {
      // Can't tell (deleted, no access): treat it as closed; it's picked up again if it reopens.
    }
    if (status !== "open") await prisma.prReviewTrack.update({ where: { id: t.id }, data: { status } });
  }
}

async function defaultProviderAndModel() {
  const [providerSetting, modelSetting] = await Promise.all([
    prisma.setting.findUnique({ where: { key: "provider_mode" } }),
    prisma.setting.findUnique({ where: { key: "anthropic_model" } }),
  ]);
  return { provider: providerSetting?.value ?? "cli", model: modelSetting?.value || null };
}

/** The webhook PR parser's provider name, which forkFetchInstruction() speaks. */
function webhookProvider(host: PrHost, repoUrl: string): PullRequestInfo["provider"] {
  if (host.provider !== "bitbucket") return host.provider;
  return /bitbucket\.org/i.test(repoUrl) ? "bitbucket-cloud" : "bitbucket-server";
}

/**
 * A read-only review task on the PR's source branch (the target branch for forks, with a
 * fetch instruction), carrying REVIEW_PR_MARKER so the worker's review-comment step runs.
 * It belongs to the account that set the integration up, so it clones with that account's
 * SSH keys.
 */
async function queueReviewTask(
  integrationId: GitHostIntegrationId,
  config: PrReviewIntegrationConfig,
  host: PrHost,
  repoUrl: string,
  pr: OpenPr,
  previousSha: string | null,
): Promise<string> {
  const alias = repoAliasFromUrl(repoUrl);
  const forkFetch = pr.isFork
    ? forkFetchInstruction({
        provider: webhookProvider(host, repoUrl),
        number: pr.number,
        sourceBranch: pr.sourceBranch,
        sourceRepo: pr.sourceCloneUrl ? { https: pr.sourceCloneUrl } : undefined,
      } as PullRequestInfo)
    : null;
  const context = buildPolledReviewContext({
    url: pr.url,
    number: pr.number,
    title: pr.title,
    author: pr.author,
    sourceBranch: pr.sourceBranch,
    targetBranch: pr.targetBranch,
    headSha: pr.headSha,
    forkFetch,
    previousSha,
    instructions: config.instructions,
    outputFile: REVIEW_OUTPUT_FILE,
  });
  const label = GIT_HOST_INTEGRATIONS.find((i) => i.id === integrationId)?.name ?? integrationId;
  const owner = config.ownerUserId
    ? await prisma.user.findUnique({ where: { id: config.ownerUserId }, select: { id: true } })
    : null;
  const { provider, model } = await defaultProviderAndModel();
  const repoDefaults = await resolveRepoDefaults([repoUrl]);
  const wl = await resolveTaskWorkload({ repoCount: 1, workload: "coding", outputType: "result" });
  if (!wl.ok) throw new Error(wl.message);
  const maxPos = await prisma.task.aggregate({ _max: { position: true } });

  const task = await prisma.task.create({
    data: {
      title: `Review PR #${pr.number}: ${pr.title}`.slice(0, 200),
      description: `${previousSha ? "Review the new commits on" : "Review"} pull request #${pr.number} (${pr.sourceBranch} → ${pr.targetBranch}) and post the review on it. Queued by the ${label} integration's scheduled PR review.\n\n${pr.url}`,
      context,
      provider,
      model,
      position: (maxPos._max.position ?? -1) + 1,
      priority: normalizePriority(repoDefaults.defaultPriority),
      createdByUserId: owner?.id ?? null,
      ...workloadColumns(wl.value),
      teamId: null,
      prUrl: pr.url || null,
      prNumber: pr.number,
      prUrls: JSON.stringify({ [alias]: { url: pr.url, number: pr.number } }),
      repos: { create: [{ alias, url: repoUrl, branch: pr.isFork ? pr.targetBranch : pr.sourceBranch }] },
    },
  });
  return task.id;
}

// ---- Posting a finished review ----------------------------------------------------------

export type PolledReviewResult =
  | { kind: "not-tracked" }
  | { kind: "posted"; url: string; inline: number; folded: number }
  | { kind: "failed"; error: string };

/**
 * Called by the worker when a review task finishes successfully. If an integration queued
 * it, post the agent's review — inline comments on the diff lines, then (or, on GitHub,
 * together with them) the summary comment — and record the commit as reviewed. A failure
 * marks the commit failed so the next poll doesn't queue it again; new commits do.
 */
export async function postPolledReview(opts: { taskId: string; lastAIMessage?: string }): Promise<PolledReviewResult> {
  const track = await prisma.prReviewTrack.findFirst({ where: { pendingTaskId: opts.taskId }, include: { integration: true } });
  if (!track) return { kind: "not-tracked" };
  const fail = async (error: string): Promise<PolledReviewResult> => {
    await prisma.prReviewTrack.updateMany({
      where: { id: track.id, pendingTaskId: opts.taskId },
      data: { pendingTaskId: null, pendingSha: null, failedSha: track.pendingSha },
    });
    return { kind: "failed", error };
  };
  try {
    const config = normalizePrReviewConfig(parseIntegrationConfig(track.integration?.config));
    const token = await integrationToken(config);
    if (!token) return fail("no access token (add one to the integration or in Settings → Git)");
    const resolved = hostForRepo(providerOf(track.integrationId), track.repoUrl, config.baseUrl);
    if (!resolved.ok) return fail(resolved.error);
    const host = resolved.host;

    let raw: string | null = null;
    try {
      raw = fs.readFileSync(path.join(getWorkspacePath(opts.taskId), REVIEW_OUTPUT_FILE), "utf8");
    } catch {
      // No file: the final message is the summary.
    }
    const output = parseReviewOutput(raw);
    const summary = output?.summary || opts.lastAIMessage?.trim() || "";
    const comments: ReviewComment[] = output?.comments ?? [];
    if (!summary && comments.length === 0) return fail("the agent didn't produce a review");

    let diff: PrDiff = { files: [] };
    if (comments.length) {
      try {
        diff = await fetchPullRequestDiff(host, { repoUrl: track.repoUrl, number: track.prNumber, token });
      } catch {
        // Without the diff nothing can be anchored: every comment goes in the summary.
      }
    }
    const { inline, unanchored } = anchorComments(diff.files, comments);
    const headSha = track.pendingSha ?? track.headSha ?? "";
    const bodyFor = (folded: ReviewComment[], inlineCount: number) =>
      buildSummaryBody({ summary, unanchored: folded, inlineCount, headSha, previousSha: track.lastReviewedSha });

    let inlinePosted = 0;
    let folded = unanchored;
    let summaryPosted = false;
    if (inline.length) {
      const result = await postInlineComments(host, {
        repoUrl: track.repoUrl,
        number: track.prNumber,
        token,
        diff,
        comments: inline,
        summary: bodyFor(unanchored, inline.length),
      });
      inlinePosted = result.inlinePosted;
      summaryPosted = result.summaryPosted;
      folded = [...unanchored, ...result.inlineFailed.map((c) => c.comment)];
    }
    if (!summaryPosted) {
      await commentOnPullRequest(host, { repoUrl: track.repoUrl, number: track.prNumber, body: bodyFor(folded, inlinePosted), token });
    }

    await prisma.prReviewTrack.update({
      where: { id: track.id },
      data: { lastReviewedSha: headSha || null, lastReviewedAt: new Date(), pendingTaskId: null, pendingSha: null, failedSha: null },
    });
    return { kind: "posted", url: track.prUrl, inline: inlinePosted, folded: folded.length };
  } catch (err) {
    return fail(errorText(err));
  }
}

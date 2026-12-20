import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveTemplate } from "@/lib/webhook-template";
import { gitFieldsForMode, resolveRepoBranch, resolveRepoDefaults } from "@/lib/repos";
import { existingTeamId } from "@/lib/teams";
import { normalizePriority } from "@/lib/priority";
import { resolveTaskWorkload, workloadColumns } from "@/lib/task-actions";
import {
  chooseCloneUrl,
  forkFetchInstruction,
  parsePrWebhook,
  prReviewDedupeKey,
  verifyWebhookSecret,
  type PullRequestInfo,
} from "@/lib/pr-webhook";
import { buildPrWebhookReviewContext } from "@/lib/review-pr";
import { webhookLookup } from "@/lib/webhook-ids";
import { acceptAssistantDelivery } from "@/lib/webhook-assistant-runtime";
import { publicOrigin } from "@/lib/auth/oauth-providers";

// Public (isPublicPath): authenticated by the webhook's own secret — the configured
// header, GitLab's X-Gitlab-Token, or an X-Hub-Signature(-256) HMAC (GitHub, Bitbucket).
// <key> is the webhook's UUID publicId, or the pre-UUID slug of a webhook whose old URL
// hasn't been retired yet (answered with a Deprecation header). Tasks it creates belong to
// the webhook's owner (createdByUserId) — see src/lib/webhook-ids.ts.
// "assistant" mode accepts only HMAC-signed deliveries and answers 202 at once: the payload
// starts a platform-assistant conversation in the background (src/lib/webhook-assistant-runtime.ts).

async function logEvent(webhookId: string, status: string, taskId?: string, errorMessage?: string, dedupeKey?: string) {
  try {
    await prisma.webhookEvent.create({
      data: { webhookId, status, taskId: taskId ?? null, errorMessage: errorMessage ?? null, dedupeKey: dedupeKey ?? null },
    });
  } catch {
    // event logging must never prevent a response
  }
}

type WebhookRow = NonNullable<Awaited<ReturnType<typeof prisma.webhook.findUnique>>>;
type TemplateCtx = { body: unknown; headers: Record<string, string>; pr?: unknown };

function aliasFromUrl(url: string): string {
  return url.replace(/\/+$/, "").split(/[/:]/).pop()?.replace(/\.git$/, "") || "repo";
}

async function defaultProviderAndModel() {
  const [providerSetting, modelSetting] = await Promise.all([
    prisma.setting.findUnique({ where: { key: "provider_mode" } }),
    prisma.setting.findUnique({ where: { key: "anthropic_model" } }),
  ]);
  return { provider: providerSetting?.value ?? "cli", model: modelSetting?.value || null };
}

async function nextPosition(): Promise<number> {
  const maxPos = await prisma.task.aggregate({ _max: { position: true } });
  return (maxPos._max.position ?? -1) + 1;
}

/** Whether the webhook owner's tasks would have SSH keys to clone with (theirs or the shared one). */
async function hasSshKeys(userId: string | null): Promise<boolean> {
  const [own, shared] = await Promise.all([
    userId ? prisma.userSshKey.count({ where: { userId } }) : Promise.resolve(0),
    prisma.setting.findUnique({ where: { key: "git_ssh_key" } }),
  ]);
  return own > 0 || !!shared?.value?.trim();
}

/** "task" mode: every authenticated delivery becomes a task built from the templates. */
async function createTemplateTask(webhook: WebhookRow, ctx: TemplateCtx) {
  const title = resolveTemplate(webhook.taskTitle, ctx);
  const description = resolveTemplate(webhook.taskDescription, ctx);
  const context = webhook.taskContext ? resolveTemplate(webhook.taskContext, ctx) : null;
  const repoUrl = webhook.repoUrl ? resolveTemplate(webhook.repoUrl, ctx).trim() || null : null;
  const resolvedAlias = webhook.repoAlias ? resolveTemplate(webhook.repoAlias, ctx) : null;
  const repoAlias = resolvedAlias || (repoUrl ? aliasFromUrl(repoUrl) : "repo");
  const requestedBranch = webhook.repoBranch ? resolveTemplate(webhook.repoBranch, ctx).trim() || null : null;

  const { provider, model } = await defaultProviderAndModel();
  // Webhook-triggered tasks have no priority field to set on the webhook
  // config itself, so pick up the target repo's default priority (set on
  // the Repositories page) if one is configured.
  // Same for the repo's default branch and "after task completes" mode.
  const repoDefaults = await resolveRepoDefaults([repoUrl]);
  const priority = normalizePriority(repoDefaults.defaultPriority);
  const gitFields = repoDefaults.defaultGitMode
    ? gitFieldsForMode(repoDefaults.defaultGitMode, repoDefaults.defaultTargetBranch)
    : {};

  // Same workload validation every create path runs: resolves an omitted workload to
  // the target repo's default (falling back to today's behaviour), rejects a disabled
  // plugin with the standard message.
  const wl = await resolveTaskWorkload({
    repoCount: repoUrl ? 1 : 0,
    repoDefaultWorkload: repoDefaults.defaultWorkload,
  });
  if (!wl.ok) return { ok: false as const, status: wl.status, message: wl.message };

  const task = await prisma.task.create({
    data: {
      title,
      description,
      context,
      provider,
      model,
      position: await nextPosition(),
      priority,
      createdByUserId: webhook.createdByUserId,
      ...workloadColumns(wl.value),
      ...gitFields,
      teamId: await existingTeamId(repoDefaults.defaultTeamId),
      repos: repoUrl
        ? { create: [{ alias: repoAlias, url: repoUrl, branch: resolveRepoBranch(requestedBranch, repoDefaults.defaultBranch) }] }
        : undefined,
    },
  });
  return { ok: true as const, taskId: task.id };
}

/**
 * "pr_review" mode: a read-only review task on the PR's source branch (the target branch
 * for forks, with instructions to fetch the PR). The PR is attached to the task, and the
 * REVIEW_PR_MARKER context makes the worker post the agent's final message on it.
 */
async function createReviewTask(webhook: WebhookRow, ctx: TemplateCtx, pr: PullRequestInfo, action: "opened" | "updated") {
  const preferSsh = await hasSshKeys(webhook.createdByUserId);
  const repoUrl = (webhook.repoUrl ? resolveTemplate(webhook.repoUrl, ctx).trim() : "") || chooseCloneUrl(pr.repo, preferSsh);
  if (!repoUrl) return { ok: false as const, status: 422, message: "The pull request payload has no clone URL; set Repo URL on the webhook." };
  const resolvedAlias = webhook.repoAlias ? resolveTemplate(webhook.repoAlias, ctx).trim() : "";
  const repoAlias = resolvedAlias || aliasFromUrl(repoUrl);
  const branch = (webhook.repoBranch ? resolveTemplate(webhook.repoBranch, ctx).trim() : "") || (pr.isFork ? pr.targetBranch : pr.sourceBranch);

  const title = (webhook.taskTitle.trim() ? resolveTemplate(webhook.taskTitle, ctx).trim() : "") ||
    `Review PR #${pr.number}: ${pr.title}`.slice(0, 200);
  const description = (webhook.taskDescription.trim() ? resolveTemplate(webhook.taskDescription, ctx).trim() : "") ||
    `Review pull request #${pr.number} (${pr.sourceBranch} → ${pr.targetBranch}) and post the review as a comment on it.\n\n${pr.url}`;
  const extra = webhook.taskContext ? resolveTemplate(webhook.taskContext, ctx).trim() : "";
  const reviewSection = buildPrWebhookReviewContext({
    url: pr.url,
    number: pr.number,
    title: pr.title,
    author: pr.author,
    sourceBranch: pr.sourceBranch,
    targetBranch: pr.targetBranch,
    forkFetch: pr.isFork ? forkFetchInstruction(pr) : null,
    action,
  });
  // The review section goes last: the worker neutralises it (up to the next "## ") after the run.
  const context = extra ? `${extra}\n\n${reviewSection}` : reviewSection;

  const { provider, model } = await defaultProviderAndModel();
  const repoDefaults = await resolveRepoDefaults([repoUrl]);
  const wl = await resolveTaskWorkload({ repoCount: 1, workload: "coding", outputType: "result" });
  if (!wl.ok) return { ok: false as const, status: wl.status, message: wl.message };

  const task = await prisma.task.create({
    data: {
      title,
      description,
      context,
      provider,
      model,
      position: await nextPosition(),
      priority: normalizePriority(repoDefaults.defaultPriority),
      createdByUserId: webhook.createdByUserId,
      ...workloadColumns(wl.value),
      teamId: null,
      prUrl: pr.url || null,
      prNumber: pr.number,
      prUrls: JSON.stringify({ [repoAlias]: { url: pr.url, number: pr.number } }),
      repos: { create: [{ alias: repoAlias, url: repoUrl, branch }] },
    },
  });
  return { ok: true as const, taskId: task.id };
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;

  const where = webhookLookup(key);
  const webhook = where ? await prisma.webhook.findUnique({ where }) : null;
  if (!webhook || !webhook.isEnabled) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const res = await handleDelivery(req, webhook);
  if (where && "legacySlug" in where) {
    // Old slug URL: still served, but the provider should be repointed at the UUID URL.
    res.headers.set("Deprecation", "true");
  }
  return res;
}

async function handleDelivery(req: NextRequest, webhook: WebhookRow): Promise<NextResponse> {
  // The raw body is needed for HMAC signatures, so read it as text and parse it here.
  const rawBody = await req.text();
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });

  if (webhook.mode === "assistant") {
    try {
      const res = await acceptAssistantDelivery(webhook, { headers, rawBody }, { origin: publicOrigin(req.headers, req.url) });
      return NextResponse.json(res.body, { status: res.status, headers: res.headers });
    } catch (e) {
      await logEvent(webhook.id, "error", undefined, String(e));
      return NextResponse.json({ error: String(e) }, { status: 500 });
    }
  }

  if (!verifyWebhookSecret({ headers, rawBody, secret: webhook.secretToken, secretHeader: webhook.secretHeader })) {
    await logEvent(webhook.id, "unauthorized");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown = {};
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    // non-JSON body allowed
  }

  try {
    if (webhook.mode === "pr_review") {
      const parsed = parsePrWebhook(headers, body);
      // Ignored events still answer 2xx, so the provider doesn't mark the webhook as failing.
      if (parsed.kind === "ignore") {
        await logEvent(webhook.id, "ignored", undefined, parsed.reason);
        return NextResponse.json({ ignored: true, reason: parsed.reason });
      }
      if (parsed.action === "updated" && !webhook.reviewOnUpdate) {
        const reason = "new commits on an open pull request (reviewing updates is off)";
        await logEvent(webhook.id, "ignored", undefined, reason);
        return NextResponse.json({ ignored: true, reason });
      }
      const dedupeKey = prReviewDedupeKey(parsed.pr);
      const previous = await prisma.webhookEvent.findFirst({
        where: { webhookId: webhook.id, dedupeKey, status: "success" },
        select: { taskId: true },
      });
      if (previous) {
        const reason = "this commit of the pull request was already queued for review";
        await logEvent(webhook.id, "ignored", previous.taskId ?? undefined, reason);
        return NextResponse.json({ ignored: true, reason, taskId: previous.taskId });
      }
      const ctx: TemplateCtx = { body, headers, pr: parsed.pr };
      const result = await createReviewTask(webhook, ctx, parsed.pr, parsed.action);
      if (!result.ok) {
        await logEvent(webhook.id, "error", undefined, result.message);
        return NextResponse.json({ error: result.message }, { status: result.status });
      }
      await logEvent(webhook.id, "success", result.taskId, undefined, dedupeKey);
      return NextResponse.json({ taskId: result.taskId }, { status: 201 });
    }

    const result = await createTemplateTask(webhook, { body, headers });
    if (!result.ok) {
      await logEvent(webhook.id, "error", undefined, result.message);
      return NextResponse.json({ error: result.message }, { status: result.status });
    }
    await logEvent(webhook.id, "success", result.taskId);
    return NextResponse.json({ taskId: result.taskId }, { status: 201 });
  } catch (e) {
    await logEvent(webhook.id, "error", undefined, String(e));
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

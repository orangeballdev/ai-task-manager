// Small DB lookups for the Git host PR review integrations that other modules need without
// pulling in the whole poller (git-auth.ts uses integrationTokenForTask(), so this file must
// not import git-auth or task-actions).
import { prisma } from "@/lib/db";
import { normalizePrReviewConfig } from "./pr-review-integrations";

export function parseIntegrationConfig(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The access token of the integration that queued this review task, if it has its own. The
 * worker clones with it and posts with it, so a GitHub and a GitLab integration can each
 * carry their own token. It only ever goes to git and the host's API, never to the agent.
 */
export async function integrationTokenForTask(taskId: string): Promise<string | null> {
  const track =
    (await prisma.prReviewTrack.findFirst({
      where: { OR: [{ pendingTaskId: taskId }, { lastTaskId: taskId }] },
      select: { integration: { select: { config: true } } },
    })) ??
    // A task the GitHub integration created from an issue clones, pushes and opens its PR
    // with that integration's token too.
    (await prisma.issueTaskTrack.findFirst({
      where: { taskId },
      select: { integration: { select: { config: true } } },
    }));
  if (!track) return null;
  return normalizePrReviewConfig(parseIntegrationConfig(track.integration?.config)).token ?? null;
}

/** The token a Git host integration calls its API with: its own, else Settings → Git. */
export async function hostIntegrationToken(rawConfig: string | null | undefined): Promise<string | null> {
  const own = normalizePrReviewConfig(parseIntegrationConfig(rawConfig)).token;
  if (own) return own;
  const row = await prisma.setting.findUnique({ where: { key: "git_access_token" } });
  return row?.value?.trim() || null;
}

/**
 * The GitHub issue a task was created for (Settings → Integrations → GitHub → Issues →
 * tasks), so the worker can add "Closes #N" to the pull request it opens in that repo.
 */
export async function issueForTask(taskId: string): Promise<{ repoUrl: string; issueNumber: number } | null> {
  return prisma.issueTaskTrack.findFirst({ where: { taskId }, select: { repoUrl: true, issueNumber: true } });
}

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { INTEGRATIONS_OFF_MESSAGE, integrationsServiceEnabled } from "@/lib/deployment";
import { currentUserId } from "@/lib/webhooks-store";
import {
  GIT_HOST_INTEGRATIONS,
  clampPollMinutes,
  hostForRepo,
  isGitHostIntegrationId,
  parseRepoList,
} from "@/lib/pr-review-integrations";
import { normalizeIssueLabel } from "@/lib/issue-tasks";

// Third-party credentials that should never be echoed back in full. `inboundToken`
// is deliberately excluded — it's a token *we* generate solely to build the
// copy/pasteable inbound webhook URL, so the UI needs the real value on every load.
const SENSITIVE_KEYS = ["botToken", "appToken", "token"];
const MASK_VALUE = "***";

function maskConfig(config: Record<string, unknown>): Record<string, unknown> {
  const masked = { ...config };
  for (const key of SENSITIVE_KEYS) {
    if (masked[key]) masked[key] = "***";
  }
  return masked;
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await req.json() as { isEnabled?: boolean; config?: Record<string, unknown> };

  // The Slack bot runs in the integrations process; switching it on where that
  // process doesn't run would only look like it worked.
  if (id === "slack" && body.isEnabled === true && !integrationsServiceEnabled()) {
    return NextResponse.json({ error: INTEGRATIONS_OFF_MESSAGE }, { status: 409 });
  }

  const existing = await prisma.integration.findUnique({ where: { id } });
  const existingConfig: Record<string, unknown> = existing?.config
    ? JSON.parse(existing.config as string)
    : {};

  // Merge config, keeping existing values for masked/empty fields
  const mergedConfig = { ...existingConfig };
  if (body.config) {
    for (const [key, value] of Object.entries(body.config)) {
      if (value === MASK_VALUE) continue; // Don't overwrite with mask placeholder
      if (value === "" || value === null || value === undefined) {
        delete mergedConfig[key];
      } else {
        mergedConfig[key] = value;
      }
    }
  }

  // Git host integrations (scheduled PR reviews): tidy the repo list and interval, check
  // every repo belongs to this host, and record who set it up (review tasks belong to them).
  const gitHost = isGitHostIntegrationId(id) ? GIT_HOST_INTEGRATIONS.find((i) => i.id === id) : undefined;
  if (gitHost) {
    delete mergedConfig.ownerUserId;
    if (existingConfig.ownerUserId) mergedConfig.ownerUserId = existingConfig.ownerUserId;
    const repos = parseRepoList(mergedConfig.repos);
    const baseUrl = typeof mergedConfig.baseUrl === "string" ? mergedConfig.baseUrl.trim().replace(/\/+$/, "") : "";
    for (const repoUrl of repos) {
      const resolved = hostForRepo(gitHost.provider, repoUrl, baseUrl);
      if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
    }
    mergedConfig.repos = repos;
    if (mergedConfig.pollMinutes !== undefined) mergedConfig.pollMinutes = clampPollMinutes(mergedConfig.pollMinutes);
    // GitHub's "Issues → tasks": always store a usable label.
    if (gitHost.id === "github" && mergedConfig.issueTasks !== undefined) {
      mergedConfig.issueLabel = normalizeIssueLabel(mergedConfig.issueLabel);
    }
    if (!mergedConfig.ownerUserId) {
      const userId = await currentUserId();
      if (userId) mergedConfig.ownerUserId = userId;
    }
  }

  const displayName = gitHost?.name ?? id.charAt(0).toUpperCase() + id.slice(1);

  const integration = await prisma.integration.upsert({
    where: { id },
    create: {
      id,
      name: displayName,
      isEnabled: body.isEnabled ?? false,
      config: JSON.stringify(mergedConfig),
      updatedAt: new Date(),
    },
    update: {
      ...(typeof body.isEnabled === "boolean" ? { isEnabled: body.isEnabled } : {}),
      config: JSON.stringify(mergedConfig),
      updatedAt: new Date(),
      // New settings take effect on the worker's next tick rather than after a full interval.
      ...(gitHost ? { lastPolledAt: null } : {}),
    },
  });

  const returnConfig: Record<string, unknown> = integration.config
    ? JSON.parse(integration.config as string)
    : {};

  return NextResponse.json({
    id: integration.id,
    name: integration.name,
    isEnabled: integration.isEnabled,
    config: maskConfig(returnConfig),
    lastPolledAt: integration.lastPolledAt ?? null,
    lastPollError: integration.lastPollError ?? null,
  });
}

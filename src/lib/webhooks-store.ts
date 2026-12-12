import { prisma } from "@/lib/db";
import { getCurrentSession } from "@/lib/auth/session";
import { canManageWebhook } from "@/lib/webhook-ids";

// I/O half of src/lib/webhook-ids.ts: ownership checks for the /api/webhooks management routes.

export async function currentUserId(): Promise<string | null> {
  return (await getCurrentSession())?.user.id ?? null;
}

/** The webhook if the given account may manage it; null when it doesn't exist or isn't theirs. */
export async function findManageableWebhook(id: string, userId: string | null) {
  const webhook = await prisma.webhook.findUnique({ where: { id } });
  if (!webhook || !canManageWebhook(webhook.createdByUserId, userId)) return null;
  return webhook;
}

/** API shape: the secret is never returned. */
export function maskWebhook<T extends { secretToken: string }>(webhook: T): T {
  return { ...webhook, secretToken: "***" };
}

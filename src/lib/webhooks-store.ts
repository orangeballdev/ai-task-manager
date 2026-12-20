import { getCurrentSession } from "@/lib/auth/session";

// I/O half of src/lib/webhook-ids.ts: ownership checks for the /api/webhooks management routes.

export async function currentUserId(): Promise<string | null> {
  return (await getCurrentSession())?.user.id ?? null;
}

export { findManageableWebhook } from "@/lib/webhook-service";

/** API shape: the secret is never returned. */
export function maskWebhook<T extends { secretToken: string }>(webhook: T): T {
  return { ...webhook, secretToken: "***" };
}

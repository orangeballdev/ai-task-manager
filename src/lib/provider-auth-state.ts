/**
 * Records whether a provider's login is known to be dead (`AIProvider.authFailedAt`).
 *
 * Set wherever a login fails (a task run, the worker's credential check, the health check);
 * cleared as soon as something shows it works again (a successful run or liveness check, or
 * new credentials being saved). The smart picker skips a connection while it's set — see
 * `isSmartPickable()` in `smart-provider.ts`.
 */

import { prisma } from "@/lib/db";

export async function markProviderAuthFailed(providerId: string, at: Date = new Date()): Promise<void> {
  try {
    await prisma.aIProvider.update({ where: { id: providerId }, data: { authFailedAt: at } });
  } catch (err) {
    console.error(`Couldn't record the login failure of provider ${providerId}:`, err);
  }
}

/** No-op (no write) unless the flag is actually set. */
export async function clearProviderAuthFailed(providerId: string): Promise<void> {
  try {
    await prisma.aIProvider.updateMany({
      where: { id: providerId, authFailedAt: { not: null } },
      data: { authFailedAt: null },
    });
  } catch (err) {
    console.error(`Couldn't clear the login failure of provider ${providerId}:`, err);
  }
}

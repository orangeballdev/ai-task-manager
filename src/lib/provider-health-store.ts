/**
 * Data for the provider health page that isn't in the health cache: each connection's most
 * recent failed / timed-out tasks (GET /api/providers/health → recentFailures). The view logic
 * is src/lib/provider-health-view.ts.
 */
import type { ProviderRecentFailure } from "./provider-health-view";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

/** How far back, and how many per connection. */
export const RECENT_FAILURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const RECENT_FAILURES_PER_PROVIDER = 5;

export async function recentProviderFailures(prisma: PrismaLike, now: Date = new Date()): Promise<Record<string, ProviderRecentFailure[]>> {
  const rows = (await prisma.task.findMany({
    where: {
      status: { in: ["failed", "timedout"] },
      aiProviderId: { not: null },
      updatedAt: { gte: new Date(now.getTime() - RECENT_FAILURE_WINDOW_MS) },
    },
    orderBy: { updatedAt: "desc" },
    select: { id: true, title: true, status: true, updatedAt: true, aiProviderId: true },
    take: 200,
  })) as { id: string; title: string; status: string; updatedAt: Date; aiProviderId: string }[];
  const out: Record<string, ProviderRecentFailure[]> = {};
  for (const r of rows) {
    const list = (out[r.aiProviderId] ??= []);
    if (list.length < RECENT_FAILURES_PER_PROVIDER) {
      list.push({ taskId: r.id, title: r.title, status: r.status, at: new Date(r.updatedAt).toISOString() });
    }
  }
  return out;
}

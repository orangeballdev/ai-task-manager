/**
 * The app's own record of what each provider has been used for: tokens and estimated cost of
 * task runs, summed per provider over recent windows. Shown next to the subscription usage bars
 * so there are useful numbers even when Anthropic's usage check is unavailable or rate limited.
 *
 * Approximate by design: a task's token counters are summed over *all* its runs, and a task
 * counts towards a window when it was last updated inside it.
 */
export interface TokenTotals {
  tasks: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number | null;
}

export interface LocalProviderUsage {
  fiveHour: TokenTotals | null;
  sevenDay: TokenTotals | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

export const LOCAL_USAGE_WINDOWS = [
  { key: "fiveHour", ms: 5 * 60 * 60 * 1000 },
  { key: "sevenDay", ms: 7 * 24 * 60 * 60 * 1000 },
] as const;

interface GroupRow {
  aiProviderId: string | null;
  _count: { _all: number };
  _sum: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheCreationTokens: number | null;
    estimatedCost: number | null;
  };
}

/** Pure: one groupBy row → totals. */
export function totalsFromGroup(row: GroupRow): TokenTotals {
  return {
    tasks: row._count._all,
    inputTokens: row._sum.inputTokens ?? 0,
    outputTokens: row._sum.outputTokens ?? 0,
    cacheReadTokens: row._sum.cacheReadTokens ?? 0,
    cacheCreationTokens: row._sum.cacheCreationTokens ?? 0,
    estimatedCost: row._sum.estimatedCost ?? null,
  };
}

/** Per provider id: totals for the last 5 hours and the last 7 days. */
export async function localProviderUsage(
  client: PrismaLike,
  now: Date = new Date(),
): Promise<Record<string, LocalProviderUsage>> {
  const out: Record<string, LocalProviderUsage> = {};
  await Promise.all(
    LOCAL_USAGE_WINDOWS.map(async (w) => {
      const rows = (await client.task.groupBy({
        by: ["aiProviderId"],
        where: {
          aiProviderId: { not: null },
          updatedAt: { gte: new Date(now.getTime() - w.ms) },
          OR: [{ inputTokens: { gt: 0 } }, { outputTokens: { gt: 0 } }],
        },
        _count: { _all: true },
        _sum: { inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheCreationTokens: true, estimatedCost: true },
      })) as GroupRow[];
      for (const r of rows) {
        if (!r.aiProviderId) continue;
        out[r.aiProviderId] ??= { fiveHour: null, sevenDay: null };
        out[r.aiProviderId][w.key] = totalsFromGroup(r);
      }
    }),
  );
  return out;
}

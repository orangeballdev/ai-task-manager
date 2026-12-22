/** Token counts of a run or a sum of runs, as tasks and providers record them. */
export interface BudgetTokenCounts {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
}

/**
 * Tokens that count toward a token budget: uncached input, output and cache writes. Cache reads are
 * left out: every step re-reads the whole context, so they dwarf the real work at a fraction of its
 * price. The mid-run stop (providers) and the agent budgets must both use this, or a run is allowed
 * to finish and then has its result thrown away.
 */
export function budgetTokensOf(t: BudgetTokenCounts): number {
  return (t.inputTokens ?? 0) + (t.outputTokens ?? 0) + (t.cacheCreationTokens ?? 0);
}

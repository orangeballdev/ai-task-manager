/**
 * How the provider health modal describes the age of a connection's usage figures. Pure, so
 * the wording rules are unit-tested (__tests__/usage-freshness.test.ts).
 *
 * Usage figures are cached (see provider-usage-cache.ts), so being a few minutes old is normal
 * and gets a quiet "Updated 3 min ago" line. Only figures that are genuinely old — or missing —
 * get the amber note, with when the next attempt will be made.
 */

/** Figures older than this get the amber "may be out of date" note. */
export const STALE_USAGE_WARN_MS = 30 * 60 * 1000;

export interface UsageFreshnessInput {
  hasMetrics: boolean;
  usageMetricsAt?: string | null;
  usageRateLimited?: boolean | null;
  usageNextRefreshAt?: string | null;
}

export interface UsageFreshness {
  tone: "muted" | "warn";
  text: string;
}

/** "just now", "4 min ago", "2 h ago", "3 days ago". */
export function formatAgo(ms: number): string {
  if (ms < 60_000) return "just now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(ms / 86_400_000)} days ago`;
}

/** "in under a minute", "in 4 min", "in 2 h", or null when the time has passed. */
export function formatIn(ms: number): string | null {
  if (ms <= 0) return null;
  if (ms < 60_000) return "in under a minute";
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `in ${mins} min`;
  return `in ${Math.round(ms / 360_000) / 10} h`;
}

export function describeUsageFreshness(input: UsageFreshnessInput, now: number = Date.now()): UsageFreshness | null {
  const fetchedAt = input.usageMetricsAt ? Date.parse(input.usageMetricsAt) : NaN;
  const nextAt = input.usageNextRefreshAt ? Date.parse(input.usageNextRefreshAt) : NaN;
  const next = Number.isNaN(nextAt) ? null : formatIn(nextAt - now);
  const reason = input.usageRateLimited ? "the usage service is limiting how often we can check" : null;

  if (!input.hasMetrics) {
    if (!reason && !next) return null;
    const parts = ["Usage figures aren't available yet"];
    if (reason) parts.push(` — ${reason}`);
    parts.push(next ? `. Next attempt ${next}.` : ".");
    return { tone: input.usageRateLimited ? "warn" : "muted", text: parts.join("") };
  }

  if (Number.isNaN(fetchedAt)) return null;
  const age = Math.max(0, now - fetchedAt);
  const ago = formatAgo(age);

  if (age < STALE_USAGE_WARN_MS) {
    return { tone: "muted", text: `Updated ${ago}${next ? ` · next update ${next}` : ""}` };
  }

  const when = new Date(fetchedAt).toLocaleString();
  return {
    tone: "warn",
    text: `Figures from ${ago} (${when}) and may be out of date${reason ? ` — ${reason}` : ""}.${next ? ` Next attempt ${next}.` : ""}`,
  };
}

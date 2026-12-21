/**
 * The provider health page (/settings/ai/health) and the header's health indicator: how the
 * health cache (GET /api/providers/health) and the provider list (GET /api/providers) combine
 * into one row per connection, and how the summary icon is coloured. Pure and client-safe, so
 * it's unit-tested (__tests__/provider-health-page.test.tsx).
 */
import type { HealthCheckCache, ProviderHealthStatus } from "./health-check";
import type { LocalProviderUsage } from "./local-provider-usage";
import { effectiveTierModels, MODEL_TIERS, type StageModelTier, type TierMapSource } from "./model-tiers";

/** Where the provider health page lives. Every entry point links here. */
export const PROVIDER_HEALTH_HREF = "/settings/ai/health";

/** A failed run on a connection (GET /api/providers/health → recentFailures). */
export interface ProviderRecentFailure {
  taskId: string;
  title: string;
  status: string;
  at: string;
}

/** GET /api/providers/health. */
export interface ProviderHealthPayload {
  enabled: boolean;
  intervalMinutes: number;
  model: string;
  cache: HealthCheckCache | null;
  localUsage?: Record<string, LocalProviderUsage>;
  recentFailures?: Record<string, ProviderRecentFailure[]>;
}

/** The fields of GET /api/providers the page uses. */
export interface ProviderListEntry {
  id: string;
  name: string;
  type: string;
  isDefault: boolean;
  isEnabled: boolean;
  model?: string | null;
  baseUrl?: string | null;
  tierModels?: Partial<Record<StageModelTier, string>> | null;
  throttledUntil?: string | null;
  authFailedAt?: string | null;
}

/** One timestamped problem shown under "Recent errors". */
export interface ProviderErrorEntry {
  at: string;
  label: string;
  message: string;
  href?: string;
}

export interface ProviderHealthRow {
  id: string;
  name: string;
  type: string;
  isEnabled: boolean;
  isDefault: boolean;
  /** Null when the health check hasn't covered this connection (yet). */
  status: ProviderHealthStatus | null;
  localUsage?: LocalProviderUsage;
  /** Set while the connection is rate-limited (provider throttle in the future). */
  rateLimitedUntil: string | null;
  errors: ProviderErrorEntry[];
  defaultModel: string | null;
  tiers: { tier: StageModelTier; model: string | null }[];
  tierSource: TierMapSource | null;
}

export const PROVIDER_TYPE_LABELS: Record<string, string> = {
  cli: "Claude subscription",
  "codex-cli": "Codex",
  api: "Anthropic API",
  openai: "OpenAI / Compatible",
  "claude-pki": "Claude (PKI)",
};

function isFuture(iso: string | null | undefined, now: Date): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t > now.getTime();
}

/**
 * One row per connection: every provider from the list (so ones the health check skips still
 * show up), plus any cached result whose provider is no longer listed. Default first, then
 * enabled ones, in the list's own order.
 */
export function buildHealthRows(
  providers: ProviderListEntry[],
  payload: ProviderHealthPayload | null,
  now: Date = new Date(),
): ProviderHealthRow[] {
  const results = payload?.cache?.results ?? [];
  const byId = new Map(results.map((r) => [r.providerId, r]));
  const rows: ProviderHealthRow[] = [];

  const errorsFor = (status: ProviderHealthStatus | null, provider: ProviderListEntry | null, id: string): ProviderErrorEntry[] => {
    const errors: ProviderErrorEntry[] = [];
    if (status?.authError) errors.push({ at: status.checkedAt, label: "Authentication", message: status.authError });
    if (status?.livenessError) errors.push({ at: status.checkedAt, label: "Liveness check", message: status.livenessError });
    if (provider?.authFailedAt && !status?.authError) {
      errors.push({ at: provider.authFailedAt, label: "Sign-in failed", message: "A run or credential check couldn't authenticate with this connection." });
    }
    for (const f of payload?.recentFailures?.[id] ?? []) {
      errors.push({ at: f.at, label: f.status === "timedout" ? "Task timed out" : "Task failed", message: f.title, href: `/tasks/${f.taskId}` });
    }
    return errors.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  };

  for (const p of providers) {
    const status = byId.get(p.id) ?? null;
    const tierMap = effectiveTierModels({
      type: p.type,
      tierModels: p.tierModels ? JSON.stringify(p.tierModels) : null,
      baseUrl: p.baseUrl,
      model: p.model,
    });
    rows.push({
      id: p.id,
      name: p.name,
      type: p.type,
      isEnabled: p.isEnabled,
      isDefault: p.isDefault,
      status: status ? { ...status, isEnabled: p.isEnabled } : null,
      localUsage: payload?.localUsage?.[p.id],
      rateLimitedUntil: isFuture(p.throttledUntil, now) ? p.throttledUntil! : null,
      errors: errorsFor(status, p, p.id),
      defaultModel: p.model?.trim() || null,
      tiers: MODEL_TIERS.map((tier) => ({ tier, model: tierMap.map[tier] ?? null })),
      tierSource: tierMap.source,
    });
  }
  const listed = new Set(providers.map((p) => p.id));
  for (const r of results) {
    if (listed.has(r.providerId)) continue;
    rows.push({
      id: r.providerId,
      name: r.providerName,
      type: r.providerType,
      isEnabled: r.isEnabled !== false,
      isDefault: false,
      status: r,
      localUsage: payload?.localUsage?.[r.providerId],
      rateLimitedUntil: null,
      errors: errorsFor(r, null, r.providerId),
      defaultModel: null,
      tiers: MODEL_TIERS.map((tier) => ({ tier, model: null })),
      tierSource: null,
    });
  }
  return rows.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.isEnabled) - Number(a.isEnabled));
}

export type HealthTone = "unknown" | "ok" | "warn" | "bad";

/** What a row's status chip says. */
export function rowHealth(row: ProviderHealthRow): { tone: HealthTone; label: string } {
  if (row.rateLimitedUntil) return { tone: "warn", label: "Rate-limited" };
  const s = row.status;
  if (!s) return { tone: "unknown", label: "Not checked" };
  if (s.healthy) return { tone: "ok", label: "Healthy" };
  if (s.usageExhausted) return { tone: "warn", label: "Out of tokens" };
  return { tone: "bad", label: "Unhealthy" };
}

/**
 * The header indicator's colour and tooltip. Disabled connections are listed for their stats
 * but don't turn it red; running out of tokens is amber, not red — it resolves itself.
 */
export function healthSummary(results: ProviderHealthStatus[]): { tone: HealthTone; title: string; unhealthyCount: number } {
  if (results.length === 0) return { tone: "unknown", title: "Provider health unknown — open the health page to run a check", unhealthyCount: 0 };
  const unhealthy = results.filter((r) => r.isEnabled !== false && !r.healthy);
  if (unhealthy.length === 0) return { tone: "ok", title: "All providers healthy", unhealthyCount: 0 };
  if (unhealthy.every((r) => r.usageExhausted)) {
    return { tone: "warn", title: "Usage limit reached, waiting for quota to reset", unhealthyCount: unhealthy.length };
  }
  return { tone: "bad", title: `${unhealthy.length} provider${unhealthy.length === 1 ? "" : "s"} unhealthy`, unhealthyCount: unhealthy.length };
}

/** "resets in 12m", "resets in 3.5h", "resets Tue, Dec 22 9:00 AM", "resetting soon". */
export function formatReset(iso: string, now: Date = new Date(), prefix = "resets"): string {
  const at = new Date(iso);
  const diffMs = at.getTime() - now.getTime();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return `${prefix === "resets" ? "resetting" : prefix} soon`;
  if (diffMs < 60 * 60 * 1000) return `${prefix} in ${Math.ceil(diffMs / 60000)}m`;
  if (diffMs < 24 * 60 * 60 * 1000) return `${prefix} in ${Math.round((diffMs / 3600000) * 10) / 10}h`;
  return `${prefix} ${at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} ${at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

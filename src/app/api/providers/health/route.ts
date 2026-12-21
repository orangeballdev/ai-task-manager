import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { checkProvider, extractOAuthAccessToken, withLastKnownUsage } from "@/lib/health-check";
import { cachedProviderUsage, refreshProviderUsageInBackground, type ProviderUsageSnapshot } from "@/lib/provider-usage-cache";
import { localProviderUsage, type LocalProviderUsage } from "@/lib/local-provider-usage";
import { recentProviderFailures } from "@/lib/provider-health-store";
import { readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { recordProviderAuthFailure } from "@/lib/provider-auth-otel";
import { markProviderAuthFailed, clearProviderAuthFailed } from "@/lib/provider-auth-state";
import { healthCheckAuthFailure } from "@/lib/provider-auth-telemetry";
import { busyProviderIds, credentialDirKey, singleFlight, withCredentialDirLock } from "@/lib/health-check-locks";
import { syncRefreshedCredentials } from "@/lib/provider-health-refresh";
import type { HealthCheckCache, ProviderHealthStatus } from "@/lib/health-check";
import { getNotificationSettings, sendLowUsageWarningNotification, getAppHost } from "@/lib/notifications";

interface DBProviderRow {
  id: string;
  name: string;
  type: string;
  isEnabled: boolean;
  configDir: string | null;
  credentialsJson: string | null;
  apiKey: string | null;
  baseUrl: string | null;
  model: string | null;
  pkiCertData?: Uint8Array | null;
  pkiCertPassphrase?: string | null;
  proxyUrl?: string | null;
}

const CACHE_KEY = "health_check_results";
const ENABLED_KEY = "health_check_enabled";
const INTERVAL_KEY = "health_check_interval_minutes";
const MODEL_KEY = "health_check_model";

async function getSettings() {
  const rows = await prisma.setting.findMany({
    where: { key: { in: [ENABLED_KEY, INTERVAL_KEY, MODEL_KEY] } },
  });
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  return {
    enabled: map[ENABLED_KEY] !== "false",
    intervalMinutes: parseInt(map[INTERVAL_KEY] ?? "60", 10) || 60,
    model: map[MODEL_KEY] ?? "",
  };
}

async function getCachedResults(): Promise<HealthCheckCache | null> {
  const row = await prisma.setting.findUnique({ where: { key: CACHE_KEY } });
  if (!row?.value) return null;
  try {
    return JSON.parse(row.value) as HealthCheckCache;
  } catch {
    return null;
  }
}

/**
 * Lay the latest cached usage figures over the stored health results. The usage cache is also
 * filled by the worker, the smart picker and background refreshes, so it's often newer than the
 * last full health run — and its "next refresh" time is what the UI should show.
 */
function withLiveUsage(cache: HealthCheckCache | null, usage: Map<string, ProviderUsageSnapshot>): HealthCheckCache | null {
  if (!cache) return cache;
  const results = cache.results.map((r) => {
    const snap = r.providerType === "cli" ? usage.get(r.providerId) : undefined;
    if (!snap) return r;
    const newer = snap.metrics && snap.fetchedAt && (!r.usageMetricsAt || snap.fetchedAt >= r.usageMetricsAt);
    return {
      ...r,
      ...(newer ? { usageMetrics: snap.metrics!, usageMetricsAt: snap.fetchedAt! } : {}),
      usageRateLimited: snap.rateLimited || undefined,
      usageNextRefreshAt: snap.nextRefreshAt ?? undefined,
    };
  });
  return { ...cache, results };
}

function cliAccessToken(p: { credentialsJson: string | null; configDir: string | null }): string | null {
  let creds = p.credentialsJson;
  if (!creds) {
    try {
      creds = readFileSync(join(p.configDir?.trim() || join(homedir(), ".claude"), ".credentials.json"), "utf8");
    } catch {
      return null;
    }
  }
  return creds ? extractOAuthAccessToken(creds) : null;
}

async function runHealthChecks(model: string, force = false): Promise<HealthCheckCache> {
  // Include disabled CLI providers too (Claude and Codex alike) so users can keep an eye on
  // their stats while the connection is switched off. They are *listed*, not *used*:
  // `checkProvider` skips the liveness prompt and the credential write for anything
  // disabled (see DISABLED_SKIP_REASON), so a disabled provider neither spends its
  // subscription nor leaves its login in a config dir a live connection authenticates from.
  // Other disabled provider types (api/openai/pki) are skipped entirely as before.
  const providers = await prisma.aIProvider.findMany({
    where: { OR: [{ isEnabled: true }, { type: "cli" }, { type: "codex-cli" }] },
    orderBy: { createdAt: "asc" },
  });

  // A CLI provider currently powering a running task shares its on-disk credentials file
  // with the liveness probe we're about to spawn. Racing an OAuth refresh against the
  // task's own in-flight refresh can burn the rotated refresh token and produce a *real*
  // but misleading auth failure. Skip the probe for those providers — the running task is
  // itself live proof the credentials work — and check again once they're free. That goes for
  // every connection sharing the running provider's config dir too: probing one of those would
  // overwrite the task's login on disk with its own.
  const runningProviderIds = (
    await prisma.task.findMany({
      where: { status: "running", aiProviderId: { not: null } },
      select: { aiProviderId: true },
    })
  ).map((t: { aiProviderId: string | null }) => t.aiProviderId!);
  const allProviders = (await prisma.aIProvider.findMany({
    select: { id: true, type: true, configDir: true },
  })) as { id: string; type: string; configDir: string | null }[];
  const busy = busyProviderIds(allProviders, runningProviderIds);

  // The previous run's results, so a provider whose usage fetch is rate-limited this time keeps
  // showing its last known figures (see withLastKnownUsage) instead of an empty Usage section.
  const previousById = new Map((await getCachedResults())?.results.map((r) => [r.providerId, r]) ?? []);

  // Providers sharing a credentials dir are checked one at a time (different dirs still run in
  // parallel): each check writes its own login into the dir and the CLI may rotate the refresh
  // token, so two at once overwrite each other and burn a token — which then surfaces as
  // "Credentials have expired". The sync-back happens inside the same lock, before the next
  // connection in that dir writes its login over the file.
  const checked: ProviderHealthStatus[] = await Promise.all(
    (providers as DBProviderRow[]).map((p) =>
      withCredentialDirLock(credentialDirKey(p), async () => {
        const result = await checkProvider(p, model || undefined, {
          busy: busy.has(p.id),
          // "Check now" may refresh usage early; the usage cache still enforces its backoff.
          forceUsageRefresh: force,
          // Two connections that leave configDir blank share one credentials file; knowing what
          // the others' logins look like lets the write step tell "my CLI rotated this" from
          // "this is someone else's account" instead of silently running as the wrong one.
          otherProviderCredentials: (providers as DBProviderRow[])
            .filter((other) => other.id !== p.id)
            .map((other) => other.credentialsJson),
        });
        await syncRefreshedCredentials(p);
        return result;
      }),
    ),
  );

  const results = checked.map((r) => withLastKnownUsage(r, previousById.get(r.providerId)));

  // checkProvider() doesn't know about the enabled flag — annotate results afterward so the
  // UI can show a "Disabled" chip without treating the provider as unhealthy.
  const enabledById = new Map((providers as DBProviderRow[]).map((p) => [p.id, p.isEnabled]));
  for (const r of results) {
    r.isEnabled = enabledById.get(r.providerId) ?? true;
    // Expired / revoked credentials go to the logs backend as a `ctm.provider.auth_failure` event.
    const authFailure = healthCheckAuthFailure(r);
    if (authFailure) {
      recordProviderAuthFailure({
        provider: { id: r.providerId, name: r.providerName, type: r.providerType },
        source: "health_check",
        reason: authFailure,
      });
      await markProviderAuthFailed(r.providerId);
    } else if (r.authStatus === "ok" && r.livenessStatus === "ok") {
      await clearProviderAuthFailed(r.providerId);
    }
  }

  const cache: HealthCheckCache = {
    results,
    checkedAt: new Date().toISOString(),
  };

  await prisma.setting.upsert({
    where: { key: CACHE_KEY },
    create: { key: CACHE_KEY, value: JSON.stringify(cache) },
    update: { value: JSON.stringify(cache) },
  });

  // Check for low usage warnings and send notifications
  try {
    const notifSettings = await getNotificationSettings(prisma);
    if (notifSettings.onLowUsageWarning && notifSettings.emailEnabled) {
      const appHost = await getAppHost(prisma);
      for (const result of results) {
        if (!result.usageMetrics) continue;
        if (result.isEnabled === false) continue; // don't nag about a provider turned off on purpose

        const utilization = result.usageMetrics.seven_day.utilization;
        const resetTime = new Date(result.usageMetrics.seven_day.resets_at);
        const now = new Date();
        const hoursUntilReset = (resetTime.getTime() - now.getTime()) / (1000 * 60 * 60);

        // Send notification if: utilization > 50% (i.e., < 50% remaining) AND < 48 hours until reset
        if (utilization > 50 && hoursUntilReset < 48 && hoursUntilReset > 0) {
          // Check if we already sent a notification recently (within last 24 hours) to avoid spam
          const lastNotifKey = `notification_low_usage_${result.providerId}_sent_at`;
          const lastNotif = await prisma.setting.findUnique({ where: { key: lastNotifKey } });
          const lastNotifTime = lastNotif ? new Date(lastNotif.value).getTime() : 0;
          const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;

          if (lastNotifTime < oneDayAgo) {
            const resetsAtFormatted = resetTime.toLocaleString(undefined, {
              weekday: "short",
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            });

            await sendLowUsageWarningNotification(
              notifSettings,
              result.providerName,
              utilization,
              Math.ceil(hoursUntilReset),
              resetsAtFormatted,
              appHost,
            );

            // Update the last notification timestamp
            await prisma.setting.upsert({
              where: { key: lastNotifKey },
              create: { key: lastNotifKey, value: new Date().toISOString() },
              update: { value: new Date().toISOString() },
            });
          }
        }
      }
    }
  } catch {
    // Non-fatal — notification failures shouldn't break health checks
  }

  return cache;
}

export async function GET() {
  const settings = await getSettings();
  const [cached, usage, localUsage, recentFailures] = await Promise.all([
    getCachedResults(),
    cachedProviderUsage(),
    localProviderUsage(prisma).catch(() => ({}) as Record<string, LocalProviderUsage>),
    // The provider health page's "Recent errors": failed / timed-out tasks per connection.
    recentProviderFailures(prisma).catch(() => ({})),
  ]);

  // Serve what's cached right away and refresh stale usage figures in the background (one
  // provider after another, deduplicated, never during a rate-limit backoff) — opening the page
  // no longer means a request to the usage API per provider per tab.
  if (settings.enabled) {
    try {
      const cliProviders = (await prisma.aIProvider.findMany({
        where: { type: "cli" },
        select: { id: true, credentialsJson: true, configDir: true },
      })) as { id: string; credentialsJson: string | null; configDir: string | null }[];
      const now = Date.now();
      refreshProviderUsageInBackground(
        cliProviders
          .filter((p) => {
            const next = usage.get(p.id)?.nextRefreshAt;
            return !next || Date.parse(next) <= now;
          })
          .map((p) => ({ id: p.id, accessToken: cliAccessToken(p) })),
      );
    } catch { /* display still works from the cache */ }
  }

  return NextResponse.json({
    enabled: settings.enabled,
    intervalMinutes: settings.intervalMinutes,
    model: settings.model,
    cache: withLiveUsage(cached, usage),
    localUsage,
    recentFailures,
  });
}

export async function POST(req: Request) {
  const settings = await getSettings();

  if (!settings.enabled) {
    return NextResponse.json({ error: "Health checks are disabled" }, { status: 400 });
  }

  // `?force=1` is the "Check now" button. Scheduled polls from open tabs don't re-run checks
  // that another tab (or the last poll) ran recently: they get the cached results instead.
  const force = new URL(req.url).searchParams.get("force") === "1";
  if (!force) {
    const cached = await getCachedResults();
    const age = cached?.checkedAt ? Date.now() - Date.parse(cached.checkedAt) : Infinity;
    if (cached && age < (settings.intervalMinutes * 60_000) / 2) {
      return NextResponse.json(withLiveUsage(cached, await cachedProviderUsage()));
    }
  }

  // Every open tab polls on its own timer and "Check now" can land mid-run; overlapping
  // requests share the run in progress instead of probing every provider a second time.
  const cache = await singleFlight("provider-health-checks", () => runHealthChecks(settings.model, force));
  return NextResponse.json(withLiveUsage(cache, await cachedProviderUsage()));
}

import { prisma } from "@/lib/db";
import { checkProvider, withLastKnownUsage, type HealthCheckCache } from "@/lib/health-check";
import { join } from "path";
import { homedir } from "os";
import { readFile } from "fs/promises";
import { canAdoptDiskCredentials } from "@/lib/providers/cli-credentials";
import { busyProviderIds, credentialDirKey, withCredentialDirLock } from "@/lib/health-check-locks";

const CACHE_KEY = "health_check_results";

interface SyncBackProvider {
  id: string;
  type: string;
  isEnabled: boolean;
  configDir: string | null;
  credentialsJson: string | null;
}

/**
 * Sync any token refresh that happened during a CLI liveness check back to the DB.
 * The liveness check writes DB creds to disk then runs the CLI, which may refresh the OAuth
 * token. Without syncing back, the next write-to-disk overwrites the refreshed token with
 * the stale DB copy and burns the rotated refresh token, causing auth failures.
 * Codex refreshes its login the same way, into auth.json inside CODEX_HOME.
 */
export async function syncRefreshedCredentials(p: SyncBackProvider): Promise<void> {
  if (p.type !== "cli" && p.type !== "codex-cli") return;
  // Nothing was written or spawned for a disabled provider, so there is no refresh of ours
  // to collect — and pulling here would copy whichever *enabled* connection shares the dir
  // onto this row, quietly merging two accounts into one.
  if (!p.isEnabled) return;
  try {
    const isCodex = p.type === "codex-cli";
    const dir = p.configDir?.trim() || join(homedir(), isCodex ? ".codex" : ".claude");
    const credFile = join(dir, isCodex ? "auth.json" : ".credentials.json");
    // Only adopt from a dir this provider owns: what's in a shared dir may be another
    // connection's login, and copying it here is what makes an account swap permanent.
    if (!canAdoptDiskCredentials(dir, p.id)) return;
    const freshCreds = (await readFile(credFile, "utf8")).trim();
    if (freshCreds && freshCreds !== (p.credentialsJson ?? "").trim()) {
      await prisma.aIProvider.update({ where: { id: p.id }, data: { credentialsJson: freshCreds } });
    }
  } catch { /* non-fatal */ }
}


/**
 * Re-run the health check for one provider and replace its entry in the cached results, so a
 * fixed login (e.g. after "Sign in with Claude") stops showing as failing straight away rather
 * than at the next scheduled check. No-op when there is no cache yet or health checks are off.
 */
export async function refreshProviderHealth(providerId: string): Promise<void> {
  const [cacheRow, enabledRow, modelRow] = await Promise.all([
    prisma.setting.findUnique({ where: { key: CACHE_KEY } }),
    prisma.setting.findUnique({ where: { key: "health_check_enabled" } }),
    prisma.setting.findUnique({ where: { key: "health_check_model" } }),
  ]);
  if (!cacheRow?.value || enabledRow?.value === "false") return;

  let cache: HealthCheckCache;
  try {
    cache = JSON.parse(cacheRow.value) as HealthCheckCache;
  } catch {
    return;
  }

  type ProviderRow = Parameters<typeof checkProvider>[0] & { isEnabled: boolean };
  const providers = (await prisma.aIProvider.findMany()) as ProviderRow[];
  const provider = providers.find((p: ProviderRow) => p.id === providerId);
  if (!provider) return;

  // Busy also when a task runs on another connection sharing this config dir: probing would
  // overwrite that task's login on disk. See health-check-locks.ts.
  const running = (
    await prisma.task.findMany({
      where: { status: "running", aiProviderId: { not: null } },
      select: { aiProviderId: true },
    })
  ).map((t: { aiProviderId: string | null }) => t.aiProviderId!);
  const busy = busyProviderIds(providers, running).has(providerId);
  // Same lock as the full run, so this probe never overlaps another one into the same dir.
  const checked = await withCredentialDirLock(credentialDirKey(provider), () =>
    checkProvider(provider, modelRow?.value || undefined, {
      busy,
      // Usually a fresh sign-in, maybe to another account: don't show the cached figures for
      // the rest of their TTL. The usage cache still won't ask during a rate-limit backoff.
      forceUsageRefresh: true,
      otherProviderCredentials: providers.filter((p: ProviderRow) => p.id !== providerId).map((p: ProviderRow) => p.credentialsJson),
    }).then(async (result) => {
      // Keep a token the probe's CLI rotated, or the next write-to-disk burns it.
      await syncRefreshedCredentials(provider);
      return result;
    }),
  );
  checked.isEnabled = provider.isEnabled;

  // Re-read so a full health run that finished meanwhile isn't overwritten wholesale.
  const latestRow = await prisma.setting.findUnique({ where: { key: CACHE_KEY } });
  let latest: HealthCheckCache = cache;
  try {
    if (latestRow?.value) latest = JSON.parse(latestRow.value) as HealthCheckCache;
  } catch { /* keep the copy read above */ }

  // A rate-limited usage fetch keeps the last known figures rather than dropping them.
  const result = withLastKnownUsage(checked, latest.results.find((r) => r.providerId === providerId));

  const results = latest.results.some((r) => r.providerId === providerId)
    ? latest.results.map((r) => (r.providerId === providerId ? result : r))
    : [...latest.results, result];

  await prisma.setting.update({
    where: { key: CACHE_KEY },
    data: { value: JSON.stringify({ ...latest, results }) },
  });
}

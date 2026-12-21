/**
 * Serialisation for provider health checks.
 *
 * A subscription CLI provider (`cli`, `codex-cli`) authenticates from a credentials file in a
 * config dir, and the liveness probe (a) writes the DB copy of the login into that dir and
 * (b) spawns the CLI, which may refresh the OAuth token and rotate the refresh token. Refresh
 * tokens are single-use, so two probes touching the same file at the same time is enough to
 * burn one: the loser gets a genuine `invalid_grant` and the health check reports
 * "Credentials have expired, re-paste in Settings → AI Providers." even though nothing was
 * wrong with the login before the check ran.
 *
 * That used to happen on "Check now" because:
 *  - every provider was probed at once (`Promise.all`), so two connections that leave
 *    `configDir` blank (both `~/.claude`) overwrote each other's credentials and raced the
 *    refresh in the same file;
 *  - every open tab polls the health endpoint on its own timer, and a click could land while
 *    another run was still in flight, so the same provider was probed twice concurrently;
 *  - the "a task is running, skip the probe" guard only looked at the provider itself, not at
 *    other providers whose task was using the same config dir.
 *
 * The helpers here close those gaps: one lock per credentials dir (probes into the same dir run
 * one after another, different dirs still run in parallel) and a single-flight wrapper so
 * overlapping requests share one run instead of starting a second.
 */

import { homedir } from "os";
import { join, resolve } from "path";

interface ProviderDirInfo {
  id: string;
  type: string;
  configDir: string | null;
}

/**
 * The credentials directory a provider's checks read and write, or null for provider types
 * that don't authenticate from a shared file (API keys, PKI). Two providers with the same key
 * share one login file and must never be probed concurrently.
 */
export function credentialDirKey(provider: Pick<ProviderDirInfo, "type" | "configDir">): string | null {
  const dir = provider.configDir?.trim();
  if (provider.type === "cli") return `cli:${resolve(/*turbopackIgnore: true*/ dir || join(homedir(), ".claude"))}`;
  if (provider.type === "codex-cli") {
    // Mirrors resolveCodexHome(): an explicit configDir, else ~/.codex.
    return `codex-cli:${resolve(/*turbopackIgnore: true*/ dir || join(homedir(), ".codex"))}`;
  }
  return null;
}

/**
 * Providers whose liveness probe must be skipped because a running task holds their
 * credentials dir — either directly (a task runs on that provider) or through another
 * connection that shares the same config dir. Probing then would overwrite the running task's
 * login on disk and race its token refresh.
 */
export function busyProviderIds(providers: ProviderDirInfo[], runningProviderIds: Iterable<string>): Set<string> {
  const running = new Set(runningProviderIds);
  const busyDirs = new Set<string>();
  for (const p of providers) {
    if (!running.has(p.id)) continue;
    const key = credentialDirKey(p);
    if (key) busyDirs.add(key);
  }
  const busy = new Set<string>();
  for (const p of providers) {
    if (running.has(p.id)) {
      busy.add(p.id);
      continue;
    }
    const key = credentialDirKey(p);
    if (key && busyDirs.has(key)) busy.add(p.id);
  }
  return busy;
}

// Kept on globalThis so Next.js dev-mode module reloads (and separate route bundles importing
// this file) still share one set of locks within the process.
const g = globalThis as typeof globalThis & {
  __ctmCredentialDirLocks?: Map<string, Promise<unknown>>;
  __ctmSingleFlight?: Map<string, Promise<unknown>>;
};
const dirLocks = (g.__ctmCredentialDirLocks ??= new Map());
const inFlight = (g.__ctmSingleFlight ??= new Map());

/**
 * Run `fn` while holding the lock for `key`. Calls with the same key run one after another in
 * call order; a null key isn't locked at all. A failing `fn` doesn't block the next caller.
 */
export function withCredentialDirLock<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  const previous = dirLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  dirLocks.set(key, tail);
  void tail.then(() => {
    if (dirLocks.get(key) === tail) dirLocks.delete(key);
  });
  return run;
}

/**
 * Share one in-flight execution of `fn` between overlapping callers with the same key: a
 * caller that arrives while a run is in progress gets that run's result instead of starting
 * another. The next call after it settles starts fresh.
 */
export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const run = (async () => fn())();
  inFlight.set(key, run);
  void run.catch(() => {}).then(() => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  });
  return run;
}

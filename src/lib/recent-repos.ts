// Recently used repositories that aren't saved on the Repositories page — pure half.
//
// list_repositories (MCP + the assistant chat) returns them next to the saved repos, and
// the chat's create_tasks resolves names against them, so a repo the user ran tasks on
// but never saved can still be found by name. They're built from the repos on recent
// tasks (TaskRepo rows, newest task first — loaded in src/lib/repo-service.ts) and
// deduplicated against the saved repos and each other by normalizeScope(), so the SSH and
// HTTPS forms of a URL and a trailing `.git` count as one repo.
import { normalizeScope } from "./git-urls";

/** How far back a task counts as "recent use". */
export const RECENT_REPO_DAYS = 90;
/** Most recently used unsaved repos returned. */
export const RECENT_REPO_LIMIT = 20;

/** One repo of one task, newest task first. */
export interface RecentRepoRow {
  url: string;
  alias: string;
  branch: string | null;
  usedAt: Date;
}

/**
 * An unsaved repo as list_repositories returns it. `saved: false` marks it; it has no
 * per-repo defaults (and none are faked) — only what recent tasks tell us.
 */
export interface RecentRepository {
  url: string;
  alias: string;
  saved: false;
  /** When the newest task using it was created (ISO 8601). */
  lastUsedAt: string;
  /** The branch the newest task using it set, null when it used the default branch. */
  lastBranch: string | null;
  /** How many of the scanned recent tasks used it. */
  recentTaskCount: number;
}

/**
 * Groups task-repo rows into unsaved recent repos: drops rows matching a saved repo (by
 * normalised URL), merges URL forms of one repo (the newest row's URL, alias and branch
 * win), orders by last use (newest first) and keeps at most `limit`.
 */
export function buildRecentRepositories(
  rows: RecentRepoRow[],
  savedUrls: string[],
  limit: number = RECENT_REPO_LIMIT,
): RecentRepository[] {
  const saved = new Set(savedUrls.map((u) => normalizeScope(u)));
  const byScope = new Map<string, RecentRepository>();
  const sorted = [...rows].sort((a, b) => b.usedAt.getTime() - a.usedAt.getTime());
  for (const row of sorted) {
    const url = row.url?.trim();
    if (!url) continue;
    const scope = normalizeScope(url);
    if (saved.has(scope)) continue;
    const existing = byScope.get(scope);
    if (existing) {
      existing.recentTaskCount++;
      continue;
    }
    byScope.set(scope, {
      url,
      alias: row.alias?.trim() || deriveAlias(url),
      saved: false,
      lastUsedAt: row.usedAt.toISOString(),
      lastBranch: row.branch?.trim() || null,
      recentTaskCount: 1,
    });
  }
  return [...byScope.values()].slice(0, Math.max(0, limit));
}

/** Same rule as deriveAlias() in src/lib/repos.ts (which loads the DB, so isn't imported here). */
function deriveAlias(url: string): string {
  return url.split(/[/:]/).pop()?.replace(/\.git$/, "") || "repo";
}

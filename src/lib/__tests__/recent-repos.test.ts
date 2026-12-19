// Pure half of the recently-used-unsaved repositories listing (src/lib/recent-repos.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RECENT_REPO_LIMIT, buildRecentRepositories, type RecentRepoRow } from "../recent-repos";

const at = (minutesAgo: number) => new Date(Date.UTC(2026, 11, 19, 12, 0) - minutesAgo * 60_000);
const row = (url: string, alias: string, minutesAgo: number, branch: string | null = null): RecentRepoRow => ({ url, alias, branch, usedAt: at(minutesAgo) });

test("drops saved repos in any URL form (SSH vs HTTPS, trailing .git, host case)", () => {
  const out = buildRecentRepositories(
    [
      row("git@github.com:acme/api.git", "api", 1),
      row("https://GitHub.com/acme/web", "web", 2),
      row("https://github.com/joe/new.git", "new", 3),
    ],
    ["https://github.com/acme/api", "git@github.com:acme/web.git"],
  );
  assert.deepEqual(out.map((r) => r.alias), ["new"]);
});

test("merges URL forms of one repo; the newest use wins url, alias and branch", () => {
  const out = buildRecentRepositories(
    [
      row("https://github.com/joe/app.git", "old-alias", 30, "main"),
      row("git@github.com:joe/app.git", "app", 5, "fix/bug"),
      row("https://github.com/joe/app", "app", 10),
    ],
    [],
  );
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    url: "git@github.com:joe/app.git",
    alias: "app",
    saved: false,
    lastUsedAt: at(5).toISOString(),
    lastBranch: "fix/bug",
    recentTaskCount: 3,
  });
});

test("orders by last use regardless of input order and caps the count", () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(`https://github.com/joe/r${i}.git`, `r${i}`, 30 - i));
  const out = buildRecentRepositories(rows, []);
  assert.equal(out.length, RECENT_REPO_LIMIT);
  assert.equal(out[0].alias, "r29");
  assert.equal(out[RECENT_REPO_LIMIT - 1].alias, "r10");
  assert.deepEqual(buildRecentRepositories(rows, [], 2).map((r) => r.alias), ["r29", "r28"]);
});

test("derives a missing alias from the URL and skips blank URLs", () => {
  const out = buildRecentRepositories([row("  ", "x", 1), row("https://github.com/joe/tool.git", "", 2)], []);
  assert.deepEqual(out.map((r) => r.alias), ["tool"]);
});

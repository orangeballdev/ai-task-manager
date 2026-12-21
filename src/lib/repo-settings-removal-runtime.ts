// The one-time data side of removing per-repository default connectors, suggested-task scans
// and repository-scoped approval rules (see docs/architecture/approval-rules.md and
// docs/architecture/repo-defaults.md). Run by the worker at startup and, before they read
// anything, by every approval-rule read (loadRulesForTask, list/update/delete), so a gate never
// runs while an old repository rule is still unconverted.
//
// 1. Repository rules → agent + global rules (the plan: src/lib/repo-rule-conversion.ts). Each
//    row is claimed (scope "repository" → CONVERTING_SCOPE) by one process, its replacements are
//    created, then it is deleted. A process that sees rows another one is converting waits for
//    them; if conversion fails, this throws, and the worker's gates refuse to start tasks
//    rather than run them unprotected. The log is printed and kept in the Setting
//    REPO_RULE_CONVERSION_NOTICE_KEY, shown once on Settings → Rules & Permissions.
// 2. Saved repos: the removed keys are dropped from the stored presets (reads ignore them anyway).
// (Leftover suggestion scans are closed by the SQL migration 20261222150000_remove_repo_settings,
// which also explains why no columns are dropped.)
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { SAVED_REPOS_SETTING_KEY, getSavedRepos, setSavedRepos } from "./repos";
import { REMOVED_REPO_SETTINGS } from "./repo-service";
import { REMOVED_REPOSITORY_SCOPE } from "./approval-rules";
import { planRepoRuleConversion, type LegacyRepoRule } from "./repo-rule-conversion";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** Scope of a repository rule while one process converts it. */
export const CONVERTING_SCOPE = "repository_converting";
/** A claim older than this is from a process that died mid-conversion and is taken over. */
const STALE_CLAIM_MS = 10 * 60_000;
/** How long to wait for another process's conversion before failing closed. */
const WAIT_FOR_OTHERS_MS = 15_000;

export const REPO_RULE_CONVERSION_NOTICE_KEY = "repo_rule_conversion_notice";

export interface ConversionNotice {
  convertedAt: string;
  lines: string[];
}

let cleanupDone = false;

/** Step 2, once per process. Failures are logged, not thrown (it guards nothing). */
async function cleanupOnce(db: Db): Promise<void> {
  if (cleanupDone) return;
  cleanupDone = true;
  try {
    const row: { value: string } | null = await db.setting.findUnique({ where: { key: SAVED_REPOS_SETTING_KEY } });
    if (row?.value && Object.keys(REMOVED_REPO_SETTINGS).concat("suggestionsEnabledAt").some((k) => row.value.includes(`"${k}"`))) {
      // getSavedRepos() drops unknown keys; writing the result back removes them for good.
      await setSavedRepos(await getSavedRepos(db), db);
    }
  } catch (err) {
    console.error("Cleaning removed settings out of saved repositories failed:", err);
  }
}

async function appendNotice(db: Db, lines: string[]): Promise<void> {
  const row: { value: string } | null = await db.setting.findUnique({ where: { key: REPO_RULE_CONVERSION_NOTICE_KEY } });
  let prev: string[] = [];
  try {
    const parsed = row?.value ? (JSON.parse(row.value) as ConversionNotice) : null;
    if (parsed && Array.isArray(parsed.lines)) prev = parsed.lines;
  } catch {
    /* replaced below */
  }
  const value = JSON.stringify({ convertedAt: new Date().toISOString(), lines: [...prev, ...lines] } satisfies ConversionNotice);
  await db.setting.upsert({ where: { key: REPO_RULE_CONVERSION_NOTICE_KEY }, create: { key: REPO_RULE_CONVERSION_NOTICE_KEY, value }, update: { value } });
}

/** Converts this process's share of the repository rules. Returns the log lines (empty when none). */
export async function convertRepositoryRules(db: Db = prisma, now: Date = new Date()): Promise<string[]> {
  const left: number = await db.approvalRule.count({ where: { scope: { in: [REMOVED_REPOSITORY_SCOPE, CONVERTING_SCOPE] } } });
  if (left === 0) return [];
  const stale = new Date(now.getTime() - STALE_CLAIM_MS);
  const candidates: (LegacyRepoRule & { scope: string; updatedAt: Date })[] = await db.approvalRule.findMany({
    where: { OR: [{ scope: REMOVED_REPOSITORY_SCOPE }, { scope: CONVERTING_SCOPE, updatedAt: { lt: stale } }] },
    orderBy: { createdAt: "asc" },
  });
  const mine: typeof candidates = [];
  for (const r of candidates) {
    const claim = await db.approvalRule.updateMany({ where: { id: r.id, scope: r.scope, updatedAt: r.updatedAt }, data: { scope: CONVERTING_SCOPE } });
    if (claim.count === 1) mine.push(r);
  }
  let lines: string[] = [];
  if (mine.length > 0) {
    const [agents, existing, repos] = await Promise.all([
      db.agent.findMany({ select: { id: true, name: true, repos: true } }),
      db.approvalRule.findMany({ where: { scope: { in: ["global", "agent"] } }, select: { scope: true, agentId: true, action: true, effect: true, config: true, enabled: true } }),
      getSavedRepos(db),
    ]);
    const names = Object.fromEntries(repos.map((r) => [normalizeScope(r.url), r.alias]));
    const plan = planRepoRuleConversion(mine, agents, existing, names);
    for (const c of plan.creates) {
      await db.approvalRule.create({
        data: { scope: c.scope, scopeKey: "", repoUrl: null, agentId: c.agentId, action: c.action, effect: c.effect, config: c.config, note: c.note, enabled: c.enabled, createdByUserId: c.createdByUserId },
      });
    }
    await db.approvalRule.deleteMany({ where: { id: { in: mine.map((r) => r.id) }, scope: CONVERTING_SCOPE } });
    lines = plan.log;
    for (const l of lines) console.log(`Approval rules: ${l}`);
    await appendNotice(db, lines).catch((err: unknown) => console.error("Saving the approval-rule conversion notice failed:", err));
  }
  // Rows another process is converting: wait for them, so no gate runs without their protection.
  const deadline = Date.now() + WAIT_FOR_OTHERS_MS;
  while ((await db.approvalRule.count({ where: { scope: { in: [REMOVED_REPOSITORY_SCOPE, CONVERTING_SCOPE] } } })) > 0) {
    if (Date.now() > deadline) throw new Error("Old repository approval rules are still being converted; try again shortly.");
    await new Promise((r) => setTimeout(r, 250));
  }
  return lines;
}

/**
 * Makes sure the removed repository settings are gone: converts any repository rule left (throws
 * if that fails) and, once per process, cleans the removed keys out of the saved repos.
 * Cheap after the first call: one indexed count.
 */
export async function ensureRepoSettingsRemoved(db: Db = prisma): Promise<void> {
  await cleanupOnce(db);
  await convertRepositoryRules(db);
}

/** The conversion log for the one-time notice, or null once dismissed / when nothing was converted. */
export async function getRepoRuleConversionNotice(db: Db = prisma): Promise<ConversionNotice | null> {
  const row: { value: string } | null = await db.setting.findUnique({ where: { key: REPO_RULE_CONVERSION_NOTICE_KEY } });
  if (!row?.value) return null;
  try {
    const n = JSON.parse(row.value) as ConversionNotice;
    return Array.isArray(n.lines) && n.lines.length > 0 ? { convertedAt: String(n.convertedAt ?? ""), lines: n.lines.map(String) } : null;
  } catch {
    return null;
  }
}

export async function dismissRepoRuleConversionNotice(db: Db = prisma): Promise<void> {
  await db.setting.deleteMany({ where: { key: REPO_RULE_CONVERSION_NOTICE_KEY } });
}

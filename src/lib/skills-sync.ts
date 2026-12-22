// Skills Library — Git sync. Watched repositories are pulled (never pushed: the checkout's
// push URL is disabled, and nothing here commits) into a cache under SKILL_REPOS_PATH
// (default <cwd>/data/skill-repos), every SKILL.md under the configured subdirectory is
// parsed, and the repo's skills are upserted/deleted to match (planSkillSync() in skills.ts).
//
// Runs from the worker on each repo's interval (syncDueSkillRepos) and from the app on
// "Sync now" (POST /api/skill-repos/[id]/sync). Concurrent syncs of one repo — two workers,
// or a click during a scheduled run — are prevented by claiming the row (lastSyncStatus →
// "syncing") with a conditional update. Credentials come from Settings → Git, the same
// secrets task clones use; they're passed per command and never written to the checkout.
import fs from "fs/promises";
import path from "path";
import { simpleGit, type SimpleGit } from "simple-git";
import { prisma } from "@/lib/db";
import { loadGitCredentials, injectToken, isSshUrl, type GitCredentials } from "@/lib/git-auth";
import { gitOptions, safeEnv } from "@/lib/git";
import {
  SKILL_FILE_NAME,
  describeSyncProblems,
  isSyncDue,
  planSkillSync,
  redactGitError,
  summarizeSyncPlan,
  type SkillFileEntry,
  type SkillSyncPlan,
} from "@/lib/skills";
import type { Db, SkillRepoRecord } from "@/lib/skills-store";
import { GIT_ROOT_SKILL_DIRS, checkSkillFileFits, normalizeSkillFilePath, type SkillFileRecord } from "@/lib/skill-files";
import { hashFile, removeSkillFileBytes, removeSkillFilesDir, storeSkillFileCopy } from "@/lib/skill-files-disk";

export function getSkillReposDir(): string {
  const configured = process.env.SKILL_REPOS_PATH?.trim();
  return path.resolve(/*turbopackIgnore: true*/ configured || path.join(process.cwd(), "data/skill-repos"));
}

/** Limits on what a sync reads, so a huge repo can't exhaust memory. */
const MAX_SKILL_FILES = 500;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_WALK_DEPTH = 8;

// ---------------------------------------------------------------------------
// Reading the checkout
// ---------------------------------------------------------------------------

/** Every SKILL.md (case-insensitive) under `subdirectory` of the checkout at `root`. */
export async function collectSkillFiles(root: string, subdirectory: string): Promise<SkillFileEntry[]> {
  const start = path.join(root, subdirectory);
  const rootReal = await fs.realpath(root);
  const out: SkillFileEntry[] = [];
  try {
    const stat = await fs.stat(start);
    if (!stat.isDirectory()) throw new Error(`"${subdirectory}" is not a directory in the repository`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Directory "${subdirectory}" doesn't exist on this branch`);
    }
    throw err;
  }

  async function walk(dir: string, depth: number) {
    if (depth > MAX_WALK_DEPTH || out.length >= MAX_SKILL_FILES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      // Symlinks are skipped: one pointing outside the checkout could leak host files.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase() === SKILL_FILE_NAME.toLowerCase()) {
        const real = await fs.realpath(full);
        if (!real.startsWith(rootReal + path.sep)) continue;
        const { size } = await fs.stat(full);
        if (size > MAX_SKILL_FILE_BYTES) continue;
        out.push({ repoPath: path.relative(root, full).split(path.sep).join("/"), text: await fs.readFile(full, "utf8") });
        if (out.length >= MAX_SKILL_FILES) return;
      }
    }
  }
  await walk(start, 0);
  return out;
}

/** A file in a skill's folder that becomes one of its attachments. */
export interface SkillAttachmentEntry {
  /** Relative to the skill's folder. */
  path: string;
  absPath: string;
  size: number;
  executable: boolean;
}

/**
 * The files that belong to the skill at `repoPath`: everything in its folder except hidden
 * files, node_modules, symlinks and subfolders that are skills themselves. A SKILL.md at the
 * repository's root only takes the conventional folders (GIT_ROOT_SKILL_DIRS), not the whole
 * repository. Files over the limits are reported in `problems` and left out.
 */
export async function collectSkillAttachments(
  root: string,
  repoPath: string,
): Promise<{ files: SkillAttachmentEntry[]; problems: SkillSyncPlan["problems"] }> {
  const files: SkillAttachmentEntry[] = [];
  const problems: SkillSyncPlan["problems"] = [];
  const folder = path.posix.dirname(repoPath);
  const base = path.join(root, folder);
  const atRepoRoot = folder === ".";
  const isSkillFile = (name: string) => name.toLowerCase() === SKILL_FILE_NAME.toLowerCase();

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_WALK_DEPTH) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    if (depth > 0 && entries.some((e) => e.isFile() && isSkillFile(e.name))) return; // another skill
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0 && atRepoRoot && !GIT_ROOT_SKILL_DIRS.includes(entry.name.toLowerCase())) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || (depth === 0 && (atRepoRoot || isSkillFile(entry.name)))) continue;
      const stat = await fs.stat(full);
      const rel = path.relative(base, full).split(path.sep).join("/");
      const normalized = normalizeSkillFilePath(rel);
      const error = normalized.ok ? checkSkillFileFits(files, normalized.value, stat.size) : normalized.error;
      if (error || !normalized.ok) problems.push({ repoPath: path.relative(root, full).split(path.sep).join("/"), error: error ?? "" });
      else files.push({ path: normalized.value, absPath: full, size: stat.size, executable: (stat.mode & 0o111) !== 0 });
    }
  }
  await walk(base, 0);
  return { files, problems };
}

/** Makes a Git skill's attachments match `files`. Returns how many were added, changed or removed. */
async function syncSkillAttachments(skillId: string, files: SkillAttachmentEntry[], db: Db): Promise<number> {
  const rows: SkillFileRecord[] = await db.skillFile.findMany({ where: { skillId } });
  const wanted = new Set(files.map((f) => f.path));
  let changed = 0;
  // Removals first: a renamed file may differ only in case, or take over a folder's name.
  for (const row of rows.filter((r) => !wanted.has(r.path))) {
    await db.skillFile.delete({ where: { id: row.id } });
    await removeSkillFileBytes(row);
    changed++;
  }
  for (const f of files) {
    const row = rows.find((r) => r.path === f.path);
    const sha256 = await hashFile(f.absPath);
    if (row && row.sha256 === sha256 && row.executable === f.executable) continue;
    const data = { size: f.size, sha256, executable: f.executable };
    if (row) {
      await storeSkillFileCopy(row, f.absPath);
      await db.skillFile.update({ where: { id: row.id }, data });
    } else {
      const created: SkillFileRecord = await db.skillFile.create({ data: { skillId, path: f.path, ...data } });
      try {
        await storeSkillFileCopy(created, f.absPath);
      } catch (err) {
        // Without the row, the next sync tries again.
        await db.skillFile.delete({ where: { id: created.id } });
        throw err;
      }
    }
    changed++;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Applying a sync to the DB
// ---------------------------------------------------------------------------

export interface SkillSyncOutcome {
  plan: SkillSyncPlan;
  summary: string;
  /** Files that were skipped (parse errors, name clashes), or null. */
  warning: string | null;
}

/**
 * Upserts/deletes one repo's skills to match the files found at `commitSha`. Pure planning
 * is planSkillSync(); this only loads its inputs and writes the result. Deletes go first,
 * so a skill whose file moved (same name, new path) can be re-created under its name. With
 * `root` (the checkout) each skill's attached files are synced too.
 */
export async function applySkillSync(
  repo: Pick<SkillRepoRecord, "id" | "url">,
  files: SkillFileEntry[],
  commitSha: string,
  db: Db = prisma,
  root?: string,
): Promise<SkillSyncOutcome> {
  const existing = await db.skill.findMany({ where: { repoId: repo.id } });
  const others: { name: string; source: string; repoUrl: string | null }[] = await db.skill.findMany({
    where: { OR: [{ repoId: null }, { repoId: { not: repo.id } }] },
    select: { name: true, source: true, repoUrl: true },
  });
  const takenNames = new Map(
    others.map((s) => [s.name, s.source === "git" ? `a skill synced from ${s.repoUrl ?? "another repository"}` : "a manual skill"]),
  );
  const plan = planSkillSync({ repoUrl: repo.url, files, existing, takenNames });

  if (plan.delete.length) await db.skill.deleteMany({ where: { id: { in: plan.delete }, repoId: repo.id } });
  for (const id of plan.delete) await removeSkillFilesDir(id);
  for (const s of plan.update) {
    await db.skill.update({
      where: { id: s.id },
      data: { name: s.name, description: s.description, content: s.content, repoPath: s.repoPath, repoUrl: repo.url, commitSha },
    });
  }
  for (const s of plan.create) {
    await db.skill.create({
      data: { ...s, source: "git", repoId: repo.id, repoUrl: repo.url, commitSha },
    });
  }

  let attachmentsChanged = 0;
  if (root) {
    // A skill whose SKILL.md was skipped keeps its attachments as they were, like its text.
    const skipped = new Set(plan.problems.map((p) => p.repoPath));
    const skills: { id: string; repoPath: string }[] = await db.skill.findMany({
      where: { repoId: repo.id },
      select: { id: true, repoPath: true },
      orderBy: { repoPath: "asc" },
    });
    for (const skill of skills.filter((s) => !skipped.has(s.repoPath))) {
      const found = await collectSkillAttachments(root, skill.repoPath);
      plan.problems.push(...found.problems);
      const changed = await syncSkillAttachments(skill.id, found.files, db);
      if (changed) await db.skill.update({ where: { id: skill.id }, data: { commitSha } });
      attachmentsChanged += changed;
    }
  }
  const summary = summarizeSyncPlan(plan)
    + (attachmentsChanged ? `, ${attachmentsChanged} attached file${attachmentsChanged === 1 ? "" : "s"} changed` : "");
  return { plan, summary, warning: describeSyncProblems(plan.problems) };
}

// ---------------------------------------------------------------------------
// Git (pull-only)
// ---------------------------------------------------------------------------

/** A push URL git can't use, so even a manual `git push` in the cache dir goes nowhere. */
const NO_PUSH_URL = "no-push://skills-sync-is-pull-only";

function gitFor(dir: string | undefined, url: string, creds: GitCredentials): SimpleGit {
  if (isSshUrl(url)) {
    return simpleGit(gitOptions({ baseDir: dir, config: [`core.sshCommand=${creds.sshCommand}`], unsafe: { allowUnsafeSshCommand: true } })).env(safeEnv());
  }
  return simpleGit(gitOptions({ baseDir: dir })).env(safeEnv());
}

/** The URL to fetch from: HTTPS gets the Settings → Git token injected (never stored). */
function authedUrl(url: string, creds: GitCredentials): string {
  return url.startsWith("https://") && creds.token ? injectToken(url, creds.token) : url;
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(() => true, () => false);
}

/**
 * Brings the cached checkout of `repo` up to date with origin/<branch> and returns its
 * path and HEAD commit. Pulls into an existing checkout (fetch + hard reset, so local
 * state can never diverge); clones fresh when there's none or the pull fails.
 */
export async function checkoutSkillRepo(
  repo: Pick<SkillRepoRecord, "id" | "url" | "branch">,
  creds: GitCredentials,
): Promise<{ dir: string; commitSha: string }> {
  const dir = path.join(/*turbopackIgnore: true*/ getSkillReposDir(), repo.id);
  const remote = authedUrl(repo.url, creds);

  if (await exists(path.join(dir, ".git"))) {
    try {
      const git = gitFor(dir, repo.url, creds);
      const origin = (await git.remote(["get-url", "origin"]))?.trim();
      if (origin !== repo.url) throw new Error("origin changed");
      await git.fetch([remote, `+refs/heads/${repo.branch}:refs/remotes/origin/${repo.branch}`, "--depth", "1", "--no-tags"]);
      await git.raw(["reset", "--hard", `origin/${repo.branch}`]);
      await git.raw(["clean", "-ffdx"]);
      return { dir, commitSha: (await git.revparse(["HEAD"])).trim() };
    } catch {
      // Fall through to a fresh clone.
    }
  }

  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await gitFor(undefined, repo.url, creds).clone(remote, dir, ["--depth", "1", "--single-branch", "--branch", repo.branch, "--no-tags"]);
  const git = gitFor(dir, repo.url, creds);
  // The clone URL may carry the token: replace it with the plain URL so it's never on disk.
  await git.remote(["set-url", "origin", repo.url]);
  await git.remote(["set-url", "--push", "origin", NO_PUSH_URL]);
  return { dir, commitSha: (await git.revparse(["HEAD"])).trim() };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface SyncRepoResult {
  ok: boolean;
  status: "success" | "warning" | "error" | "busy" | "not_found";
  message: string;
  commitSha?: string;
}

export interface SyncDeps {
  db?: Db;
  /** Replaces the Git step (tests). */
  checkout?: (repo: SkillRepoRecord) => Promise<{ dir: string; commitSha: string }>;
  now?: () => Date;
}

/**
 * Syncs one watched repository and records the outcome on it (lastSyncedAt, status, error,
 * commit). Never throws: failures are stored and returned so the UI can show them.
 */
export async function syncSkillRepo(id: string, deps: SyncDeps = {}): Promise<SyncRepoResult> {
  const db = deps.db ?? prisma;
  const now = deps.now ?? (() => new Date());
  const repo: SkillRepoRecord | null = await db.skillRepo.findUnique({ where: { id } });
  if (!repo) return { ok: false, status: "not_found", message: "Repository not found" };

  // Claim it. A sync stuck in "syncing" for 30+ minutes (process died) can be re-claimed.
  const staleBefore = new Date(now().getTime() - 30 * 60_000);
  const claimed = await db.skillRepo.updateMany({
    where: { id, OR: [{ lastSyncStatus: { not: "syncing" } }, { updatedAt: { lt: staleBefore } }] },
    data: { lastSyncStatus: "syncing" },
  });
  if (claimed.count === 0) return { ok: false, status: "busy", message: "A sync of this repository is already running" };

  try {
    let checkout = deps.checkout;
    if (!checkout) {
      // Skills repos are instance-wide, so they use the shared Settings → Git key.
      const creds = await loadGitCredentials();
      checkout = (r) => checkoutSkillRepo(r, creds);
    }
    const { dir, commitSha } = await checkout(repo);
    const files = await collectSkillFiles(dir, repo.subdirectory);
    const outcome = await applySkillSync(repo, files, commitSha, db, dir);
    const status = outcome.warning ? "warning" : "success";
    await db.skillRepo.update({
      where: { id },
      data: { lastSyncedAt: now(), lastSyncStatus: status, lastSyncError: outcome.warning, lastCommitSha: commitSha },
    });
    return { ok: true, status, message: outcome.warning ? `${outcome.summary}. ${outcome.warning}` : outcome.summary, commitSha };
  } catch (err) {
    const message = redactGitError(err instanceof Error ? err.message : String(err));
    // lastSyncedAt is set on failure too, so a broken repo is retried on its interval
    // rather than on every worker poll.
    await db.skillRepo.update({
      where: { id },
      data: { lastSyncedAt: now(), lastSyncStatus: "error", lastSyncError: message },
    }).catch(() => {});
    return { ok: false, status: "error", message };
  }
}

/** Syncs every enabled repo whose interval has elapsed, one at a time. Called from the worker loop. */
export async function syncDueSkillRepos(deps: SyncDeps = {}): Promise<SyncRepoResult[]> {
  const db = deps.db ?? prisma;
  const now = (deps.now ?? (() => new Date()))();
  const repos: SkillRepoRecord[] = await db.skillRepo.findMany({ where: { enabled: true } });
  const results: SyncRepoResult[] = [];
  for (const repo of repos.filter((r) => isSyncDue(r, now))) {
    results.push(await syncSkillRepo(repo.id, deps));
  }
  return results;
}

// Skills Library — the DB half. Every caller (REST routes, MCP tools, the Git sync) goes
// through these functions, so the read-only rule for Git-sourced skills and the unique-name
// rule are enforced in one place. Each takes the Prisma client as an optional last argument
// so tests can hand in a throwaway database.
import { prisma } from "@/lib/db";
import {
  GIT_SKILL_READ_ONLY,
  duplicateSkillNameError,
  filterSkills,
  isReadOnlySkill,
  parseSkillInput,
  parseSkillRepoInput,
  type SkillListFilter,
  type SkillRecord,
} from "@/lib/skills";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = any;

/** Outcome of a skill mutation: `status` is the HTTP status a route answers with. */
export type SkillResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 403 | 404 | 409; error: string };

function fail(status: 400 | 403 | 404 | 409, error: string): { ok: false; status: 400 | 403 | 404 | 409; error: string } {
  return { ok: false, status, error };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

export async function listSkills(filter: SkillListFilter = {}, db: Db = prisma): Promise<SkillRecord[]> {
  const rows: SkillRecord[] = await db.skill.findMany({
    where: filter.source ? { source: filter.source } : undefined,
    orderBy: { name: "asc" },
  });
  // Search is done here rather than in SQL so it's case-insensitive on SQLite for non-ASCII too.
  return filterSkills(rows, filter);
}

/** Looks a skill up by id, falling back to its (unique) name — agents usually know the name. */
export async function findSkill(idOrName: string, db: Db = prisma): Promise<SkillRecord | null> {
  return (await db.skill.findUnique({ where: { id: idOrName } })) ?? (await db.skill.findUnique({ where: { name: idOrName } }));
}

export async function createSkill(body: unknown, db: Db = prisma): Promise<SkillResult<SkillRecord>> {
  const input = parseSkillInput(body, false);
  if (!input.ok) return fail(400, input.error);
  if (await db.skill.findUnique({ where: { name: input.value.name } })) {
    return fail(409, duplicateSkillNameError(input.value.name));
  }
  try {
    const skill = await db.skill.create({ data: { ...input.value, source: "manual" } });
    return { ok: true, value: skill };
  } catch (err) {
    if (isUniqueViolation(err)) return fail(409, duplicateSkillNameError(input.value.name));
    throw err;
  }
}

export async function updateSkill(idOrName: string, body: unknown, db: Db = prisma): Promise<SkillResult<SkillRecord>> {
  const existing = await findSkill(idOrName, db);
  if (!existing) return fail(404, "Skill not found");
  if (isReadOnlySkill(existing)) return fail(403, GIT_SKILL_READ_ONLY);
  const input = parseSkillInput(body, true);
  if (!input.ok) return fail(400, input.error);
  if (input.value.name && input.value.name !== existing.name) {
    if (await db.skill.findUnique({ where: { name: input.value.name } })) {
      return fail(409, duplicateSkillNameError(input.value.name));
    }
  }
  try {
    const skill = await db.skill.update({ where: { id: existing.id }, data: input.value });
    return { ok: true, value: skill };
  } catch (err) {
    if (isUniqueViolation(err)) return fail(409, duplicateSkillNameError(input.value.name ?? existing.name));
    throw err;
  }
}

export async function deleteSkill(idOrName: string, db: Db = prisma): Promise<SkillResult<{ id: string; name: string }>> {
  const existing = await findSkill(idOrName, db);
  if (!existing) return fail(404, "Skill not found");
  if (isReadOnlySkill(existing)) {
    return fail(403, `${GIT_SKILL_READ_ONLY} To remove it, delete its file from the repository or stop watching the repository.`);
  }
  await db.skill.delete({ where: { id: existing.id } });
  return { ok: true, value: { id: existing.id, name: existing.name } };
}

// ---------------------------------------------------------------------------
// Watched repositories
// ---------------------------------------------------------------------------

export interface SkillRepoRecord {
  id: string;
  url: string;
  branch: string;
  subdirectory: string;
  intervalMinutes: number;
  enabled: boolean;
  lastSyncedAt: Date | null;
  lastSyncStatus: string;
  lastSyncError: string | null;
  lastCommitSha: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function listSkillRepos(db: Db = prisma): Promise<(SkillRepoRecord & { skillCount: number })[]> {
  const repos = await db.skillRepo.findMany({ orderBy: { createdAt: "asc" }, include: { _count: { select: { skills: true } } } });
  return repos.map(({ _count, ...r }: SkillRepoRecord & { _count: { skills: number } }) => ({ ...r, skillCount: _count.skills }));
}

const DUPLICATE_REPO = "This repository, branch and subdirectory are already being watched.";

export async function createSkillRepo(body: unknown, db: Db = prisma): Promise<SkillResult<SkillRepoRecord>> {
  const input = parseSkillRepoInput(body, false);
  if (!input.ok) return fail(400, input.error);
  try {
    return { ok: true, value: await db.skillRepo.create({ data: input.value }) };
  } catch (err) {
    if (isUniqueViolation(err)) return fail(409, DUPLICATE_REPO);
    throw err;
  }
}

export async function updateSkillRepo(id: string, body: unknown, db: Db = prisma): Promise<SkillResult<SkillRepoRecord>> {
  const existing = await db.skillRepo.findUnique({ where: { id } });
  if (!existing) return fail(404, "Repository not found");
  const input = parseSkillRepoInput(body, true);
  if (!input.ok) return fail(400, input.error);
  // Pointing the watch somewhere else makes the next sync due straight away.
  const moved = (["url", "branch", "subdirectory"] as const).some((k) => input.value[k] !== undefined && input.value[k] !== existing[k]);
  try {
    const repo = await db.skillRepo.update({
      where: { id },
      data: { ...input.value, ...(moved && { lastSyncedAt: null }) },
    });
    return { ok: true, value: repo };
  } catch (err) {
    if (isUniqueViolation(err)) return fail(409, DUPLICATE_REPO);
    throw err;
  }
}

/** Stops watching a repository; its skills are removed with it (FK cascade). */
export async function deleteSkillRepo(id: string, db: Db = prisma): Promise<SkillResult<{ id: string; removedSkills: number }>> {
  const existing = await db.skillRepo.findUnique({ where: { id } });
  if (!existing) return fail(404, "Repository not found");
  const removedSkills: number = await db.skill.count({ where: { repoId: id } });
  await db.skill.deleteMany({ where: { repoId: id } });
  await db.skillRepo.delete({ where: { id } });
  return { ok: true, value: { id, removedSkills } };
}

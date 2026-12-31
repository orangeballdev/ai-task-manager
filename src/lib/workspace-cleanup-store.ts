/** Finds and frees finished tasks' repository clones — rules in workspace-cleanup.ts. */
import { agentBaseEnv } from "./agent-env";
import { sandboxCommand } from "./agent-sandbox-runtime";
import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import { isCycleTask } from "./agent-history";
import { IN_FLIGHT_CYCLE_STATUSES } from "./agents";
import { isReadOnlyOutput } from "./output-type";
import { TERMINAL_STATUSES } from "./task-retention";
import { getRepoDest, getWorkspacePath } from "./workspace";
import { WORKSPACE_RETENTION_SETTING, isCloneDisposable, isDoneWithClones, parseWorkspaceRetentionHours, type CloneState } from "./workspace-cleanup";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

/** A clone being removed: renamed first, so a run starting meanwhile sees none and clones afresh. */
const TRASH_PREFIX = ".removing-";
const PARALLEL = 4;
const trashOf = (dir: string) => path.join(path.dirname(dir), `${TRASH_PREFIX}${path.basename(dir)}`);

export interface FreeableClone { taskId: string; dir: string; alias: string }
export interface CloneScan {
  freeable: FreeableClone[];
  /** Finished tasks' clones kept because they hold work that isn't on origin. */
  kept: number;
}

function run(cmd: string, args: string[], timeout: number, cwd?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const env = agentBaseEnv();
    const command: [string, string[]] = cwd ? sandboxCommand(cmd, args, { env, cwd }) : [cmd, args];
    execFile(...command, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

// The clone's own config may name an fsmonitor program; never run it.
const git = (dir: string, ...args: string[]) => run("git", ["-c", "core.fsmonitor=false", ...args], 60_000, dir);

async function cloneState(dir: string): Promise<CloneState> {
  const [status, ahead, stash] = await Promise.all([
    git(dir, "status", "--porcelain"),
    git(dir, "rev-list", "--count", "HEAD", "--branches", "--not", "--remotes=origin"),
    git(dir, "stash", "list"),
  ]);
  return {
    dirty: status === null ? null : status.trim() !== "",
    unpushedCommits: ahead === null ? null : Number(ahead.trim()),
    stashes: stash === null ? null : stash.split("\n").filter(Boolean).length,
  };
}

async function isClone(dir: string): Promise<boolean> {
  // A real directory of its own with a .git directory — never a link to somewhere else.
  try {
    return (await fs.lstat(dir)).isDirectory() && (await fs.lstat(path.join(dir, ".git"))).isDirectory();
  } catch {
    return false;
  }
}

async function inParallel<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) await fn(next);
  }));
}

/** `retentionMs` null = everything that is safe to free now, whatever its age. */
export async function findFreeableClones(prisma: PrismaLike, retentionMs: number | null, now: Date = new Date()): Promise<CloneScan> {
  const tasks: { id: string; status: string; isRecurringTemplate: boolean; outputType: string; labels: string | null; updatedAt: Date; repos: { alias: string }[] }[] = await prisma.task.findMany({
    where: { status: { in: TERMINAL_STATUSES }, isRecurringTemplate: false, repos: { some: {} } },
    select: { id: true, status: true, isRecurringTemplate: true, outputType: true, labels: true, updatedAt: true, repos: { select: { alias: true } } },
  });
  const scan: CloneScan = { freeable: [], kept: 0 };
  await inParallel(tasks, async (t) => {
    const root = path.resolve(getWorkspacePath(t.id));
    const clones: FreeableClone[] = [];
    for (const { alias } of t.repos) {
      const dir = path.resolve(getRepoDest(t.id, alias));
      if (path.dirname(dir) !== root) continue;
      await fs.rm(trashOf(dir), { recursive: true, force: true }).catch(() => {}); // an interrupted removal
      if (await isClone(dir)) clones.push({ taskId: t.id, dir, alias });
    }
    if (clones.length === 0) return;
    const [lastLog, openCycle] = await Promise.all([
      prisma.taskLog.findFirst({ where: { taskId: t.id }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      isCycleTask(t.labels) ? prisma.agentCycle.findFirst({ where: { taskId: t.id, status: { in: [...IN_FLIGHT_CYCLE_STATUSES] } }, select: { id: true } }) : null,
    ]);
    const cycle = !isCycleTask(t.labels) ? "none" : openCycle ? "open" : "ended";
    if (!isDoneWithClones({ ...t, lastActiveAt: lastLog?.createdAt ?? t.updatedAt, cycle }, retentionMs, now)) return;
    for (const c of clones) {
      const state = isReadOnlyOutput(t.outputType) ? { dirty: null, unpushedCommits: null, stashes: null } : await cloneState(c.dir);
      if (isCloneDisposable(t.outputType, state)) scan.freeable.push(c);
      else scan.kept++;
    }
  });
  return scan;
}

/** Disk space of the clones, in bytes (a clone that can't be measured counts as 0). */
export async function sizeOfClones(clones: readonly FreeableClone[]): Promise<number> {
  let kb = 0;
  await inParallel(clones, async (c) => {
    const n = parseInt((await run("du", ["-sk", c.dir], 120_000)) ?? "", 10);
    if (Number.isFinite(n)) kb += n;
  });
  return kb * 1024;
}

/** Removes the clones; one whose task was started again since the scan is left alone. */
export async function removeClones(prisma: PrismaLike, clones: readonly FreeableClone[]): Promise<number> {
  let removed = 0;
  await inParallel(clones, async (c) => {
    const t = await prisma.task.findUnique({ where: { id: c.taskId }, select: { status: true } });
    if (!t || !TERMINAL_STATUSES.includes(t.status)) return;
    const trash = trashOf(c.dir);
    try {
      await fs.rename(c.dir, trash);
      await fs.rm(trash, { recursive: true, force: true });
      removed++;
      await prisma.taskLog.create({ data: { taskId: c.taskId, level: "system", content: `Freed disk space: removed the local copy of ${c.alias}. A follow-up clones it again.` } });
    } catch (err) {
      console.error(`Couldn't remove ${c.dir}:`, err);
    }
  });
  return removed;
}

/** The worker's regular pass, following Settings → Data. */
export async function sweepWorkspaces(prisma: PrismaLike, now: Date = new Date()): Promise<number> {
  const setting = await prisma.setting.findUnique({ where: { key: WORKSPACE_RETENTION_SETTING } });
  const hours = parseWorkspaceRetentionHours(setting?.value);
  if (hours === 0) return 0;
  return removeClones(prisma, (await findFreeableClones(prisma, hours * 3_600_000, now)).freeable);
}

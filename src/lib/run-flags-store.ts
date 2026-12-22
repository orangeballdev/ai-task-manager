// Flagged runs, DB half (pure rules in src/lib/run-flags.ts): the worker's collectRunFlag() after a
// successful run, the Inbox's loadOpenRunFlags(), and resolving a flag — from the Inbox
// (resolveRunFlagById(), via resolveRunFlag() in task-actions.ts) or by marking its task done
// (resolveTaskRunFlags()). Task.flagLevel mirrors "this task holds an open flag" so the board can
// place it without a join; every write here keeps the two in step.
import fs from "fs";
import path from "path";
import {
  RUN_FLAG_FILE,
  RUN_FLAG_PROCESSED_FILE,
  parseRunFlagFile,
  planRunFlag,
  runFlagKey,
  type RunFlagLevel,
} from "./run-flags";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;
type Log = (message: string, level?: "system" | "error") => Promise<unknown> | unknown;

export interface RunFlagRow {
  id: string;
  taskId: string;
  scheduleId: string | null;
  key: string;
  level: string;
  reason: string;
  count: number;
  status: string;
  firstRaisedAt: Date;
  lastRaisedAt: Date;
  resolvedAt: Date | null;
  resolvedVia: string | null;
  resolvedNote: string | null;
}

/** What a collected flag looks like to the worker (for its log line and the notifications). */
export interface CollectedRunFlag {
  id: string;
  level: RunFlagLevel;
  reason: string;
  count: number;
  /** True when it updated an open flag (this run's own, or the schedule's earlier one). */
  repeated: boolean;
}

/**
 * After a successful run: reads `.needs-attention.json` from the workspace root (renaming it so a
 * retry doesn't raise it again), and records the flag — updating this task's open flag, or the
 * same schedule's open flag for the same problem, else creating one. A malformed file is ignored
 * with one log line. Returns the flag, or null when there was none.
 */
export async function collectRunFlag(
  db: Db,
  task: { id: string; recurringTemplateId?: string | null },
  workspacePath: string,
  log: Log,
): Promise<CollectedRunFlag | null> {
  const file = path.join(workspacePath, RUN_FLAG_FILE);
  if (!fs.existsSync(file)) return null;
  let raw = "";
  try {
    const stat = fs.statSync(file);
    // parseRunFlagFile() refuses anything this big anyway; don't read a huge file to find out.
    raw = stat.size > 64 * 1024 ? "x".repeat(64 * 1024) : fs.readFileSync(file, "utf8");
  } catch (err) {
    await log(`${RUN_FLAG_FILE} ignored: couldn't read it (${err instanceof Error ? err.message : String(err)}).`, "error");
    return null;
  } finally {
    try { fs.renameSync(file, path.join(workspacePath, RUN_FLAG_PROCESSED_FILE)); } catch { /* best effort */ }
  }
  const { flag, error } = parseRunFlagFile(raw);
  if (!flag) {
    await log(error ?? `${RUN_FLAG_FILE} ignored.`, "error");
    return null;
  }
  const saved = await recordRunFlag(db, task, flag.level, flag.reason, runFlagKey(flag));
  await log(
    `Flagged for the user's attention (${flag.level}${saved.count > 1 ? `, raised by ${saved.count} runs` : ""}): ${flag.reason}`,
    "system",
  );
  return saved;
}

/** Records a flag for a run (see planRunFlag()) and keeps Task.flagLevel in step. */
export async function recordRunFlag(
  db: Db,
  task: { id: string; recurringTemplateId?: string | null },
  level: RunFlagLevel,
  reason: string,
  key: string,
  now: Date = new Date(),
): Promise<CollectedRunFlag> {
  const scheduleId = task.recurringTemplateId ?? null;
  // Plain sequential writes (no interactive transaction, like the rest of the app): only the
  // worker running this task writes its flag, and a run of the same schedule can't finish at
  // the same moment as its predecessor in practice.
  const open: RunFlagRow[] = await db.runFlag.findMany({
    where: { status: "open", OR: [{ taskId: task.id }, ...(scheduleId ? [{ scheduleId, key }] : [])] },
    orderBy: { lastRaisedAt: "desc" },
  });
  const plan = planRunFlag({ taskId: task.id, scheduleId, key }, open);
  let row: RunFlagRow;
  if (plan.kind === "update") {
    row = await db.runFlag.update({
      where: { id: plan.flagId },
      data: { taskId: task.id, level, reason, key, count: { increment: 1 }, lastRaisedAt: now },
    });
    // The item now points at this run; the run that held it no longer needs the user.
    if (plan.fromTaskId && plan.fromTaskId !== task.id) {
      await db.task.update({ where: { id: plan.fromTaskId }, data: { flagLevel: null } }).catch(() => {});
    }
  } else {
    row = await db.runFlag.create({ data: { taskId: task.id, scheduleId, key, level, reason, firstRaisedAt: now, lastRaisedAt: now } });
  }
  // A follow-up of a task already marked done must come back to In Review with the new flag.
  await db.task.update({ where: { id: task.id }, data: { flagLevel: level } });
  await db.task.updateMany({ where: { id: task.id, reviewStatus: "done" }, data: { reviewStatus: null } });
  return { id: row.id, level, reason, count: row.count, repeated: plan.kind === "update" };
}

/** Open flags, most recently raised first (the Inbox sorts urgent ones to the top). */
export async function loadOpenRunFlags(db: Db, take = 200): Promise<RunFlagRow[]> {
  return db.runFlag.findMany({ where: { status: "open" }, orderBy: [{ lastRaisedAt: "desc" }], take });
}

/** The open flag a task holds, if any (notifications). */
export async function openRunFlagForTask(db: Db, taskId: string): Promise<RunFlagRow | null> {
  return db.runFlag.findFirst({ where: { taskId, status: "open" }, orderBy: { lastRaisedAt: "desc" } });
}

export type RunFlagResolution = "dealt_with" | "dismissed";

/**
 * Closes one open flag and clears its task's flagLevel (so a no_changes run moves on to Done).
 * Null when there's no such flag; `alreadyClosed` when it was resolved before.
 */
export async function resolveRunFlagById(
  db: Db,
  id: string,
  resolution: RunFlagResolution,
  opts: { via?: string | null; note?: string | null } = {},
): Promise<{ flag: RunFlagRow; alreadyClosed: boolean } | null> {
  const flag: RunFlagRow | null = await db.runFlag.findUnique({ where: { id } });
  if (!flag) return null;
  if (flag.status !== "open") return { flag, alreadyClosed: true };
  // Claim it atomically, so two deciders racing can't both close it.
  const claimed = await db.runFlag.updateMany({
    where: { id, status: "open" },
    data: { status: resolution, resolvedAt: new Date(), resolvedVia: opts.via?.slice(0, 120) ?? null, resolvedNote: opts.note?.slice(0, 2000) ?? null },
  });
  if (claimed.count === 0) return { flag: (await db.runFlag.findUnique({ where: { id } })) ?? flag, alreadyClosed: true };
  await clearTaskFlagIfNoneOpen(db, flag.taskId);
  return { flag: await db.runFlag.findUnique({ where: { id } }), alreadyClosed: false };
}

/** Marking a task done deals with the flags it holds (the board, review_task, the Inbox's review item). */
export async function resolveTaskRunFlags(db: Db, taskId: string, via: string): Promise<number> {
  const r = await db.runFlag.updateMany({
    where: { taskId, status: "open" },
    data: { status: "dealt_with", resolvedAt: new Date(), resolvedVia: via.slice(0, 120) },
  });
  if (r.count > 0) await db.task.update({ where: { id: taskId }, data: { flagLevel: null } }).catch(() => {});
  return r.count;
}

async function clearTaskFlagIfNoneOpen(db: Db, taskId: string): Promise<void> {
  const stillOpen = await db.runFlag.findFirst({ where: { taskId, status: "open" }, select: { level: true } });
  await db.task.update({ where: { id: taskId }, data: { flagLevel: stillOpen ? stillOpen.level : null } }).catch(() => {});
}

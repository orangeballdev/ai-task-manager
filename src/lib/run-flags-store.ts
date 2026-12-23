// Flagged runs, DB half (pure rules in src/lib/run-flags.ts): the worker's collectRunFlag() after a
// successful run, the Inbox's loadOpenRunFlags(), and resolving a flag — from the Inbox
// (resolveRunFlagById(), via resolveRunFlag() in task-actions.ts) or by marking its task done
// or replying (resolveTaskRunFlags()), or by the task running again (settleEarlierRunFlags(), where
// every retry, approval and automatic resume ends up). Task.flagLevel mirrors "this task holds an
// open flag" so the board can place it without a join; every write here keeps the two in step.
import fs from "fs";
import path from "path";
import {
  MAX_RUN_FLAG_FILE_BYTES,
  RUN_FLAG_FILE,
  RUN_FLAG_PROCESSED_FILE,
  RUN_FLAG_TASK_STATUSES,
  parseRunFlagFile,
  planRunFlag,
  runFlagKey,
  type RunFlagLevel,
} from "./run-flags";
import { isMaintenanceRun } from "./review-pr";
import { latestRunStart } from "./run-history-runtime";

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

/** An open flag that waits for the user: the DB form of hasOpenFlag(), so the Inbox and the board agree. */
const WAITING_FLAG_WHERE = { status: "open", task: { status: { in: [...RUN_FLAG_TASK_STATUSES] } } };

/** Flags waiting for the user, most recently raised first (the Inbox sorts urgent ones to the top). */
export async function loadOpenRunFlags(db: Db, take = 200): Promise<RunFlagRow[]> {
  return db.runFlag.findMany({ where: WAITING_FLAG_WHERE, orderBy: [{ lastRaisedAt: "desc" }], take });
}

/** The flag of this task that waits for the user, if any (the task page, notifications). */
export async function openRunFlagForTask(db: Db, taskId: string): Promise<RunFlagRow | null> {
  return db.runFlag.findFirst({ where: { taskId, ...WAITING_FLAG_WHERE }, orderBy: { lastRaisedAt: "desc" } });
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

/**
 * Closes every flag a task holds, and its Task.flagLevel with them. The one way a flag is closed
 * other than by its own Inbox item: marking the task done, replying, requesting changes, and the
 * task running again (settleEarlierRunFlags()).
 */
export async function resolveTaskRunFlags(db: Db, taskId: string, via: string): Promise<number> {
  const r = await db.runFlag.updateMany({
    where: { taskId, status: "open" },
    data: { status: "dealt_with", resolvedAt: new Date(), resolvedVia: via.slice(0, 120) },
  });
  if (r.count > 0) await db.task.update({ where: { id: taskId }, data: { flagLevel: null } }).catch(() => {});
  return r.count;
}

/**
 * Called by the worker once it has claimed a task and the agent is about to work on it again,
 * whatever queued it: a reply, a retry, requested changes, an approval or tool request that was
 * decided (anywhere), or the task carrying on by itself. What an earlier run flagged is about a
 * result that's being replaced:
 * - its open flags are closed (the new run raises one of its own if something still needs the user);
 * - a `.needs-attention.json` it left behind is put aside. A run that parks for a decision or stops
 *   early never gets to collectRunFlag(), so without this the next run would raise that flag after
 *   the user had already decided. Returns its reason, for the prompt (buildRunFlagPromptSection()).
 */
export async function settleEarlierRunFlags(db: Db, taskId: string, workspacePath: string, log: Log): Promise<{ closed: number; droppedReason: string | null }> {
  const closed = await resolveTaskRunFlags(db, taskId, "Task ran again");
  if (closed > 0) await log("Closed the earlier run's flag, because the task is running again.", "system");
  const file = path.join(workspacePath, RUN_FLAG_FILE);
  if (!fs.existsSync(file)) return { closed, droppedReason: null };
  let droppedReason: string | null = null;
  try {
    if (fs.statSync(file).size <= MAX_RUN_FLAG_FILE_BYTES) droppedReason = parseRunFlagFile(fs.readFileSync(file, "utf8")).flag?.reason ?? null;
  } catch { /* unreadable: nothing to pass on */ }
  fs.renameSync(file, path.join(workspacePath, RUN_FLAG_PROCESSED_FILE));
  if (droppedReason) await log(`Put aside a flag the earlier run wrote but never raised: ${droppedReason}`, "system");
  return { closed, droppedReason };
}

/**
 * Worker start-up: corrects tasks left with a stale flag from before settleEarlierRunFlags()
 * existed. Closes each open flag whose task has started a run since it was raised, and clears a
 * Task.flagLevel with no open flag behind it. Idempotent, and safe beside other workers: a flag
 * raised by the current run is newer than that run's start. Maintenance runs (rebase, PR review)
 * don't replace the result, so their tasks are left alone. Neither write touches updatedAt, which
 * orders the board and Recent.
 */
export async function closeStaleRunFlags(db: Db): Promise<number> {
  const open: (RunFlagRow & { task: { context: string | null } })[] = await db.runFlag.findMany({
    where: { status: "open" },
    include: { task: { select: { context: true } } },
  });
  let closed = 0;
  for (const f of open) {
    if (isMaintenanceRun(f.task.context)) continue;
    const started = await latestRunStart(db, f.taskId);
    if (!started || started <= f.lastRaisedAt) continue;
    const r = await db.runFlag.updateMany({
      where: { id: f.id, status: "open", lastRaisedAt: f.lastRaisedAt },
      data: { status: "dealt_with", resolvedAt: new Date(), resolvedVia: "Task ran again" },
    });
    closed += r.count;
  }
  const mirrored: { id: string; updatedAt: Date }[] = await db.task.findMany({
    where: { flagLevel: { not: null }, runFlags: { none: { status: "open" } } },
    select: { id: true, updatedAt: true },
  });
  for (const t of mirrored) {
    await db.task.updateMany({ where: { id: t.id, runFlags: { none: { status: "open" } } }, data: { flagLevel: null, updatedAt: t.updatedAt } });
  }
  return closed;
}

async function clearTaskFlagIfNoneOpen(db: Db, taskId: string): Promise<void> {
  const stillOpen = await db.runFlag.findFirst({ where: { taskId, status: "open" }, select: { level: true } });
  await db.task.update({ where: { id: taskId }, data: { flagLevel: stillOpen ? stillOpen.level : null } }).catch(() => {});
}

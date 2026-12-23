// Flagged runs: a run can say its result needs the user — a monitoring job that found a serious
// problem it can't fix in code, or couldn't read its data at all — even when it changed nothing.
// The agent writes `.needs-attention.json` at the workspace root ({ level, reason, key? }); after a
// successful run the worker records it as a RunFlag (src/lib/run-flags-store.ts), which shows in
// the Inbox (kind run_flag) and keeps the task in In Review — even a no_changes one, which would
// otherwise go straight to Done — until the user marks it dealt with or the task runs again.
//
// Flagging only informs: it never approves anything, changes a task's permissions or starts work.
//
// Pure: the file's parser and limits, the problem key, which open flag a new one updates, the
// prompt section and the notification line. No I/O — unit-tested in run-flags.test.ts.

export const RUN_FLAG_FILE = ".needs-attention.json";
/** The file is renamed to this once read, so a retry doesn't raise it again. */
export const RUN_FLAG_PROCESSED_FILE = ".needs-attention.processed.json";

export const RUN_FLAG_LEVELS = ["attention", "urgent"] as const;
export type RunFlagLevel = (typeof RUN_FLAG_LEVELS)[number];

export const RUN_FLAG_STATUSES = ["open", "dealt_with", "dismissed"] as const;
export type RunFlagStatus = (typeof RUN_FLAG_STATUSES)[number];

/** Bigger files aren't read at all. */
export const MAX_RUN_FLAG_FILE_BYTES = 4096;
/** The reason is one or two sentences: the Inbox title and the notification line. */
export const MAX_RUN_FLAG_REASON_CHARS = 300;
export const MAX_RUN_FLAG_KEY_CHARS = 60;
/** A key derived from the reason is clipped to this. */
const DERIVED_KEY_CHARS = 200;
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const ALLOWED_FIELDS = new Set(["level", "reason", "key"]);

export interface RunFlagRequest {
  level: RunFlagLevel;
  /** One line, whitespace collapsed. */
  reason: string;
  /** The agent's stable name for the problem ("disk-space"), or null. */
  key: string | null;
}

export function isRunFlagLevel(v: unknown): v is RunFlagLevel {
  return typeof v === "string" && (RUN_FLAG_LEVELS as readonly string[]).includes(v);
}

/**
 * Parses `.needs-attention.json`. Strict: one JSON object with only `level` ("attention" or
 * "urgent"), `reason` (non-empty, at most MAX_RUN_FLAG_REASON_CHARS) and optional `key` (a short
 * lowercase slug). Anything else — an array, an unknown field, a wrong type, a reason that's too
 * long, an oversized file — is malformed: `flag` is null and `error` says why, for the log line.
 */
export function parseRunFlagFile(raw: string): { flag: RunFlagRequest | null; error: string | null } {
  const bad = (error: string) => ({ flag: null, error: `${RUN_FLAG_FILE} ignored: ${error}` });
  if (new TextEncoder().encode(raw).length > MAX_RUN_FLAG_FILE_BYTES) return bad(`it's larger than ${MAX_RUN_FLAG_FILE_BYTES} bytes.`);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return bad("it isn't valid JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return bad("it must be one JSON object, like {\"level\": \"urgent\", \"reason\": \"…\"}.");
  const obj = data as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !ALLOWED_FIELDS.has(k));
  if (unknown.length) return bad(`unknown field${unknown.length === 1 ? "" : "s"} ${unknown.slice(0, 5).map((k) => `'${k.slice(0, 40)}'`).join(", ")} (only level, reason and key are allowed).`);
  if (!isRunFlagLevel(obj.level)) return bad(`'level' must be "attention" or "urgent".`);
  if (typeof obj.reason !== "string") return bad("'reason' must be a string.");
  const reason = obj.reason.replace(/\s+/g, " ").trim();
  if (!reason) return bad("'reason' is empty.");
  if (reason.length > MAX_RUN_FLAG_REASON_CHARS) return bad(`'reason' is ${reason.length} characters; the limit is ${MAX_RUN_FLAG_REASON_CHARS}.`);
  let key: string | null = null;
  if (obj.key !== undefined && obj.key !== null) {
    if (typeof obj.key !== "string") return bad("'key' must be a string.");
    const k = obj.key.trim();
    if (k.length > MAX_RUN_FLAG_KEY_CHARS) return bad(`'key' is longer than ${MAX_RUN_FLAG_KEY_CHARS} characters.`);
    if (k && !KEY_PATTERN.test(k)) return bad("'key' may only use lowercase letters, digits, '.', '_' and '-'.");
    key = k || null;
  }
  return { flag: { level: obj.level, reason, key }, error: null };
}

/**
 * What problem a flag is about, for spotting a repeat from the same schedule: the agent's key,
 * else the reason lowercased with whitespace and trailing punctuation dropped.
 */
export function runFlagKey(req: Pick<RunFlagRequest, "key" | "reason">): string {
  if (req.key) return req.key;
  return req.reason.toLowerCase().replace(/\s+/g, " ").replace(/[.!?…\s]+$/, "").trim().slice(0, DERIVED_KEY_CHARS);
}

export interface OpenRunFlagLike {
  id: string;
  taskId: string;
  scheduleId: string | null;
  key: string;
}

export type RunFlagPlan =
  | { kind: "create" }
  /** Update that flag; `fromTaskId` is the run that held it (moved to this one), null when it's this run's own. */
  | { kind: "update"; flagId: string; fromTaskId: string | null };

/**
 * Which open flag a new one updates. A run that already holds an open flag (a retry or a
 * follow-up of the same task) updates its own. Otherwise, a run of a schedule whose last flag
 * for the same problem is still open updates that one — it moves to this run with the count
 * bumped — instead of adding another item every day. Anything else is a new flag.
 */
export function planRunFlag(run: { taskId: string; scheduleId: string | null; key: string }, open: OpenRunFlagLike[]): RunFlagPlan {
  const own = open.find((f) => f.taskId === run.taskId);
  if (own) return { kind: "update", flagId: own.id, fromTaskId: null };
  if (run.scheduleId) {
    const repeat = open.find((f) => f.scheduleId === run.scheduleId && f.key === run.key);
    if (repeat) return { kind: "update", flagId: repeat.id, fromTaskId: repeat.taskId };
  }
  return { kind: "create" };
}

/**
 * The statuses in which a flag waits for the user. It's about the finished run's result, so once
 * the task is queued, running, parked on a request or cancelled there's nothing left to deal with.
 */
export const RUN_FLAG_TASK_STATUSES = ["completed", "no_changes"] as const;

/**
 * Whether a task holds an open flag (Task.flagLevel) that waits for the user, which keeps it out
 * of Done. The status counts too: however the task came to move on (a reply, a retry, an approval,
 * a cancel, the worker by itself), its old flag stops showing at once. The row itself is closed
 * when the next run starts (settleEarlierRunFlags()).
 */
export function hasOpenFlag(task: { status: string; flagLevel?: string | null }): boolean {
  return isRunFlagLevel(task.flagLevel) && (RUN_FLAG_TASK_STATUSES as readonly string[]).includes(task.status);
}

/** "Urgent" / "Needs attention". */
export function runFlagLevelLabel(level: string): string {
  return level === "urgent" ? "Urgent" : "Needs attention";
}

/** The line email and Slack notifications lead with when the run was flagged. */
export function runFlagNotice(flag: { level: string; reason: string; count?: number | null }): string {
  const repeat = flag.count && flag.count > 1 ? ` (raised by ${flag.count} runs)` : "";
  return `${flag.level === "urgent" ? "URGENT: this run was flagged for your attention" : "This run was flagged for your attention"}${repeat}: ${flag.reason}`;
}

/** The subject prefix for a flagged run's email. */
export function runFlagSubjectPrefix(level: string): string {
  return level === "urgent" ? "[Urgent] " : "[Needs attention] ";
}

/**
 * "## Flagging your result for the user" — appended to every run's system prompt (not rebase/
 * PR-review/planning runs). `droppedReason` is a flag the previous run wrote that was never
 * raised (settleEarlierRunFlags()), so the agent can raise it again if it still holds.
 */
export function buildRunFlagPromptSection(workspacePath: string, droppedReason?: string | null): string {
  const file = `${workspacePath.replace(/\/+$/, "")}/${RUN_FLAG_FILE}`;
  return `## Flagging your result for the user
A run that changes no code is filed as done without anyone looking at it. If you found something the user needs to know or act on (a serious problem you can't fix, or you couldn't check what you were asked to check, e.g. the monitoring data was unreadable), flag it so it reaches their Inbox:
- Write \`${file}\` (outside every repo, so it's never committed): \`{"level": "urgent", "reason": "Checkout error rate is 12% since 03:00 and still rising", "key": "checkout-errors"}\`.
- \`level\` is \`attention\` or \`urgent\` (urgent only when it can't wait). \`reason\` is one or two plain sentences, at most ${MAX_RUN_FLAG_REASON_CHARS} characters. \`key\` is optional: a short lowercase name for the problem, kept the same on every run, so a scheduled task raising it again updates the open item instead of adding another.
- Never flag a routine "all is well" or a normal result. Put the details in your final message as usual; the flag only points the user at it.
- Don't flag something you're already asking for through an approval or tool request: that request reaches the user by itself, and the flag would still be there after they've decided.
- Flagging only tells the user. It doesn't approve anything, change what this task may do or start any other work.${droppedReason ? `
- Your previous run on this task wrote this flag, but it paused or stopped before the user saw it, so it was dropped: "${droppedReason}". The user may have dealt with it since. If it still holds when you finish, write the file again.` : ""}`;
}

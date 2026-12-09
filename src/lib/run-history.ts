// A task's activity log holds every run it has had — the first run, retries, follow-ups,
// requested changes — one after another (retrying no longer wipes it). Each run begins with
// the worker's "Starting task: …" / "Resuming task: …" system line. This splits the log
// into runs so the task page can show what each earlier run ended with, and so "the latest
// run" lookups (its result, its test plan, its timer) don't pick up an older run's lines.
// Pure and unit-tested; the queries are in src/lib/run-history-runtime.ts.

export const RUN_START_PREFIXES = ["Starting task:", "Resuming task:"] as const;

/** Prisma `where` fragment matching a run's first log line. */
export const RUN_START_WHERE = {
  level: "system",
  OR: RUN_START_PREFIXES.map((p) => ({ content: { startsWith: p } })),
};

export function isRunStart(log: { level: string; content: string }): boolean {
  return log.level === "system" && RUN_START_PREFIXES.some((p) => log.content.startsWith(p));
}

export interface RunLog {
  level: string;
  content: string;
  createdAt: Date;
}

export type RunTrigger = "start" | "follow-up" | "retry" | "resume";

export interface RunSummary {
  /** 1-based, oldest first. */
  number: number;
  startedAt: Date;
  /** The next run's start (exclusive), or null for the latest run. */
  endedBefore: Date | null;
  /** How the run came about. "resume" is a run picked up again in place (retry, rate limit, approval). */
  trigger: RunTrigger;
  /** The follow-up message(s) the user sent that queued this run, if any. */
  request: string | null;
  /** The agent's last message in this run, if it wrote one. */
  result: string | null;
  resultAt: Date | null;
}

/**
 * Splits `logs` (any order) into runs. Only the levels that matter are read: run-start
 * system lines, "info" (agent messages) and "user" (follow-ups / live messages).
 * A user message sent after a run's last agent message, before the next run starts, is
 * the request that queued the next run.
 */
export function splitRuns(logs: RunLog[]): RunSummary[] {
  const sorted = [...logs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const runs: RunSummary[] = [];
  let pendingRequest: string[] = [];
  for (const log of sorted) {
    if (isRunStart(log)) {
      const prev = runs[runs.length - 1];
      if (prev) prev.endedBefore = log.createdAt;
      const request = pendingRequest.join("\n\n").trim() || null;
      runs.push({
        number: runs.length + 1,
        startedAt: log.createdAt,
        endedBefore: null,
        trigger: runs.length === 0 ? "start" : request ? "follow-up" : log.content.startsWith("Resuming task:") ? "resume" : "retry",
        request: runs.length === 0 ? null : request,
        result: null,
        resultAt: null,
      });
      pendingRequest = [];
      continue;
    }
    const current = runs[runs.length - 1];
    if (log.level === "info") {
      if (current) {
        current.result = log.content;
        current.resultAt = log.createdAt;
      }
      // A user line answered by the agent was a live message, not a follow-up.
      pendingRequest = [];
    } else if (log.level === "user") {
      pendingRequest.push(log.content);
    }
  }
  return runs;
}

/** Earlier runs that ended with a result, newest first — the latest run is left out. */
export function earlierRunsWithResults(runs: RunSummary[]): RunSummary[] {
  return runs.slice(0, -1).filter((r) => r.result && r.result.trim()).reverse();
}

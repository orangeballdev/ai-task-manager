// Suggested tasks — when a saved repo's scheduled scan is due. Pure (cron maths only), unit-tested
// in src/lib/__tests__/task-suggestions-schedule.test.ts; the worker calls it every poll cycle
// via dueSuggestionScans() in src/lib/task-suggestions-store.ts.
import { CronExpressionParser } from "cron-parser";

/** Why `expr` isn't a usable cron expression, or null when it is. */
export function cronExpressionError(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) return "it is empty";
  try {
    CronExpressionParser.parse(trimmed);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** The first match of `schedule` strictly after `after`, or null for an invalid expression. */
export function nextCronAfter(schedule: string, after: Date): Date | null {
  try {
    return CronExpressionParser.parse(schedule.trim(), { currentDate: after }).next().toDate();
  } catch {
    return null;
  }
}

export interface ScanScheduleState {
  /** Suggestions switched on for the repo. */
  enabled: boolean;
  /** Cron expression (already defaulted). */
  schedule: string;
  /** When suggestions were switched on — the schedule counts from here before the first scan. */
  enabledAt: Date | null;
  /** When the repo's latest scan (scheduled or manual) started. */
  lastScanAt: Date | null;
  /** A scan for the repo is still queued or running. */
  inFlight: boolean;
}

/**
 * The reference point the next scan is counted from: the latest scan, or when suggestions were
 * switched on, whichever is later. A manual "Scan now" counts too: the next scheduled scan is
 * the first slot after it, so a manual scan right after a slot doesn't run twice in a row.
 */
function scheduleReference(state: Pick<ScanScheduleState, "enabledAt" | "lastScanAt">): Date | null {
  const times = [state.enabledAt, state.lastScanAt].filter((d): d is Date => d instanceof Date && Number.isFinite(d.getTime()));
  if (times.length === 0) return null;
  return new Date(Math.max(...times.map((d) => d.getTime())));
}

/** When the next scheduled scan will fire (never earlier than `now`), or null when it won't. */
export function nextScanAt(state: ScanScheduleState, now: Date): Date | null {
  if (!state.enabled) return null;
  const ref = scheduleReference(state);
  if (!ref) return now;
  const next = nextCronAfter(state.schedule, ref);
  if (!next) return null;
  return next < now ? now : next;
}

/**
 * Whether the repo's scheduled scan should start now: suggestions on, no scan already in
 * flight, and the first schedule match after the reference point has passed. Opting in never
 * fires at once (it counts from `enabledAt`); a repo with no reference at all (a preset written
 * before the stamp existed) scans on the next poll. An invalid cron never fires.
 */
export function isScanDue(state: ScanScheduleState, now: Date): boolean {
  if (!state.enabled || state.inFlight) return false;
  const ref = scheduleReference(state);
  if (!ref) return cronExpressionError(state.schedule) === null;
  const next = nextCronAfter(state.schedule, ref);
  return next !== null && next.getTime() <= now.getTime();
}

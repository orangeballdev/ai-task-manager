// Cron maths for schedules (agents' wake schedule — src/lib/agents.ts / agents-store.ts). Pure,
// unit-tested in src/lib/__tests__/cron-schedule.test.ts.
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

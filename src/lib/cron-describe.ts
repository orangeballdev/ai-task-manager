// Plain-English cron schedules for the scheduled tasks page ("Daily at 08:30", "Thursdays at
// 10:00"). Pure, unit-tested in src/lib/__tests__/cron-describe.test.ts.
//
// The rule is "never show a wrong description": only patterns we can describe exactly get a
// sentence; anything else (L, #, ranges over months, day-of-month and day-of-week together,
// irregular steps, seconds other than 0, …) falls back to the raw cron expression. Times are
// the cron's own wall-clock times, i.e. in the server's time zone (the worker evaluates crons
// there), so callers should say which zone they are in.
import { CronExpressionParser } from "cron-parser";

export type CronFrequency = "daily" | "weekly" | "monthly" | "other";

export const CRON_FREQUENCY_LABELS: Record<CronFrequency, string> = {
  daily: "Daily or more often",
  weekly: "Weekly",
  monthly: "Monthly",
  other: "Other",
};

export interface CronDescription {
  /** The sentence, or the raw (trimmed) expression when it can't be described exactly. */
  text: string;
  /** True when `text` is a plain-English description, false when it is the raw expression. */
  described: boolean;
  frequency: CronFrequency;
  /** For sorting by schedule: frequency first, then the first time of day (minutes after midnight). */
  sortKey: number;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const FREQUENCY_RANK: Record<CronFrequency, number> = { daily: 0, weekly: 1, monthly: 2, other: 3 };

interface Fields {
  second: number[];
  minute: number[];
  hour: number[];
  /** Which days it runs on: every day, certain weekdays, certain days of the month, or a mix we don't describe. */
  days: { kind: "every" } | { kind: "week"; dow: number[] } | { kind: "month"; dom: number[] } | { kind: "mixed" };
  month: number[];
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function listJoin(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

function isRange(values: number[], from: number, to: number): boolean {
  if (values.length !== to - from + 1) return false;
  return values.every((v, i) => v === from + i);
}

/** `step` when values are start, start+step, … covering the whole cycle evenly; else null. */
function evenStep(values: number[], cycle: number): { step: number; start: number } | null {
  if (values.length < 2) return null;
  const step = values[1] - values[0];
  if (step <= 0 || cycle % step !== 0) return null;
  if (values[0] >= step) return null;
  if (values.length !== cycle / step) return null;
  for (let i = 1; i < values.length; i++) if (values[i] - values[i - 1] !== step) return null;
  return { step, start: values[0] };
}

function parseFields(expr: string): Fields | null {
  let parsed;
  try {
    parsed = CronExpressionParser.parse(expr);
  } catch {
    return null;
  }
  const f = parsed.fields;
  const nums = (vals: readonly unknown[]): number[] | null =>
    vals.every((v) => typeof v === "number") ? [...(vals as number[])].sort((a, b) => a - b) : null;
  const second = nums(f.second.values);
  const minute = nums(f.minute.values);
  const hour = nums(f.hour.values);
  const dom = nums(f.dayOfMonth.values);
  const month = nums(f.month.values);
  const rawDow = nums(f.dayOfWeek.values);
  // "L" (last day), "1#2" (second Monday) and friends: not described.
  if (!second || !minute || !hour || !dom || !month || !rawDow) return null;
  if ((f.dayOfWeek as { nthDay?: number }).nthDay) return null;
  // 7 and 0 are both Sunday.
  const dow = [...new Set(rawDow.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b);
  // cron-parser (like the worker) uses day-of-month alone when day-of-week is "*" and vice versa;
  // when both are restricted a day matches if EITHER matches.
  const domStar = f.dayOfMonth.isWildcard;
  const dowStar = f.dayOfWeek.isWildcard;
  const domAll = isRange(dom, 1, 31);
  const dowAll = isRange(dow, 0, 6);
  let days: Fields["days"];
  if (domStar && dowStar) days = { kind: "every" };
  else if (domStar) days = dowAll ? { kind: "every" } : { kind: "week", dow };
  else if (dowStar) days = domAll ? { kind: "every" } : { kind: "month", dom };
  else days = domAll || dowAll ? { kind: "every" } : { kind: "mixed" };
  return { second, minute, hour, days, month };
}

function frequencyOf(f: Fields): CronFrequency {
  if (!isRange(f.month, 1, 12)) return "other";
  switch (f.days.kind) {
    case "every": return "daily";
    case "week": return "weekly";
    case "month": return "monthly";
    default: return "other";
  }
}

/** "at 08:30", "at 08:00 and 17:00", or a repeating phrase; null when not describable. */
function timePhrase(f: Fields): { kind: "at" | "repeat"; text: string } | null {
  if (f.second.length !== 1 || f.second[0] !== 0) return null;
  const allHours = isRange(f.hour, 0, 23);
  const allMinutes = isRange(f.minute, 0, 59);

  if (f.minute.length === 1) {
    const m = f.minute[0];
    if (allHours) return { kind: "repeat", text: m === 0 ? "Every hour" : `Every hour at :${pad(m)}` };
    if (f.hour.length <= 4) return { kind: "at", text: `at ${listJoin(f.hour.map((h) => `${pad(h)}:${pad(m)}`))}` };
    const step = evenStep(f.hour, 24);
    if (step) {
      const from = step.start === 0 && m === 0 ? "" : ` from ${pad(step.start)}:${pad(m)}`;
      return { kind: "repeat", text: `Every ${step.step} hours${from}` };
    }
    return null;
  }

  if (!allHours) return null;
  if (allMinutes) return { kind: "repeat", text: "Every minute" };
  const step = evenStep(f.minute, 60);
  if (step && step.start === 0) return { kind: "repeat", text: `Every ${step.step} minutes` };
  if (f.minute.length <= 4) return { kind: "repeat", text: `Every hour at ${listJoin(f.minute.map((m) => `:${pad(m)}`))}` };
  return null;
}

/** "Weekdays", "Weekends", "Mondays", "Mondays and Thursdays". */
function daysPhrase(dow: number[]): string {
  if (dow.length === 5 && isRange(dow, 1, 5)) return "Weekdays";
  if (dow.length === 2 && dow[0] === 0 && dow[1] === 6) return "Weekends";
  // Monday-first order reads more naturally ("Mondays and Sundays").
  const ordered = [...dow].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return listJoin(ordered.map((d) => `${DAY_NAMES[d]}s`));
}

function describeFields(f: Fields): string | null {
  const time = timePhrase(f);
  if (!time) return null;
  const everyMonth = isRange(f.month, 1, 12);

  if (time.kind === "repeat") {
    if (!everyMonth) return null;
    if (f.days.kind === "every") return time.text;
    if (f.days.kind === "week") {
      const days = daysPhrase(f.days.dow);
      return `${time.text} on ${days === "Weekdays" || days === "Weekends" ? days.toLowerCase() : days}`;
    }
    return null;
  }

  // A fixed time (or a few) of day.
  if (f.days.kind === "every" && everyMonth) return `Daily ${time.text}`;
  if (f.days.kind === "week" && everyMonth) return `${daysPhrase(f.days.dow)} ${time.text}`;
  if (f.days.kind === "month") {
    const dom = f.days.dom;
    // Days 29–31 don't exist every month, so "monthly" would be wrong there.
    if (dom.length > 4 || dom.some((d) => d > 28)) return null;
    const days = listJoin(dom.map(ordinal));
    if (everyMonth) return `Monthly on the ${days} ${time.text}`;
    if (f.month.length === 1 && dom.length === 1) return `Yearly on ${dom[0]} ${MONTH_NAMES[f.month[0] - 1]} ${time.text}`;
  }
  return null;
}

/** Plain-English description of a cron expression, falling back to the expression itself. */
export function describeCron(expression: string | null | undefined): CronDescription {
  const raw = (expression ?? "").trim();
  const f = raw ? parseFields(raw) : null;
  if (!f) return { text: raw || "No schedule", described: false, frequency: "other", sortKey: FREQUENCY_RANK.other * 10_000 };
  const frequency = frequencyOf(f);
  const text = describeFields(f);
  const firstMinute = f.hour[0] * 60 + f.minute[0];
  return {
    text: text ?? raw,
    described: text !== null,
    frequency,
    sortKey: FREQUENCY_RANK[frequency] * 10_000 + firstMinute,
  };
}

/** How often a cron runs, for grouping: daily (or more often), weekly, monthly or other. */
export function cronFrequency(expression: string | null | undefined): CronFrequency {
  return describeCron(expression).frequency;
}

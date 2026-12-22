// Plain-English cron schedules on the scheduled tasks page: describe exactly or not at all.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cronFrequency, describeCron } from "../cron-describe";

const text = (expr: string) => describeCron(expr).text;

describe("describeCron", () => {
  it("describes daily, weekly and monthly times", () => {
    assert.equal(text("30 8 * * *"), "Daily at 08:30");
    assert.equal(text("0 10 * * 4"), "Thursdays at 10:00");
    assert.equal(text("0 9 * * 1,4"), "Mondays and Thursdays at 09:00");
    assert.equal(text("0 9 * * 1,3,5"), "Mondays, Wednesdays and Fridays at 09:00");
    assert.equal(text("0 9 * * 0,1"), "Mondays and Sundays at 09:00");
    assert.equal(text("0 9 * * 7"), "Sundays at 09:00");
    assert.equal(text("15 7 * * 1-5"), "Weekdays at 07:15");
    assert.equal(text("0 12 * * 6,0"), "Weekends at 12:00");
    assert.equal(text("0 6 1 * *"), "Monthly on the 1st at 06:00");
    assert.equal(text("0 6 1,15 * *"), "Monthly on the 1st and 15th at 06:00");
    assert.equal(text("0 6 22 * *"), "Monthly on the 22nd at 06:00");
    assert.equal(text("0 0 1 1 *"), "Yearly on 1 January at 00:00");
  });

  it("describes several times a day and repeating schedules", () => {
    assert.equal(text("0 8,17 * * *"), "Daily at 08:00 and 17:00");
    assert.equal(text("* * * * *"), "Every minute");
    assert.equal(text("*/15 * * * *"), "Every 15 minutes");
    assert.equal(text("0 * * * *"), "Every hour");
    assert.equal(text("5 * * * *"), "Every hour at :05");
    assert.equal(text("0,30 * * * *"), "Every 30 minutes");
    assert.equal(text("0,20 * * * *"), "Every hour at :00 and :20");
    assert.equal(text("0 */2 * * *"), "Every 2 hours");
    assert.equal(text("30 1-23/2 * * *"), "Every 2 hours from 01:30");
    assert.equal(text("0 * * * 1-5"), "Every hour on weekdays");
    assert.equal(text("*/10 * * * 1"), "Every 10 minutes on Mondays");
  });

  it("handles macros and six-field expressions with zero seconds", () => {
    assert.equal(text("@daily"), "Daily at 00:00");
    assert.equal(text("@weekly"), "Sundays at 00:00");
    assert.equal(text("0 30 8 * * *"), "Daily at 08:30");
  });

  it("falls back to the raw expression rather than guessing", () => {
    for (const expr of [
      "0 9 15 * 1", // day of month OR day of week
      "0 0 L * *", // last day of the month
      "0 0 * * 1#2", // second Monday
      "0 0 31 * *", // not every month has a 31st
      "0 9-17 * * *", // hourly window
      "*/7 * * * *", // irregular step (wraps at :56 → :00)
      "0 */5 * * *", // irregular step over the day
      "0 0 1 1,7 *", // twice a year
      "30 0 8 * * *", // non-zero seconds
      "not a cron",
    ]) {
      const d = describeCron(expr);
      assert.equal(d.described, false, expr);
      assert.equal(d.text, expr, expr);
    }
    assert.equal(describeCron("").text, "No schedule");
    assert.equal(describeCron(null).described, false);
  });

  it("treats a full day range as every day", () => {
    assert.equal(text("0 9 1-31 * *"), "Daily at 09:00");
    assert.equal(text("0 9 15 * 0-6"), "Daily at 09:00");
  });
});

describe("cronFrequency", () => {
  it("buckets schedules by how often they run", () => {
    assert.equal(cronFrequency("30 8 * * *"), "daily");
    assert.equal(cronFrequency("*/15 * * * *"), "daily");
    assert.equal(cronFrequency("0 10 * * 4"), "weekly");
    assert.equal(cronFrequency("0 7 * * 1-5"), "weekly");
    assert.equal(cronFrequency("0 6 1 * *"), "monthly");
    assert.equal(cronFrequency("0 0 31 * *"), "monthly");
    assert.equal(cronFrequency("0 0 1 1 *"), "other");
    assert.equal(cronFrequency("0 9 15 * 1"), "other");
    assert.equal(cronFrequency("garbage"), "other");
  });

  it("sorts by frequency, then by time of day", () => {
    const keys = ["0 6 1 * *", "0 10 * * 4", "30 8 * * *", "0 7 * * *"].map((e) => describeCron(e).sortKey);
    assert.deepEqual([...keys].sort((a, b) => a - b), [keys[3], keys[2], keys[1], keys[0]]);
  });
});

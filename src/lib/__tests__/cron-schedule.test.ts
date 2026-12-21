// Cron maths used by agents' wake schedules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cronExpressionError, nextCronAfter } from "../cron-schedule";

// Local-time dates so the cron (evaluated in local time) lines up whatever TZ the test runs in.
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min);

describe("cronExpressionError", () => {
  it("accepts five-field crons and explains bad ones", () => {
    assert.equal(cronExpressionError("0 6 * * 1"), null);
    assert.ok(cronExpressionError("nope"));
    assert.ok(cronExpressionError("  "));
  });
});

describe("nextCronAfter", () => {
  it("is the first slot strictly after the given time", () => {
    // 2026-12-21 is a Monday.
    assert.equal(nextCronAfter("0 6 * * 1", at(2026, 12, 21, 5, 0))?.getTime(), at(2026, 12, 21, 6, 0).getTime());
    assert.equal(nextCronAfter("0 6 * * 1", at(2026, 12, 21, 6, 0))?.getTime(), at(2026, 12, 28, 6, 0).getTime());
  });

  it("is null for an invalid expression", () => {
    assert.equal(nextCronAfter("nope", at(2026, 12, 21)), null);
  });
});

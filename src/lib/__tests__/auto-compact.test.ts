import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autoCompactEnv,
  formatCompactWindow,
  resolveAutoCompactWindow,
  DEFAULT_AUTOCOMPACT_WINDOW,
  AUTOCOMPACT_ENV,
} from "../auto-compact";

test("missing setting uses the 400k default", () => {
  assert.equal(DEFAULT_AUTOCOMPACT_WINDOW, 400_000);
  assert.equal(resolveAutoCompactWindow(undefined), DEFAULT_AUTOCOMPACT_WINDOW);
  assert.equal(resolveAutoCompactWindow(""), DEFAULT_AUTOCOMPACT_WINDOW);
  assert.deepEqual(autoCompactEnv(undefined), { [AUTOCOMPACT_ENV]: "400000" });
});

test("off leaves the CLI default", () => {
  assert.equal(resolveAutoCompactWindow("off"), null);
  assert.equal(resolveAutoCompactWindow("auto"), null);
  assert.deepEqual(autoCompactEnv("off"), {});
});

test("accepts tokens or k, clamped to the CLI's 100k–1M and rounded to 10k", () => {
  assert.equal(resolveAutoCompactWindow("250k"), 250_000);
  assert.equal(resolveAutoCompactWindow("300,000"), 300_000);
  assert.equal(resolveAutoCompactWindow("204999"), 200_000);
  assert.equal(resolveAutoCompactWindow("50k"), 100_000);
  assert.equal(resolveAutoCompactWindow("5000000"), 1_000_000);
  assert.equal(resolveAutoCompactWindow("nonsense"), DEFAULT_AUTOCOMPACT_WINDOW);
  assert.deepEqual(autoCompactEnv("200k"), { [AUTOCOMPACT_ENV]: "200000" });
});

test("never sends the percentage override", () => {
  assert.ok(!("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE" in autoCompactEnv("300k")));
  assert.equal(formatCompactWindow(400_000), "400k");
});

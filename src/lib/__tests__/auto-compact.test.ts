import { test } from "node:test";
import assert from "node:assert/strict";
import { autoCompactEnv, resolveAutoCompactPercent, DEFAULT_AUTOCOMPACT_PERCENT, AUTOCOMPACT_ENV } from "../auto-compact";

test("missing setting uses the default", () => {
  assert.equal(resolveAutoCompactPercent(undefined), DEFAULT_AUTOCOMPACT_PERCENT);
  assert.equal(resolveAutoCompactPercent(""), DEFAULT_AUTOCOMPACT_PERCENT);
});

test("off leaves the CLI default", () => {
  assert.equal(resolveAutoCompactPercent("off"), null);
  assert.deepEqual(autoCompactEnv("off"), {});
});

test("values are clamped and rounded", () => {
  assert.equal(resolveAutoCompactPercent("5"), 30);
  assert.equal(resolveAutoCompactPercent("100"), 95);
  assert.equal(resolveAutoCompactPercent("62.6"), 63);
  assert.equal(resolveAutoCompactPercent("nonsense"), DEFAULT_AUTOCOMPACT_PERCENT);
  assert.deepEqual(autoCompactEnv("60"), { [AUTOCOMPACT_ENV]: "60" });
});

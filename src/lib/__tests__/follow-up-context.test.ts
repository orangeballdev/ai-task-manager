import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildFollowUpContext,
  parseFollowUpHistory,
  FOLLOW_UP_HEADING,
  MAX_FOLLOW_UP_ITEMS,
  FOLLOW_UP_MAX_CHARS,
  RESULT_LABEL,
  RESULT_MAX_CHARS,
  summarizeRunResult,
} from "../follow-up-context";

test("first follow-up keeps the context and lists the original request", () => {
  const ctx = buildFollowUpContext("Build the login page", "Use Tailwind");
  assert.ok(ctx.startsWith("Use Tailwind\n\n" + FOLLOW_UP_HEADING));
  assert.deepEqual(parseFollowUpHistory(ctx), { base: "Use Tailwind", requests: ["Build the login page"], omitted: 0 });
});

test("history round-trips multi-line requests, including numbered lists", () => {
  let ctx = buildFollowUpContext("Original\nwith steps:\n1. a\n2. b", null);
  ctx = buildFollowUpContext("Second ask\n\nwith a gap", ctx);
  const h = parseFollowUpHistory(ctx);
  assert.equal(h.base, "");
  assert.deepEqual(h.requests, ["Original\nwith steps:\n1. a\n2. b", "Second ask\n\nwith a gap"]);
});

test("a long back-and-forth stays bounded and keeps the original task", () => {
  let ctx: string | null = "Base";
  for (let i = 0; i < 40; i++) ctx = buildFollowUpContext(`Request ${i} ${"x".repeat(3000)}`, ctx);
  const h = parseFollowUpHistory(ctx);
  assert.equal(h.base, "Base");
  assert.equal(h.requests.length, MAX_FOLLOW_UP_ITEMS + 1);
  assert.ok(h.requests[0].startsWith("Request 0"));
  assert.ok(h.requests[h.requests.length - 1].startsWith("Request 39"));
  assert.equal(h.omitted, 40 - MAX_FOLLOW_UP_ITEMS - 1);
  assert.ok(h.requests[2].length < FOLLOW_UP_MAX_CHARS + 100);
  assert.ok(ctx!.length < 15000);
});

test("unwraps the old nested Previous task / Previous context format", () => {
  const legacy = "Previous task: second\n\nPrevious context: Previous task: first\n\nPrevious context: Original context";
  const h = parseFollowUpHistory(legacy);
  assert.deepEqual(h, { base: "Original context", requests: ["first", "second"], omitted: 0 });
  const next = parseFollowUpHistory(buildFollowUpContext("third", legacy));
  assert.deepEqual(next.requests, ["first", "second", "third"]);
});

test("context without history is left alone", () => {
  assert.deepEqual(parseFollowUpHistory("Just context"), { base: "Just context", requests: [], omitted: 0 });
});

test("each request keeps the result its run ended with, so later runs can refer back", () => {
  let ctx = buildFollowUpContext("Write a haiku", null, "Autumn moonlight\na worm digs silently\ninto the chestnut.\n\n## Test Plan\n- read it");
  ctx = buildFollowUpContext("Make it about spring", ctx, "Spring rain falls");
  const h = parseFollowUpHistory(ctx);
  assert.equal(h.requests.length, 2);
  assert.ok(h.requests[0].startsWith("Write a haiku"));
  assert.ok(h.requests[0].includes(`${RESULT_LABEL} Autumn moonlight\na worm digs silently`));
  assert.ok(!h.requests[0].includes("Test Plan"), "the test plan section is dropped");
  assert.equal(h.requests[1], `Make it about spring\n\n${RESULT_LABEL} Spring rain falls`);
  // A third round trip leaves the earlier items untouched.
  const next = parseFollowUpHistory(buildFollowUpContext("Now winter", ctx, "Snow"));
  assert.deepEqual(next.requests.slice(0, 2), h.requests);
});

test("results are trimmed, and numbered lists inside them don't split the history", () => {
  const ctx = buildFollowUpContext("Original", null, `Steps:\n1. one\n2. two\n_(3 earlier requests omitted)_\n${"y".repeat(5000)}`);
  const h = parseFollowUpHistory(ctx);
  assert.equal(h.requests.length, 1);
  assert.equal(h.omitted, 0);
  assert.ok(h.requests[0].length < RESULT_MAX_CHARS + 200);
  assert.ok(h.requests[0].includes("[trimmed"));
});

test("summarizeRunResult drops the test plan and empty results", () => {
  assert.equal(summarizeRunResult("Done.\n\n## Test Plan\n- x\n\n## Notes\nkeep"), "Done.\n\n## Notes\nkeep");
  assert.equal(summarizeRunResult("  "), "");
  assert.equal(summarizeRunResult(null), "");
});

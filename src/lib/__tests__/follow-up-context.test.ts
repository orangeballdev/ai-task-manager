import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildFollowUpContext,
  parseFollowUpHistory,
  FOLLOW_UP_HEADING,
  MAX_FOLLOW_UP_ITEMS,
  FOLLOW_UP_MAX_CHARS,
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

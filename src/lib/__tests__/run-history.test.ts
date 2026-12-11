import { test } from "node:test";
import assert from "node:assert/strict";
import { splitRuns, earlierRunsWithResults, isRunStart, type RunLog } from "../run-history";

let t = 0;
const at = () => new Date(Date.UTC(2026, 0, 1) + (t += 1000));
const sys = (content: string): RunLog => ({ level: "system", content, createdAt: at() });
const info = (content: string): RunLog => ({ level: "info", content, createdAt: at() });
const user = (content: string): RunLog => ({ level: "user", content, createdAt: at() });

test("splits the log into runs with their trigger, request and last agent message", () => {
  const logs = [
    sys("Starting task: Haiku"),
    info("Working…"),
    info("First result"),
    sys("Task completed"),
    user("Make it rhyme"),
    sys("Starting task: Haiku"),
    user("live nudge"),
    info("Second result"),
    sys("Resuming task: Haiku"),
    info("Third result"),
  ];
  const runs = splitRuns([...logs].reverse());
  assert.deepEqual(runs.map((r) => [r.number, r.trigger, r.request, r.result]), [
    [1, "start", null, "First result"],
    [2, "follow-up", "Make it rhyme", "Second result"],
    [3, "resume", null, "Third result"],
  ]);
  assert.equal(runs[0].endedBefore?.getTime(), runs[1].startedAt.getTime());
  assert.equal(runs[2].endedBefore, null);
});

test("a fresh re-run without a message is a retry; runs without a result are skipped in the earlier list", () => {
  const runs = splitRuns([
    sys("Starting task: X"),
    info("Result A"),
    sys("Starting task: X"),
    sys("Task failed"),
    sys("Starting task: X"),
    info("Result C"),
  ]);
  assert.deepEqual(runs.map((r) => r.trigger), ["start", "retry", "retry"]);
  assert.deepEqual(earlierRunsWithResults(runs).map((r) => r.number), [1]);
});

test("isRunStart only matches the worker's system start lines", () => {
  assert.ok(isRunStart({ level: "system", content: "Resuming task: X" }));
  assert.ok(!isRunStart({ level: "info", content: "Starting task: X" }));
  assert.ok(!isRunStart({ level: "system", content: "Task completed" }));
});

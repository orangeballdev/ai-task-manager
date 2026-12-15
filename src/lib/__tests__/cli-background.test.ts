import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BackgroundTaskTracker, backgroundFinishedMessage, describeWaitingForBackground } from "../providers/cli-background";

const started = (id: string, task_type = "local_bash", description = `render ${id}`) =>
  ({ type: "system", subtype: "task_started", task_id: id, task_type, description });

describe("BackgroundTaskTracker", () => {
  it("tracks background tasks until their notification arrives", () => {
    const t = new BackgroundTaskTracker();
    assert.ok(t.handle(started("a")));
    assert.ok(t.handle(started("b", "local_agent")));
    assert.equal(t.pending.length, 2);
    assert.ok(t.handle({ type: "system", subtype: "task_notification", task_id: "a", status: "completed" }));
    assert.deepEqual(t.pending.map((p) => p.id), ["b"]);
    assert.ok(t.hasPending);
    assert.ok(t.handle({ type: "system", subtype: "task_updated", task_id: "b", patch: { status: "failed" } }));
    assert.ok(!t.hasPending);
    assert.deepEqual(t.takeFinished().map((f) => [f.id, f.status]), [["a", "completed"], ["b", "failed"]]);
    assert.deepEqual(t.takeFinished(), []);
  });

  it("ignores housekeeping tasks, non-terminal updates and unrelated events", () => {
    const t = new BackgroundTaskTracker();
    assert.ok(!t.handle(started("w", "monitor_ws")));
    assert.ok(!t.handle(started("d", "dream")));
    assert.ok(!t.handle({ ...started("s"), skip_transcript: true }));
    assert.ok(!t.hasPending);
    t.handle(started("a"));
    assert.ok(!t.handle({ type: "system", subtype: "task_updated", task_id: "a", patch: { status: "running" } }));
    assert.ok(!t.handle({ type: "assistant", task_id: "a" }));
    assert.ok(!t.handle({ type: "system", subtype: "task_notification", task_id: "unknown", status: "completed" }));
    assert.ok(t.hasPending);
  });

  it("describes what it is waiting for and what finished", () => {
    assert.match(describeWaitingForBackground([{ id: "a", description: "layer renders" }]), /a background task is still running \("layer renders"\)/);
    assert.match(describeWaitingForBackground([1, 2, 3, 4, 5].map((n) => ({ id: `t${n}`, description: "" }))), /5 background tasks.*and 2 more/);
    const msg = backgroundFinishedMessage([{ id: "a", description: "layer renders", status: "completed" }]);
    assert.match(msg, /- "layer renders": completed/);
    assert.match(msg, /completion marker/);
  });
});

// The "Start immediately" button flow: ask only when a task is running on the same repository.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { START_IMMEDIATELY_FAILED, canStartImmediately, runStartImmediatelyFlow, sameRepositoryConfirm } from "../start-immediately-flow";

function harness(opts: { running?: { title: string }[]; answer?: boolean; start?: { status: number; body: unknown }; offline?: boolean }) {
  const calls: string[] = [];
  const deps = {
    confirm: async () => { calls.push("confirm"); return opts.answer ?? true; },
    fetch: async (_url: string, init?: RequestInit) => {
      if (opts.offline) throw new Error("offline");
      calls.push(init?.method ?? "GET");
      if (init?.method !== "POST") return Response.json({ runningOnSameRepository: opts.running ?? [] });
      return Response.json(opts.start?.body ?? { ok: true, task: { id: "t1" } }, { status: opts.start?.status ?? 200 });
    },
  };
  return { calls, run: () => runStartImmediatelyFlow("t1", deps) };
}

describe("runStartImmediatelyFlow", () => {
  it("starts without asking when the repository is free", async () => {
    const h = harness({});
    assert.deepEqual(await h.run(), { status: "started", task: { id: "t1" } });
    assert.deepEqual(h.calls, ["GET", "POST"]);
  });

  it("asks first when another task runs on the repository, and respects the answer", async () => {
    const yes = harness({ running: [{ title: "Other" }] });
    assert.equal((await yes.run()).status, "started");
    assert.deepEqual(yes.calls, ["GET", "confirm", "POST"]);
    const no = harness({ running: [{ title: "Other" }], answer: false });
    assert.deepEqual(await no.run(), { status: "cancelled" });
    assert.deepEqual(no.calls, ["GET", "confirm"]);
  });

  it("shows the server's reason for a refusal", async () => {
    const h = harness({ start: { status: 409, body: { error: "Task is already running." } } });
    assert.deepEqual(await h.run(), { status: "failed", message: "Task is already running." });
    assert.deepEqual(await harness({ offline: true }).run(), { status: "failed", message: START_IMMEDIATELY_FAILED });
  });
});

it("the confirmation names the running task and warns about conflicts", () => {
  assert.equal(sameRepositoryConfirm([{ title: "A" }]).description, '"A" is already running on the same repository. Both will run at once and may conflict.');
  assert.match(String(sameRepositoryConfirm([{ title: "A" }, { title: "B" }]).description), /^"A" and 1 other task are/);
});

it("canStartImmediately covers waiting and stopped tasks only", () => {
  for (const status of ["pending", "paused", "throttled", "failed", "killed", "timedout"]) assert.equal(canStartImmediately({ status }), true, status);
  for (const status of ["running", "completed", "no_changes", "awaiting_approval"]) assert.equal(canStartImmediately({ status }), false, status);
  assert.equal(canStartImmediately({ status: "pending", reviewOnly: true }), false);
  assert.equal(canStartImmediately({ status: "pending", isRecurringTemplate: true }), false);
  assert.equal(canStartImmediately({ status: "pending", startImmediatelyAt: new Date() }), false);
});

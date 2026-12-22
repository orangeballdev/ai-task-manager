// The single-task Delete flow (src/lib/delete-task-flow.ts, wired in src/components/delete-task.ts) shared by the task page's Delete
// button and the Kanban card dialog: same confirmation, same endpoint, the output-files
// checkbox carried through, and server errors surfaced to the caller.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runDeleteTaskFlow, DELETE_TASK_FAILED, type DeleteTaskDeps } from "@/lib/delete-task-flow";
import type { ConfirmCheckboxOption, ConfirmOptions } from "@/components/ui/confirm-dialog";
import { isDeleteInFlight } from "@/lib/delete-lock";

type ConfirmArgs = ConfirmOptions & { option?: ConfirmCheckboxOption };

function harness(opts: { confirmed?: boolean; checked?: boolean; option?: ConfirmCheckboxOption; response?: Response | Error } = {}) {
  const calls = { confirm: [] as ConfirmArgs[], fetch: [] as { url: string; init: RequestInit }[], started: 0, inFlightDuringFetch: false };
  const deps: DeleteTaskDeps = {
    confirm: async (args) => {
      calls.confirm.push(args);
      return { confirmed: opts.confirmed ?? true, checked: opts.checked ?? false };
    },
    outputsOption: async () => opts.option,
    fetch: async (url, init) => {
      calls.fetch.push({ url, init });
      calls.inFlightDuringFetch = isDeleteInFlight();
      const r = opts.response ?? new Response(null, { status: 204 });
      if (r instanceof Error) throw r;
      return r;
    },
    onStart: () => { calls.started += 1; },
  };
  return { calls, deps };
}

test("asks with the task page's wording and destructive style before deleting", async () => {
  const option = { label: "Also delete its output files", defaultChecked: false };
  const { calls, deps } = harness({ option });
  const outcome = await runDeleteTaskFlow("t1", deps);
  assert.deepEqual(outcome, { status: "deleted" });
  assert.equal(calls.confirm.length, 1);
  const c = calls.confirm[0];
  assert.equal(c.title, "Delete task");
  assert.equal(c.description, "Are you sure you want to delete this task? This cannot be undone.");
  assert.equal(c.confirmLabel, "Delete");
  assert.equal(c.variant, "destructive");
  assert.equal(c.option, option);
  assert.deepEqual(calls.fetch.map((f) => [f.url, f.init.method]), [["/api/tasks/t1", "DELETE"]]);
  assert.equal(calls.started, 1);
  // Marks a delete in flight (the navigation guard) only while the request runs.
  assert.equal(calls.inFlightDuringFetch, true);
  assert.equal(isDeleteInFlight(), false);
});

test("cancelling the confirmation deletes nothing", async () => {
  const { calls, deps } = harness({ confirmed: false });
  assert.deepEqual(await runDeleteTaskFlow("t1", deps), { status: "cancelled" });
  assert.equal(calls.fetch.length, 0);
  assert.equal(calls.started, 0);
});

test("ticking 'Also delete its output files' passes deleteOutputs", async () => {
  const { calls, deps } = harness({ checked: true, option: { label: "Also delete its output files" } });
  await runDeleteTaskFlow("t1", deps);
  assert.equal(calls.fetch[0].url, "/api/tasks/t1?deleteOutputs=1");
});

test("a refused delete reports the server's error", async () => {
  const response = new Response(JSON.stringify({ error: "Task is running. Cancel it first, then delete it." }), { status: 409 });
  const { deps } = harness({ response });
  assert.deepEqual(await runDeleteTaskFlow("t1", deps), { status: "failed", message: "Task is running. Cancel it first, then delete it." });
  assert.equal(isDeleteInFlight(), false);
});

test("a failure without a message, or a network error, falls back to the generic one", async () => {
  assert.deepEqual(await runDeleteTaskFlow("t1", harness({ response: new Response("oops", { status: 500 }) }).deps), { status: "failed", message: DELETE_TASK_FAILED });
  assert.deepEqual(await runDeleteTaskFlow("t1", harness({ response: new Error("offline") }).deps), { status: "failed", message: DELETE_TASK_FAILED });
  assert.equal(isDeleteInFlight(), false);
});

test("the task page button and the Kanban card dialog both use the shared flow", () => {
  const read = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");
  for (const file of ["src/components/DeleteTaskButton.tsx", "src/components/KanbanBoard.tsx"]) {
    const src = read(file);
    assert.match(src, /confirmAndDeleteTask\(/, file);
    // No second copy of the single-task DELETE request.
    assert.doesNotMatch(src, /fetch\(`\/api\/tasks\/\$\{[^}]+\}[^`]*`,\s*\{\s*method:\s*"DELETE"/, file);
  }
  const board = read("src/components/KanbanBoard.tsx");
  assert.match(board, /variant="destructive"[\s\S]{0,200}onClick=\{handleDelete\}/);
  assert.match(board, /onDeleted: removeDeletedTask/);
});

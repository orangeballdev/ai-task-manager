import { test } from "node:test";
import assert from "node:assert/strict";
import {
  availableTaskSlots,
  buildRepoConcurrencyLimits,
  isAgentPlanningRun,
  planningRunIndex,
  countTasksPerRepo,
  repoLimitWaitMessage,
  selectTasksWithinRepoLimits,
  taskRepoScopes,
} from "../repo-concurrency";

const task = (id: string, ...urls: string[]) => ({ id, repos: urls.map((url) => ({ url })) });

test("buildRepoConcurrencyLimits keys limits by normalized scope", () => {
  const limits = buildRepoConcurrencyLimits([
    { url: "git@github.com:acme/foo.git", maxConcurrentTasks: 1 },
    { url: "https://github.com/acme/bar", maxConcurrentTasks: 3 },
  ]);

  assert.equal(limits.get("github.com/acme/foo"), 1);
  assert.equal(limits.get("github.com/acme/bar"), 3);
});

test("buildRepoConcurrencyLimits omits repos with no cap", () => {
  const limits = buildRepoConcurrencyLimits([
    { url: "https://github.com/acme/foo" },
    { url: "https://github.com/acme/bar", maxConcurrentTasks: 0 },
    { url: "https://github.com/acme/baz", maxConcurrentTasks: -2 },
  ]);

  assert.equal(limits.size, 0);
});

test("buildRepoConcurrencyLimits keeps the strictest limit when two urls collide", () => {
  const limits = buildRepoConcurrencyLimits([
    { url: "https://github.com/acme/foo.git", maxConcurrentTasks: 4 },
    { url: "git@github.com:acme/foo.git", maxConcurrentTasks: 1 },
  ]);

  assert.equal(limits.size, 1);
  assert.equal(limits.get("github.com/acme/foo"), 1);
});

test("taskRepoScopes dedupes repos that normalize to the same scope", () => {
  const scopes = taskRepoScopes(
    task("t1", "https://github.com/acme/foo.git", "git@github.com:acme/foo.git"),
  );

  assert.deepEqual(scopes, ["github.com/acme/foo"]);
});

test("countTasksPerRepo counts a multi-repo task against each of its repos", () => {
  const counts = countTasksPerRepo([
    task("t1", "https://github.com/acme/foo", "https://github.com/acme/bar"),
    task("t2", "https://github.com/acme/foo"),
  ]);

  assert.equal(counts.get("github.com/acme/foo"), 2);
  assert.equal(counts.get("github.com/acme/bar"), 1);
});

test("a repo limited to one task only releases a single task per pass", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits(
    [task("a", "https://github.com/acme/foo"), task("b", "https://github.com/acme/foo")],
    {
      limits: buildRepoConcurrencyLimits([
        { url: "https://github.com/acme/foo", maxConcurrentTasks: 1 },
      ]),
      running: new Map(),
      availableSlots: 5,
    },
  );

  assert.deepEqual(selected.map((t) => t.id), ["a"]);
  assert.deepEqual(blocked.map((b) => b.task.id), ["b"]);
  assert.equal(blocked[0].limit, 1);
  assert.equal(blocked[0].scope, "github.com/acme/foo");
});

test("a task already running against the repo consumes its slot", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits([task("a", "https://github.com/acme/foo")], {
    limits: buildRepoConcurrencyLimits([
      { url: "https://github.com/acme/foo", maxConcurrentTasks: 1 },
    ]),
    running: countTasksPerRepo([task("running", "git@github.com:acme/foo.git")]),
    availableSlots: 5,
  });

  assert.deepEqual(selected, []);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].running, 1);
});

test("a blocked repo does not stall tasks queued behind it for other repos", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits(
    [
      task("a", "https://github.com/acme/serial"),
      task("b", "https://github.com/acme/serial"),
      task("c", "https://github.com/acme/other"),
    ],
    {
      limits: buildRepoConcurrencyLimits([
        { url: "https://github.com/acme/serial", maxConcurrentTasks: 1 },
      ]),
      running: new Map(),
      availableSlots: 3,
    },
  );

  assert.deepEqual(selected.map((t) => t.id), ["a", "c"]);
  assert.deepEqual(blocked.map((b) => b.task.id), ["b"]);
});

test("a multi-repo task is blocked when any one of its repos is full", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits(
    [task("a", "https://github.com/acme/free", "https://github.com/acme/busy")],
    {
      limits: buildRepoConcurrencyLimits([
        { url: "https://github.com/acme/busy", maxConcurrentTasks: 2 },
      ]),
      running: countTasksPerRepo([
        task("r1", "https://github.com/acme/busy"),
        task("r2", "https://github.com/acme/busy"),
      ]),
      availableSlots: 4,
    },
  );

  assert.deepEqual(selected, []);
  assert.equal(blocked[0].scope, "github.com/acme/busy");
});

test("repos without a limit are never blocked", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits(
    [task("a", "https://github.com/acme/foo"), task("b", "https://github.com/acme/foo")],
    { limits: new Map(), running: new Map(), availableSlots: 4 },
  );

  assert.deepEqual(selected.map((t) => t.id), ["a", "b"]);
  assert.deepEqual(blocked, []);
});

test("the global slot count still caps the selection", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits(
    [task("a", "https://github.com/acme/a"), task("b", "https://github.com/acme/b")],
    {
      limits: buildRepoConcurrencyLimits([
        { url: "https://github.com/acme/a", maxConcurrentTasks: 5 },
        { url: "https://github.com/acme/b", maxConcurrentTasks: 5 },
      ]),
      running: new Map(),
      availableSlots: 1,
    },
  );

  assert.deepEqual(selected.map((t) => t.id), ["a"]);
  // "next in line" is normal queueing, not a per-repo hold — don't report it.
  assert.deepEqual(blocked, []);
});

test("no free global slots selects nothing", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits([task("a", "https://github.com/acme/a")], {
    limits: new Map(),
    running: new Map(),
    availableSlots: 0,
  });

  assert.deepEqual(selected, []);
  assert.deepEqual(blocked, []);
});

test("tasks with no repos are unaffected by repo limits", () => {
  const { selected } = selectTasksWithinRepoLimits([{ id: "a", repos: [] }], {
    limits: buildRepoConcurrencyLimits([
      { url: "https://github.com/acme/foo", maxConcurrentTasks: 1 },
    ]),
    running: countTasksPerRepo([task("r1", "https://github.com/acme/foo")]),
    availableSlots: 2,
  });

  assert.deepEqual(selected.map((t) => t.id), ["a"]);
});

test("repoLimitWaitMessage reads naturally for a serialized repo", () => {
  const message = repoLimitWaitMessage({
    task: { id: "a", repos: [] },
    scope: "github.com/acme/foo",
    limit: 1,
    running: 1,
  });

  assert.equal(
    message,
    "Waiting for a free slot on github.com/acme/foo: it allows 1 concurrent task and 1 is already running.",
  );
});

// --- Agent planning runs are exempt from both limits ---------------------------------

const REPO = "https://github.com/acme/foo";
const CYCLE_LABELS = JSON.stringify(["agent-cycle"]);
const planningRun = (id: string, agentId = "agent-1") => ({
  ...task(id, REPO),
  agentId,
  outputType: "result",
  labels: CYCLE_LABELS,
});
// agent-1's in-flight cycle is in planning with task "plan".
const planningRuns = planningRunIndex([
  { taskId: "plan", agentId: "agent-1" },
  { taskId: null, agentId: "agent-2" },
]);
const exempt = (t: { id: string; agentId?: string | null; outputType?: string | null; labels?: string | null }) =>
  isAgentPlanningRun(t, planningRuns);
const fooLimit = new Map([["github.com/acme/foo", 1]]);

test("isAgentPlanningRun needs the label, a result task, its agent and that agent's planning cycle", () => {
  assert.equal(exempt(planningRun("plan")), true);
  // Label added by hand to a normal task: no cycle names it.
  assert.equal(exempt({ id: "manual", labels: CYCLE_LABELS, outputType: "result" }), false);
  assert.equal(exempt({ ...planningRun("other"), agentId: "agent-1" }), false);
  // Right id, but not owned by the cycle's agent, or not a result task, or no label.
  assert.equal(exempt({ ...planningRun("plan"), agentId: "agent-2" }), false);
  assert.equal(exempt({ ...planningRun("plan"), agentId: null }), false);
  assert.equal(exempt({ ...planningRun("plan"), outputType: "commit" }), false);
  assert.equal(exempt({ ...planningRun("plan"), labels: JSON.stringify(["bug"]) }), false);
  // An agent's ordinary task.
  assert.equal(exempt({ ...task("work", REPO), agentId: "agent-1", outputType: "commit", labels: "[]" }), false);
});

test("a planning run starts when its repository is full", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits([planningRun("plan")], {
    limits: fooLimit,
    running: new Map([["github.com/acme/foo", 1]]),
    availableSlots: 1,
    isExempt: exempt,
  });
  assert.deepEqual(selected.map((t) => t.id), ["plan"]);
  assert.equal(blocked.length, 0);
});

test("a planning run starts when the global limit is full, and normal tasks still wait", () => {
  const { selected, blocked } = selectTasksWithinRepoLimits(
    [task("normal", "https://github.com/acme/bar"), planningRun("plan")],
    { limits: new Map(), running: new Map(), availableSlots: 0, isExempt: exempt },
  );
  assert.deepEqual(selected.map((t) => t.id), ["plan"]);
  assert.equal(blocked.length, 0);
});

test("a planning run picked in the same pass doesn't use the repo's slot or a global slot", () => {
  const { selected } = selectTasksWithinRepoLimits([planningRun("plan"), task("code", REPO)], {
    limits: fooLimit,
    running: new Map(),
    availableSlots: 1,
    isExempt: exempt,
  });
  assert.deepEqual(selected.map((t) => t.id), ["plan", "code"]);
});

test("a running planning run doesn't block a coding task on the same repository or use a global slot", () => {
  const inFlight = [planningRun("plan")];
  const exemptIds = new Set(inFlight.filter(exempt).map((t) => t.id));
  const slots = availableTaskSlots(1, ["plan"], exemptIds);
  assert.equal(slots, 1);
  const { selected, blocked } = selectTasksWithinRepoLimits([task("code", REPO)], {
    limits: fooLimit,
    running: countTasksPerRepo(inFlight.filter((t) => !exemptIds.has(t.id))),
    availableSlots: slots,
    isExempt: exempt,
  });
  assert.deepEqual(selected.map((t) => t.id), ["code"]);
  assert.equal(blocked.length, 0);
});

test("a normal task with the agent-cycle label added by hand is still limited", () => {
  const manual = { ...task("manual", REPO), agentId: null, outputType: "result", labels: CYCLE_LABELS };
  const repoFull = selectTasksWithinRepoLimits([manual], {
    limits: fooLimit,
    running: new Map([["github.com/acme/foo", 1]]),
    availableSlots: 1,
    isExempt: exempt,
  });
  assert.equal(repoFull.selected.length, 0);
  assert.equal(repoFull.blocked.length, 1);
  const globalFull = selectTasksWithinRepoLimits([manual], { limits: new Map(), running: new Map(), availableSlots: 0, isExempt: exempt });
  assert.equal(globalFull.selected.length, 0);
  // Running, it still holds a global slot.
  assert.equal(availableTaskSlots(1, ["manual"], new Set([manual].filter(exempt).map((t) => t.id))), 0);
});

test("an agent's ordinary tasks are still limited", () => {
  const own = { ...task("work", REPO), agentId: "agent-1", outputType: "result", labels: "[]" };
  const repoFull = selectTasksWithinRepoLimits([own], {
    limits: fooLimit,
    running: new Map([["github.com/acme/foo", 1]]),
    availableSlots: 1,
    isExempt: exempt,
  });
  assert.equal(repoFull.selected.length, 0);
  assert.equal(repoFull.blocked.length, 1);
  const globalFull = selectTasksWithinRepoLimits([own], { limits: new Map(), running: new Map(), availableSlots: 0, isExempt: exempt });
  assert.equal(globalFull.selected.length, 0);
});

test("availableTaskSlots counts only non-exempt running tasks", () => {
  assert.equal(availableTaskSlots(2, ["a", "b", "plan"], new Set(["plan"])), 0);
  assert.equal(availableTaskSlots(2, ["plan"], new Set(["plan"])), 2);
});

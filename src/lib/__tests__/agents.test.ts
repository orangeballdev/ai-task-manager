// Agents — input validation, budgets, wake rules (schedule + event triggers), the compact cycle
// summary, triage parsing and the planning run's actions file.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  agentRunPermissionsRefusal,
  agentRunRulesRefusal,
  parseMcpServerSelection,
  resolveMcpServerSelection,
  isAgentRun,
  selfModificationRefusal,
  selfApprovalRefusal,
  DEFAULT_MAX_NEW_TASKS_PER_CYCLE,
  EVENT_WAKE_MIN_INTERVAL_MS,
  budgetBlockReason,
  budgetsOf,
  buildCycleDescription,
  buildCycleSummary,
  capBudget,
  isScheduleDue,
  nextScheduledWake,
  parseAgentActions,
  parseAgentInput,
  parseTriageReply,
  pickEventTrigger,
  remainingBudget,
  agentShellRow,
  deriveAgentStatus,
  serializeAgent,
  taskEventKind,
  tokensOf,
  type AgentBudgets,
  type SummaryInput,
  planningRunModel,
} from "../agents";
import { budgetTokensOf } from "../token-budget";

const opts = { cronError: (e: string) => (e.split(/\s+/).length === 5 ? null : "needs 5 fields") };

describe("parseAgentInput", () => {
  it("requires a name and a goal on create, and defaults max new tasks to 3", () => {
    assert.equal(parseAgentInput({ goal: "x" }, "create", opts).ok, false);
    assert.equal(parseAgentInput({ name: "x" }, "create", opts).ok, false);
    assert.equal(parseAgentInput({ name: " ", goal: "g" }, "create", opts).ok, false);
    const r = parseAgentInput({ name: " Growth ", goal: " More signups " }, "create", opts);
    assert.ok(r.ok);
    assert.equal(r.value.name, "Growth");
    assert.equal(r.value.goal, "More signups");
    assert.equal(r.value.maxNewTasksPerCycle, DEFAULT_MAX_NEW_TASKS_PER_CYCLE);
  });

  it("only returns the keys given on update", () => {
    const r = parseAgentInput({ instructions: "Be terse" }, "update", opts);
    assert.ok(r.ok);
    assert.deepEqual(r.value, { instructions: "Be terse" });
  });

  it("validates repos, triggers, connectors and the cron schedule", () => {
    const ok = parseAgentInput(
      { name: "a", goal: "g", repos: ["https://github.com/acme/api.git", { url: "git@github.com:acme/web.git", alias: "front" }], triggers: ["task_failed", "task_completed"], connectors: [], schedule: "0 9 * * 1-5" },
      "create",
      opts,
    );
    assert.ok(ok.ok);
    assert.deepEqual(JSON.parse(ok.value.repos!), [{ url: "https://github.com/acme/api.git", alias: "api" }, { url: "git@github.com:acme/web.git", alias: "front" }]);
    assert.deepEqual(JSON.parse(ok.value.triggers!), ["task_completed", "task_failed"]); // canonical order
    assert.equal(ok.value.connectors, null);
    assert.equal(ok.value.schedule, "0 9 * * 1-5");

    assert.match((parseAgentInput({ triggers: ["on_push"] }, "update", opts) as { message: string }).message, /Unknown trigger/);
    assert.match((parseAgentInput({ schedule: "every day" }, "update", opts) as { message: string }).message, /cron/);
    assert.match((parseAgentInput({ connectors: ["slack"] }, "update", opts) as { message: string }).message, /switched off/);
    assert.match((parseAgentInput({ repos: ["https://x/a.git", "https://y/a.git"] }, "update", opts) as { message: string }).message, /alias/);
    const cleared = parseAgentInput({ schedule: "", repos: null, triggers: [] }, "update", opts);
    assert.ok(cleared.ok);
    assert.deepEqual(cleared.value, { schedule: null, repos: null, triggers: null });
  });

  it("maps token budgets to columns, rejects money limits, unknown keys and non-positive limits, and null clears them all", () => {
    const r = parseAgentInput({ budgets: { perCycleTokens: 50000, perWeekTokens: 200000 } }, "update", opts);
    assert.ok(r.ok);
    assert.deepEqual(r.value, { budgetCycleTokens: 50000, budgetWeekTokens: 200000 });
    assert.equal(parseAgentInput({ budgets: { perWeekUsd: 5 } }, "update", opts).ok, false); // agents have no money limits
    assert.equal(parseAgentInput({ budgets: { perDayTokens: 1 } }, "update", opts).ok, false);
    assert.equal(parseAgentInput({ budgets: { perWeekTokens: 0 } }, "update", opts).ok, false);
    assert.equal(parseAgentInput({ budgets: { perWeekTokens: 1.5 } }, "update", opts).ok, false);
    const cleared = parseAgentInput({ budgets: null }, "update", opts);
    assert.ok(cleared.ok);
    assert.equal(Object.keys(cleared.value).length, 3);
    assert.ok(Object.values(cleared.value).every((v) => v === null));
  });

  it("bounds maxNewTasksPerCycle and only lets callers set active/paused/completed", () => {
    assert.equal(parseAgentInput({ maxNewTasksPerCycle: 0 }, "update", opts).ok, false);
    assert.equal(parseAgentInput({ maxNewTasksPerCycle: 25 }, "update", opts).ok, true);
    assert.equal(parseAgentInput({ maxNewTasksPerCycle: 26 }, "update", opts).ok, false);
    assert.equal(parseAgentInput({ status: "blocked" }, "update", opts).ok, false);
    const r = parseAgentInput({ status: "active" }, "update", opts);
    assert.ok(r.ok);
    assert.deepEqual(r.value, { status: "active", statusReason: null });
  });
});

const B = (p: Partial<AgentBudgets> = {}): AgentBudgets => ({ ...budgetsOf({}), ...p });
const S = (usd: number, tokens = 0) => ({ usd, tokens });

describe("budgets", () => {
  it("blocks when a week, goal or cycle token limit is reached — never on money", () => {
    assert.equal(budgetBlockReason(B(), { week: S(100, 1e9), goal: S(100, 1e9) }), null);
    assert.equal(budgetBlockReason(B({ weekTokens: 1000 }), { week: S(1e6, 10), goal: S(1e6, 10) }), null); // cost alone never blocks
    assert.match(budgetBlockReason(B({ weekTokens: 1000 }), { week: S(0, 1000), goal: S(0, 1000) })!, /Weekly budget reached/);
    assert.match(budgetBlockReason(B({ goalTokens: 1000 }), { week: S(0, 10), goal: S(0, 1000) })!, /Per-goal budget reached.*tokens/);
    assert.equal(budgetBlockReason(B({ cycleTokens: 100 }), { week: S(0, 900), goal: S(0, 900) }), null); // no cycle spend given
    assert.match(budgetBlockReason(B({ cycleTokens: 100 }), { week: S(0, 900), goal: S(0, 900), cycle: S(0, 120) })!, /Per-cycle/);
  });

  it("remaining headroom is the tightest token limit, never negative, null when unlimited", () => {
    const b = B({ weekTokens: 1000, goalTokens: 5000, cycleTokens: 300 });
    assert.deepEqual(remainingBudget(b, { week: S(0, 900), goal: S(0, 900) }), { tokens: 100 });
    assert.deepEqual(remainingBudget(b, { week: S(0, 0), goal: S(0, 0), cycle: S(0, 50) }), { tokens: 250 });
    assert.deepEqual(remainingBudget(b, { week: S(0, 1200), goal: S(0, 1200) }), { tokens: 0 });
    assert.deepEqual(remainingBudget(B(), { week: S(1, 1), goal: S(1, 1) }), { tokens: null });
  });

  it("capBudget keeps the smaller of a task's own budget and the agent's headroom", () => {
    assert.equal(capBudget(5, 2), 2);
    assert.equal(capBudget(1, 2), 1);
    assert.equal(capBudget(null, 2), 2);
    assert.equal(capBudget(undefined, null), null);
  });

  it("counts every token, cache included", () => {
    assert.equal(tokensOf({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4 }), 10);
    assert.equal(tokensOf({}), 0);
  });

  it("leaves cache reads out of what counts toward a budget", () => {
    assert.equal(budgetTokensOf({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4 }), 7);
    assert.equal(budgetTokensOf({}), 0);
  });
});

// A fake cron: "hourly" fires on the next whole hour.
const hourly = (_e: string, after: Date) => new Date(Math.floor(after.getTime() / 3_600_000) * 3_600_000 + 3_600_000);
const T0 = new Date("2026-12-21T10:30:00Z");
const wake = (p: Record<string, unknown> = {}) => ({ status: "active", schedule: "hourly", createdAt: T0, lastWokeAt: null, inFlight: false, ...p });

describe("isScheduleDue / nextScheduledWake", () => {
  it("fires at the first slot after creation or the last wake, once", () => {
    assert.equal(isScheduleDue(wake(), new Date("2026-12-21T10:59:00Z"), hourly), false);
    assert.equal(isScheduleDue(wake(), new Date("2026-12-21T11:00:00Z"), hourly), true);
    // Woke at 11:00 → next slot 12:00, even after a long outage only one wake is due.
    assert.equal(isScheduleDue(wake({ lastWokeAt: new Date("2026-12-21T11:00:00Z") }), new Date("2026-12-21T11:30:00Z"), hourly), false);
    assert.equal(isScheduleDue(wake({ lastWokeAt: new Date("2026-12-21T11:00:00Z") }), new Date("2026-12-22T09:00:00Z"), hourly), true);
  });

  it("never fires while paused/blocked, in flight or without a schedule", () => {
    const late = new Date("2026-12-22T00:00:00Z");
    for (const p of [{ status: "paused" }, { status: "blocked" }, { status: "completed" }, { inFlight: true }, { schedule: null }]) {
      assert.equal(isScheduleDue(wake(p), late, hourly), false, JSON.stringify(p));
    }
    assert.equal(nextScheduledWake(wake({ status: "paused" }), late, hourly), null);
    assert.equal(nextScheduledWake(wake(), T0, hourly)!.toISOString(), "2026-12-21T11:00:00.000Z");
    assert.equal(nextScheduledWake(wake(), late, hourly)!.toISOString(), late.toISOString()); // overdue = now
  });
});

describe("pickEventTrigger", () => {
  const ev = (kind: "task_completed" | "task_failed" | "proposal_decided", at: string, id = "t1") => ({ kind, at: new Date(at), id, title: `Task ${id}` });
  const base = { ...wake({ lastWokeAt: new Date("2026-12-21T09:00:00Z") }), triggers: ["task_failed" as const] };
  const now = new Date("2026-12-21T10:00:00Z");

  it("wakes on a subscribed event after the last wake, oldest first, mentioning the rest", () => {
    const r = pickEventTrigger(base, [ev("task_failed", "2026-12-21T09:40:00Z", "b"), ev("task_failed", "2026-12-21T09:30:00Z", "a"), ev("task_completed", "2026-12-21T09:35:00Z")], now);
    assert.equal(r!.trigger, "task_failed");
    assert.match(r!.detail, /"Task a" \(a\) \(\+1 more\)/);
  });

  it("ignores unsubscribed or old events, inactive agents, in-flight cycles, and debounces", () => {
    assert.equal(pickEventTrigger(base, [ev("task_completed", "2026-12-21T09:30:00Z")], now), null);
    assert.equal(pickEventTrigger(base, [ev("task_failed", "2026-12-21T08:30:00Z")], now), null);
    assert.equal(pickEventTrigger({ ...base, status: "paused" }, [ev("task_failed", "2026-12-21T09:30:00Z")], now), null);
    assert.equal(pickEventTrigger({ ...base, inFlight: true }, [ev("task_failed", "2026-12-21T09:30:00Z")], now), null);
    const justWoke = { ...base, lastWokeAt: new Date(now.getTime() - EVENT_WAKE_MIN_INTERVAL_MS + 1000) };
    assert.equal(pickEventTrigger(justWoke, [ev("task_failed", now.toISOString())], new Date(now.getTime() + 500)), null);
  });

  it("maps task statuses to trigger kinds", () => {
    assert.equal(taskEventKind("completed"), "task_completed");
    assert.equal(taskEventKind("no_changes"), "task_completed");
    assert.equal(taskEventKind("timedout"), "task_failed");
    assert.equal(taskEventKind("running"), null);
  });
});

function summaryInput(p: Partial<SummaryInput> = {}): SummaryInput {
  return {
    agent: { name: "Docs bot", goal: "Every public API documented", successMetric: "documented endpoints", metricTarget: 40, metricCurrent: 31, instructions: "Prefer small PRs.", memoryBlock: "## Memory\n(empty — no pinned facts or learned notes yet)", repos: [{ url: "https://github.com/acme/api.git", alias: "api" }], maxNewTasksPerCycle: 3 },
    trigger: "schedule",
    openTodos: [],
    recentOutcomes: [],
    pendingProposals: [],
    recentDecisions: [],
    recentCycles: [],
    spend: { week: S(1.5, 1000), goal: S(3, 5000) },
    budgets: B({ weekTokens: 5000 }),
    now: T0,
    ...p,
  };
}

describe("buildCycleSummary", () => {
  it("carries goal, metric, memory placeholder, budget and the action cap", () => {
    const s = buildCycleSummary(summaryInput());
    assert.match(s, /## Goal\nEvery public API documented/);
    assert.match(s, /documented endpoints \(current 31, target 40\)/);
    assert.match(s, /## Memory\n\(empty/);
    assert.match(s, /This week: 1,000 of 5,000 tokens/);
    assert.match(s, /at most 3 new/);
  });

  it("caps long lists and clips long lines so the input stays small", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, title: "x".repeat(500), status: "pending", updatedAt: T0 }));
    const s = buildCycleSummary(summaryInput({ openTodos: many, recentOutcomes: many }));
    assert.match(s, /…and 18 more/);
    assert.ok(s.length < 8000, `summary is ${s.length} chars`);
  });
});

describe("parseTriageReply", () => {
  it("reads the JSON verdict, tolerating prose around it", () => {
    assert.deepEqual(parseTriageReply('Sure: {"work": false, "reason": "All queued."}'), { work: false, reason: "All queued." });
    assert.equal(parseTriageReply('{"hasWork": "true"}').work, true);
    assert.equal(parseTriageReply("Yes — a task failed").work, true);
    assert.equal(parseTriageReply("no.").work, false);
  });
  it("returns null (escalate) for an unreadable reply", () => {
    assert.equal(parseTriageReply("hmm").work, null);
    assert.equal(parseTriageReply("{broken").work, null);
  });
});

describe("parseAgentActions", () => {
  const o = { repoAliases: ["api", "web"], maxActions: 3 };
  it("parses tasks (subtask shape), proposals, memory, metric and goal", () => {
    const raw = JSON.stringify({
      summary: "Docs are behind.",
      memoryNotes: [{ text: "Billing docs need the finance team's sign-off.", reason: "Two PRs bounced." }],
      usedNotes: ["n1", "[n2]"],
      metricCurrent: 33,
      goalReached: false,
      tasks: [{ title: "Doc /orders", description: "Write docs", repos: ["api", "nope"] }, { title: "Doc /items", dependsOnPrevious: true }],
      proposals: [{ title: "Rewrite docs site", description: "Move to Astro", rationale: "Faster", repo: "web" }, { title: "bad" }],
    });
    const r = parseAgentActions(raw, o)!;
    assert.equal(r.summary, "Docs are behind.");
    assert.deepEqual(r.memoryNotes, [{ text: "Billing docs need the finance team's sign-off.", reason: "Two PRs bounced." }]);
    assert.deepEqual(r.usedNotes, ["n1", "n2"]);
    assert.equal(r.metricCurrent, 33);
    assert.equal(r.tasks.length, 2);
    assert.deepEqual(r.tasks[0].repos, ["api"]);
    assert.equal(r.tasks[1].description, "Doc /items");
    assert.equal(r.tasks[1].dependsOnPrevious, true);
    assert.deepEqual(r.proposals, [{ title: "Rewrite docs site", description: "Move to Astro", rationale: "Faster", repo: "web" }]);
    assert.ok(r.warnings.some((w) => /nope/.test(w)));
    assert.ok(r.warnings.some((w) => /Proposal #2/.test(w)));
  });

  it("caps tasks + proposals together at maxActions, tasks first", () => {
    const raw = JSON.stringify({
      tasks: [1, 2, 3, 4].map((i) => ({ title: `t${i}` })),
      proposals: [{ title: "p", description: "d" }],
    });
    const r = parseAgentActions(raw, o)!;
    assert.equal(r.tasks.length, 3);
    assert.equal(r.proposals.length, 0);
    assert.ok(r.warnings.some((w) => /2 action\(s\) over the limit/.test(w)));
    const r2 = parseAgentActions(JSON.stringify({ tasks: [{ title: "a" }], proposals: [{ title: "p", description: "d" }, { title: "q", description: "d" }, { title: "r", description: "d" }] }), o)!;
    assert.equal(r2.tasks.length + r2.proposals.length, 3);
  });

  it("proposes no memory when omitted, ignores the old free-text memory, and rejects non-objects", () => {
    assert.deepEqual(parseAgentActions("{}", o)!.memoryNotes, []);
    assert.deepEqual(parseAgentActions("{}", o)!.usedNotes, []);
    const legacy = parseAgentActions(JSON.stringify({ memory: "Everything I did today" }), o)!;
    assert.deepEqual(legacy.memoryNotes, []);
    assert.ok(legacy.warnings.some((w) => /'memory' ignored/.test(w)));
    assert.equal(parseAgentActions("[]", o), null);
    assert.equal(parseAgentActions("nope", o), null);
  });
});

describe("the Inbox update", () => {
  const o = { maxActions: 2, repoAliases: ["api"] } as Parameters<typeof parseAgentActions>[1];

  it("is its own optional field: never taken from the summary, empty when there's nothing to report", () => {
    const r = parseAgentActions(JSON.stringify({ summary: "A long account of the cycle.", update: "Signups doubled this week." }), o)!;
    assert.deepEqual([r.summary, r.update], ["A long account of the cycle.", "Signups doubled this week."]);
    assert.equal(parseAgentActions(JSON.stringify({ summary: "Checked everything." }), o)!.update, "");
    assert.equal(parseAgentActions(JSON.stringify({ summary: "x", update: "Nothing to report." }), o)!.update, "");
  });

  it("the cycle prompt asks for it, with the length and when to leave it empty", () => {
    const d = buildCycleDescription({ name: "Docs bot", maxActions: 2, repoAliases: ["api"], hasTeam: false });
    assert.match(d, /"update": ""/);
    assert.match(d, /280 characters/);
    assert.match(d, /empty/i);
  });
});

describe("buildCycleDescription / serializeAgent", () => {
  it("tells the planning run where to write and how many actions it may take", () => {
    const d = buildCycleDescription({ name: "Docs bot", maxActions: 2, repoAliases: ["api"], hasTeam: true });
    assert.match(d, /\.agent-actions\.json/);
    assert.match(d, /1–2/);
    assert.match(d, /never commits or pushes/);
    assert.match(d, /team pipeline/);
    assert.match(d, /can change code, commit and push/);
    assert.match(d, /queued and run right away/);
    const asks = buildCycleDescription({ name: "Docs bot", maxActions: 2, repoAliases: [], hasTeam: false, requireTaskApproval: true });
    assert.match(asks, /approves every task before it is created/);
    assert.doesNotMatch(asks, /run right away/);
  });

  it("says whether memory notes are saved or wait, and how to correct one", () => {
    const base = { name: "Docs bot", maxActions: 2, repoAliases: [], hasTeam: false };
    const saves = buildCycleDescription(base);
    assert.match(saves, /saved right away/);
    assert.match(saves, /"id": "<id of a learned note that is outdated>"/);
    assert.match(saves, /pinned facts belong to your user/);
    const asks = buildCycleDescription({ ...base, requireMemoryApproval: true });
    assert.match(asks, /approves each note before it is kept/);
    assert.doesNotMatch(asks, /saved right away|learned note that is outdated/);
  });

  it("exposes stored JSON columns as lists and budgets by their API names", () => {
    const a = serializeAgent({
      id: "a1", name: "n", goal: "g", repos: JSON.stringify([{ url: "https://github.com/acme/api.git" }]), connectors: '["gmail"]',
      triggers: '["task_failed","bogus"]', budgetWeekTokens: 5000, budgetWeekUsd: 5, status: "active", createdAt: T0, updatedAt: T0,
    });
    assert.deepEqual(a.repos, [{ url: "https://github.com/acme/api.git", alias: "api" }]);
    assert.deepEqual(a.connectors, []); // stored, but connectors are switched off
    assert.deepEqual(a.triggers, ["task_failed"]);
    assert.deepEqual(a.budgets, { perCycleTokens: null, perWeekTokens: 5000, perGoalTokens: null }); // no money limits, even from a stray column
    assert.equal(a.maxNewTasksPerCycle, 3);
  });
});

describe("agentShellRow / deriveAgentStatus", () => {
  const row = (p: Record<string, unknown> = {}) => agentShellRow({ id: "a1", name: "Docs bot", status: "active", working: false, waitingItems: 0, nextWakeAt: null, ...p }, T0);
  it("shows blocked first, then working, needs you and idle with the next run", () => {
    assert.equal(row().initials, "DB");
    assert.equal(row().href, "/agents/a1");
    const blocked = row({ status: "blocked", statusReason: "Weekly budget reached: 5,000 of 5,000 tokens used." });
    assert.deepEqual([blocked.statusLabel, blocked.detail, blocked.needsYou, blocked.state], ["Blocked", "Weekly budget reached", true, "blocked"]);
    assert.equal(row({ working: true }).statusLabel, "Working");
    assert.deepEqual([row({ working: true, waitingItems: 1 }).statusLabel, row({ working: true, waitingItems: 1 }).needsYou], ["Working", true]);
    assert.deepEqual([row({ waitingItems: 2 }).statusLabel, row({ waitingItems: 2 }).detail, row({ waitingItems: 2 }).tone], ["Needs you", "2 waiting for you", "needs"]);
    assert.deepEqual([row({ nextWakeAt: new Date(T0.getTime() + 3 * 3_600_000) }).detail, row({ nextWakeAt: new Date(T0.getTime() + 3_600_000) }).tone], ["next run in 3h", "scheduled"]);
    assert.deepEqual([row({ status: "paused" }).statusLabel, row({ status: "paused" }).detail], ["Idle", "paused"]);
    assert.equal(row().needsYou, false);
  });

  it("is blocked by a missing connector or a failed last cycle", () => {
    assert.deepEqual([row({ missingConnectors: ["Gmail"] }).statusLabel, row({ missingConnectors: ["Gmail"] }).detail], ["Blocked", "Gmail not connected"]);
    const failed = deriveAgentStatus({ status: "active", working: false, waitingItems: 0, nextWakeAt: null, lastCycleStatus: "failed", lastCycleError: "Planning run failed: timeout" }, T0);
    assert.deepEqual([failed.state, failed.detail], ["blocked", "last cycle failed: Planning run failed"]);
    // A cycle running again isn't blocked by the earlier failure.
    assert.equal(deriveAgentStatus({ status: "active", working: true, waitingItems: 0, nextWakeAt: null, lastCycleStatus: "failed" }, T0).state, "working");
    assert.equal(deriveAgentStatus({ status: "active", working: false, waitingItems: 0, nextWakeAt: null, lastCycleStatus: "completed" }, T0).state, "idle");
  });
});


describe("self-modification guard", () => {
  const own = { taskId: "t1", ownerAgentIds: ["a1"], isCycleRun: false };
  const cycle = { taskId: "t2", ownerAgentIds: ["a1"], isCycleRun: true };
  const plain = { taskId: "t3", ownerAgentIds: [], isCycleRun: false };

  it("refuses a run of the target agent and any cycle run", () => {
    assert.match(selfModificationRefusal(own, "a1", "update_agent") ?? "", /^update_agent refused: .*task t1, a task owned by this agent/);
    assert.equal(selfModificationRefusal(own, "a2", "update_agent"), null);
    assert.match(selfModificationRefusal(cycle, "a2", "resume_agent") ?? "", /an agent's cycle run/);
    assert.equal(selfModificationRefusal(plain, "a1", "delete_agent"), null);
    assert.equal(selfModificationRefusal(null, "a1", "delete_agent"), null);
  });

  it("keeps agent runs away from approval rules", () => {
    assert.equal(isAgentRun(plain), false);
    assert.equal(isAgentRun(own), true);
    assert.match(agentRunRulesRefusal(own, "create_approval_rule") ?? "", /create_approval_rule refused/);
    assert.equal(agentRunRulesRefusal(plain, "create_approval_rule"), null);
    assert.equal(agentRunRulesRefusal(undefined, "create_approval_rule"), null);
  });

  it("never lets a run decide its own request (selfApprovalRefusal)", () => {
    const subject = (taskId: string | null, taskChain: string[], agentIds: string[]) => ({ taskId, taskChain, agentIds });
    const caller = { taskId: "t1", ownerAgentIds: [], isCycleRun: false, taskChain: ["t1", "t0"] };
    assert.match(selfApprovalRefusal(caller, subject("t1", ["t1"], []), "review_task") ?? "", /^review_task refused: .*task t1, which is the task this decision is about/);
    assert.match(selfApprovalRefusal(caller, subject("t0", ["t0"], []), "review_task") ?? "", /is a subtask of the task/);
    assert.match(selfApprovalRefusal(caller, subject("t5", ["t5", "t1"], []), "review_task") ?? "", /started the task/);
    assert.equal(selfApprovalRefusal(caller, subject("t9", ["t9"], []), "review_task"), null);
    // Owned by, or a cycle of, the producing agent.
    assert.match(selfApprovalRefusal({ ...own, taskChain: ["t1"] }, subject("t9", ["t9"], ["a1"]), "approve_team_stage") ?? "", /is run by agent a1, which produced this request/);
    assert.match(selfApprovalRefusal({ taskId: "c1", ownerAgentIds: [], isCycleRun: true, cycleAgentIds: ["a1"] }, subject(null, [], ["a1"]), "decide_inbox_item") ?? "", /agent a1/);
    assert.equal(selfApprovalRefusal({ ...own, taskChain: ["t1"] }, subject("t9", ["t9"], ["a2"]), "approve_team_stage"), null);
    assert.equal(selfApprovalRefusal(null, subject("t1", ["t1"], []), "review_task"), null);
  });
});

describe("MCP servers attached to an agent (connectors)", () => {
  const servers = [{ id: "s1", name: "obi" }, { id: "s2", name: "social-media-manager" }, { id: "s3", name: "Notion" }];

  it("parses a list, null, or { add, remove } and rejects anything else", () => {
    assert.deepEqual(parseMcpServerSelection(["obi", " s2 "]), { ok: true, value: { set: ["obi", "s2"] } });
    assert.deepEqual(parseMcpServerSelection(null), { ok: true, value: { set: [] } });
    assert.deepEqual(parseMcpServerSelection([]), { ok: true, value: { set: [] } });
    assert.deepEqual(parseMcpServerSelection({ add: ["obi"] }), { ok: true, value: { add: ["obi"], remove: [] } });
    for (const bad of ["obi", 3, [1], [""], { add: "obi" }, { add: [], remove: [] }, { attach: ["obi"] }]) {
      const r = parseMcpServerSelection(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.match((r as { message: string }).message, /'connectors'/);
    }
  });

  it("resolves ids and names (case-insensitive), replacing or editing the list", () => {
    assert.deepEqual(resolveMcpServerSelection({ set: ["OBI", "s3", "obi"] }, ["s2"], servers), { ok: true, value: ["s1", "s3"] });
    assert.deepEqual(resolveMcpServerSelection({ set: [] }, ["s2"], servers), { ok: true, value: [] });
    assert.deepEqual(resolveMcpServerSelection({ add: ["notion", "s2"], remove: [] }, ["s2", "gone"], servers), { ok: true, value: ["s2", "s3"] });
    assert.deepEqual(resolveMcpServerSelection({ add: [], remove: ["social-media-manager"] }, ["s1", "s2"], servers), { ok: true, value: ["s1"] });
    // Removing one that isn't attached is fine.
    assert.deepEqual(resolveMcpServerSelection({ add: [], remove: ["obi"] }, ["s2"], servers), { ok: true, value: ["s2"] });
  });

  it("refuses a server that doesn't exist and names the configured ones", () => {
    const r = resolveMcpServerSelection({ set: ["obi", "nope"] }, [], servers);
    assert.equal(r.ok, false);
    assert.match((r as { message: string }).message, /no MCP server 'nope'.*Configured: obi, social-media-manager, Notion/);
    const empty = resolveMcpServerSelection({ add: ["x"], remove: [] }, [], []);
    assert.match((empty as { message: string }).message, /Settings → MCP Servers/);
    assert.equal(resolveMcpServerSelection({ add: [], remove: ["ghost"] }, [], servers).ok, false);
  });

  it("parseAgentInput stores resolved ids as JSON, and null for none", () => {
    const r = parseAgentInput({ mcpServers: ["s1", "s2", "s1"] }, "update", opts);
    assert.ok(r.ok);
    assert.equal(r.value.mcpServers, JSON.stringify(["s1", "s2"]));
    const none = parseAgentInput({ mcpServers: null }, "update", opts);
    assert.ok(none.ok);
    assert.equal(none.value.mcpServers, null);
    assert.equal(parseAgentInput({ mcpServers: "s1" }, "update", opts).ok, false);
    assert.deepEqual(serializeAgent({ id: "a", name: "n", goal: "g", status: "active", mcpServers: JSON.stringify(["s1"]), createdAt: new Date(), updatedAt: new Date() }).mcpServerIds, ["s1"]);
  });

  it("refuses permission changes from any agent run, not from users or plain tasks", () => {
    const own = { taskId: "t1", ownerAgentIds: ["a1"], isCycleRun: false };
    assert.match(agentRunPermissionsRefusal(own, "update_agent") ?? "", /^update_agent refused: .*task t1.*attach MCP servers/);
    assert.match(agentRunPermissionsRefusal({ taskId: "c1", ownerAgentIds: [], isCycleRun: true }, "grant_agent_secret", "grant or revoke Vault secrets") ?? "", /grant or revoke Vault secrets/);
    assert.equal(agentRunPermissionsRefusal({ taskId: "p1", ownerAgentIds: [], isCycleRun: false }, "update_agent"), null);
    assert.equal(agentRunPermissionsRefusal(null, "update_agent"), null);
  });
});

describe("planningRunModel", () => {
  const run = { agentId: "a1", labels: JSON.stringify(["agent-cycle"]), model: null };
  it("is the running connection's strong model, for planning runs only", () => {
    assert.equal(planningRunModel(run, { strong: "big" }), "big");
    assert.equal(planningRunModel(run, {}), undefined);
    assert.equal(planningRunModel({ ...run, model: "chosen" }, { strong: "big" }), undefined);
    assert.equal(planningRunModel({ ...run, labels: JSON.stringify(["agent"]) }, { strong: "big" }), undefined);
    assert.equal(planningRunModel({ ...run, agentId: null }, { strong: "big" }), undefined);
  });
});

// Approval rules' pure half: config validation, which rule decides, the cost estimate,
// fingerprints and grants, the agent's request file, prompt sections and decision outcomes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CYCLE_TASK_LABEL } from "../agents";
import {
  APPROVAL_REQUESTS_FILE,
  INTERNAL_RUN_LABELS,
  buildApprovalDecisionsPromptSection,
  buildApprovalRulesPromptSection,
  canonicalJson,
  describeRule,
  estimateTaskCost,
  evaluateRules,
  findGrant,
  globMatch,
  isInternalPlanningRun,
  normalizeRuleConfig,
  outcomeAfterDecision,
  parseAgentApprovalRequests,
  pushOnlyGrant,
  secretDecisions,
  stableHash,
  toolCallFingerprint,
  validateRuleInput,
  type ApprovalRuleLike,
  type RequestRowLike,
  type TaskRuleScope,
} from "../approval-rules";

let n = 0;
function rule(partial: Partial<ApprovalRuleLike> & Pick<ApprovalRuleLike, "action">): ApprovalRuleLike {
  return { id: `r${++n}`, scope: "global", agentId: null, effect: "require", config: {}, enabled: true, ...partial };
}

const TASK: TaskRuleScope = { agentId: "agent1" };

describe("normalizeRuleConfig", () => {
  it("defaults protected branches to main and master", () => {
    assert.deepEqual(normalizeRuleConfig("push_protected_branch", "require", {}), { ok: true, value: { branches: ["main", "master"] } });
    assert.deepEqual(normalizeRuleConfig("push_protected_branch", "require", { branches: "main, release/*" }), { ok: true, value: { branches: ["main", "release/*"] } });
  });
  it("requires a dollar limit on a require cost rule but not on an allow", () => {
    assert.equal(normalizeRuleConfig("cost_over", "require", {}).ok, false);
    assert.deepEqual(normalizeRuleConfig("cost_over", "require", { usd: "5" }), { ok: true, value: { usd: 5 } });
    assert.deepEqual(normalizeRuleConfig("cost_over", "allow", {}), { ok: true, value: {} });
    assert.equal(normalizeRuleConfig("cost_over", "require", { usd: -1 }).ok, false);
  });
  it("checks secret ids", () => {
    assert.equal(normalizeRuleConfig("use_secret", "require", { secrets: ["connector:gmail", "mcp:*"] }).ok, true);
    assert.equal(normalizeRuleConfig("use_secret", "require", { secrets: ["gmail"] }).ok, false);
    assert.equal(normalizeRuleConfig("use_secret", "require", { secrets: ["vault:stripe-*", "vault:portal"] }).ok, true);
  });
  it("accepts a JSON string and rejects junk", () => {
    assert.equal(normalizeRuleConfig("public_post", "require", "{}").ok, true);
    assert.equal(normalizeRuleConfig("public_post", "require", "{nope").ok, false);
  });
});

describe("validateRuleInput", () => {
  it("refuses the removed repository scope and a repoUrl", () => {
    const scoped = validateRuleInput({ scope: "repository", repoUrl: "https://github.com/acme/api.git", action: "public_post" });
    assert.ok(!scoped.ok && /Repository-scoped rules were removed/.test(scoped.error));
    const withUrl = validateRuleInput({ repoUrl: "https://github.com/acme/api.git", action: "public_post" });
    assert.ok(!withUrl.ok && /Repository-scoped rules were removed/.test(withUrl.error));
    assert.equal(validateRuleInput({ scope: "everywhere", action: "public_post" }).ok, false);
  });
  it("needs a target for the agent scope", () => {
    assert.equal(validateRuleInput({ scope: "agent", action: "public_post" }).ok, false);
    const ok = validateRuleInput({ scope: "agent", agentId: "a1", action: "public_post" });
    assert.ok(ok.ok && ok.value.agentId === "a1" && ok.value.effect === "require" && ok.value.enabled);
  });
  it("merges an update over the existing rule", () => {
    const created = validateRuleInput({ action: "cost_over", config: { usd: 3 } });
    assert.ok(created.ok);
    const updated = validateRuleInput({ enabled: false }, created.value);
    assert.ok(updated.ok);
    assert.equal(updated.value.enabled, false);
    assert.equal(updated.value.config.usd, 3);
  });
  it("rejects unknown actions", () => {
    assert.equal(validateRuleInput({ action: "launch_missiles" }).ok, false);
  });
});

describe("globMatch", () => {
  it("matches * across slashes", () => {
    assert.ok(globMatch("release/*", "release/1.2"));
    assert.ok(!globMatch("main", "main2"));
    assert.ok(globMatch("MCP:*", "mcp:social", true));
  });
});

describe("evaluateRules", () => {
  it("requires approval for a matching global rule", () => {
    const r = evaluateRules([rule({ action: "push_protected_branch", config: { branches: ["main"] } })], TASK, { action: "push_protected_branch", branch: "main" });
    assert.equal(r.required, true);
    assert.match(r.reason, /pushing to main needs approval/);
    assert.equal(evaluateRules([rule({ action: "push_protected_branch", config: { branches: ["main"] } })], TASK, { action: "push_protected_branch", branch: "ai/x" }).required, false);
  });
  it("lets a more specific allow exempt a broader require", () => {
    const rules = [
      rule({ action: "public_post" }),
      rule({ action: "public_post", scope: "agent", agentId: "agent1", effect: "allow" }),
    ];
    assert.equal(evaluateRules(rules, TASK, { action: "public_post" }).required, false);
    assert.equal(evaluateRules(rules, { agentId: "other" }, { action: "public_post" }).required, true);
    assert.equal(evaluateRules(rules, { agentId: null }, { action: "public_post" }).required, true);
  });
  it("resolves agent > global: the agent's rules decide its tasks, global rules everyone else's", () => {
    const rules = [
      rule({ action: "external_message", effect: "allow" }),
      rule({ action: "external_message", scope: "agent", agentId: "agent1" }),
    ];
    const r = evaluateRules(rules, TASK, { action: "external_message" });
    assert.equal(r.required, true);
    assert.equal(r.deciding.length, 1);
    assert.equal(r.deciding[0]!.scope, "agent");
    assert.equal(evaluateRules(rules, { agentId: null }, { action: "external_message" }).required, false);
  });
  it("adds requires up across scopes", () => {
    const rules = [
      rule({ action: "push_protected_branch", config: { branches: ["main"] } }),
      rule({ action: "push_protected_branch", scope: "agent", agentId: "agent1", config: { branches: ["release/*"] } }),
    ];
    assert.equal(evaluateRules(rules, TASK, { action: "push_protected_branch", branch: "main" }).required, true);
    assert.equal(evaluateRules(rules, TASK, { action: "push_protected_branch", branch: "release/2" }).required, true);
  });
  it("prefers require over allow in the same scope", () => {
    const rules = [rule({ action: "external_message" }), rule({ action: "external_message", effect: "allow" })];
    assert.equal(evaluateRules(rules, TASK, { action: "external_message" }).required, true);
  });
  it("skips disabled rules, other agents' rules and old repository rows", () => {
    const rules = [
      rule({ action: "public_post", enabled: false }),
      rule({ action: "public_post", scope: "agent", agentId: "agent2" }),
      // An unconverted row of the removed scope never applies on its own (it is converted first).
      rule({ action: "public_post", scope: "repository" }),
    ];
    assert.equal(evaluateRules(rules, TASK, { action: "public_post" }).required, false);
  });
  it("compares cost estimates with the limit, and allow covers up to its limit", () => {
    const rules = [rule({ action: "cost_over", config: { usd: 2 } }), rule({ action: "cost_over", scope: "agent", agentId: "agent1", effect: "allow", config: { usd: 10 } })];
    assert.equal(evaluateRules([rules[0]], TASK, { action: "cost_over", estimateUsd: 1 }).required, false);
    assert.equal(evaluateRules([rules[0]], TASK, { action: "cost_over", estimateUsd: 3 }).required, true);
    assert.equal(evaluateRules(rules, TASK, { action: "cost_over", estimateUsd: 5 }).required, false);
    assert.equal(evaluateRules(rules, TASK, { action: "cost_over", estimateUsd: 12 }).required, true);
    assert.equal(evaluateRules([rules[0]], TASK, { action: "cost_over", estimateUsd: null }).required, false);
    assert.equal(evaluateRules([rule({ action: "cost_over", config: { usd: 2, requireWhenUnknown: true } })], TASK, { action: "cost_over", estimateUsd: null }).required, true);
  });
  it("matches secrets by id or glob, and an empty list means any", () => {
    assert.equal(evaluateRules([rule({ action: "use_secret", config: { secrets: ["mcp:*"] } })], TASK, { action: "use_secret", secret: "mcp:social" }).required, true);
    assert.equal(evaluateRules([rule({ action: "use_secret", config: { secrets: ["mcp:*"] } })], TASK, { action: "use_secret", secret: "connector:gmail" }).required, false);
    assert.equal(evaluateRules([rule({ action: "use_secret", config: { secrets: ["vault:stripe-*"] } })], TASK, { action: "use_secret", secret: "vault:stripe-live" }).required, true);
    assert.equal(evaluateRules([rule({ action: "use_secret", config: { secrets: ["vault:stripe-*"] } })], TASK, { action: "use_secret", secret: "vault:sendgrid" }).required, false);
    assert.equal(evaluateRules([rule({ action: "use_secret", config: { secrets: [] } })], TASK, { action: "use_secret", secret: "tool:github-cli" }).required, true);
  });
});

describe("describeRule", () => {
  it("names the scope and what it does", () => {
    assert.equal(describeRule(rule({ action: "cost_over", config: { usd: 5 } })), "Global rule: tasks estimated over $5.00 need approval");
    assert.match(describeRule(rule({ action: "public_post", scope: "agent", agentId: "a1", note: "brand" }), "Social bot"), /^Agent rule \(Social bot\): posting publicly needs approval — brand$/);
  });
});

describe("estimateTaskCost", () => {
  it("uses the cost budget first", () => {
    assert.equal(estimateTaskCost({ costBudget: 4, history: { costs: [1, 1, 1], label: "x" } }).usd, 4);
  });
  it("uses the median of enough history", () => {
    assert.equal(estimateTaskCost({ history: { costs: [1, 9, 2], label: "tasks on api" } }).usd, 2);
    assert.equal(estimateTaskCost({ history: { costs: [1, 2, 3, 4], label: "tasks on api" } }).usd, 2.5);
  });
  it("is unknown without enough history", () => {
    assert.equal(estimateTaskCost({ history: { costs: [1, 2], label: "x" } }).usd, null);
  });
});

describe("fingerprints and grants", () => {
  it("is stable across key order", () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] }), canonicalJson({ a: [{ c: 2, d: 1 }], b: 1 }));
    assert.equal(toolCallFingerprint("gmail_send_message", { to: "a", body: "b" }), toolCallFingerprint("gmail_send_message", { body: "b", to: "a" }));
    assert.notEqual(stableHash("a"), stableHash("b"));
    assert.equal(stableHash("x").length, 16);
  });
  const row = (p: Partial<RequestRowLike>): RequestRowLike => ({ id: "q", action: "external_message", phase: "during_run", status: "approved", fingerprint: "f", title: "t", ...p });
  it("finds an unused approved grant", () => {
    assert.equal(findGrant([row({ status: "rejected" })], "f"), null);
    assert.equal(findGrant([row({ consumedAt: new Date() })], "f"), null);
    assert.ok(findGrant([row({})], "f"));
  });
  it("tracks the latest decision per secret", () => {
    const d = secretDecisions([
      row({ action: "use_secret", status: "approved", decidedAt: "2026-01-01", payload: JSON.stringify({ secrets: [{ id: "mcp:a" }, { id: "mcp:b" }] }) }),
      row({ action: "use_secret", status: "rejected", decidedAt: "2026-01-02", payload: JSON.stringify({ secrets: [{ id: "mcp:b" }] }) }),
    ]);
    assert.deepEqual([...d.approved], ["mcp:a"]);
    assert.deepEqual([...d.rejected], ["mcp:b"]);
  });
  it("makes the next run push-only after an approved push", () => {
    const approved = row({ phase: "before_push", action: "push_protected_branch", requestedAt: "2026-01-02" });
    assert.equal(pushOnlyGrant([row({ phase: "before_push", status: "rejected", requestedAt: "2026-01-01" }), approved]), approved);
    assert.equal(pushOnlyGrant([approved, row({ phase: "before_push", status: "rejected", requestedAt: "2026-01-03" })]), null);
    assert.equal(pushOnlyGrant([{ ...approved, consumedAt: "2026-01-02" }]), null);
  });
});

describe("parseAgentApprovalRequests", () => {
  it("keeps valid entries and reports bad ones", () => {
    const { items, errors } = parseAgentApprovalRequests(JSON.stringify([
      { action: "public_post", summary: "Post launch\nnews", details: "Hello world", target: "IG" },
      { action: "push_protected_branch", summary: "x", details: "y" },
      { action: "external_message", summary: "", details: "y" },
    ]));
    assert.equal(items.length, 1);
    assert.equal(items[0].summary, "Post launch news");
    assert.equal(errors.length, 2);
  });
  it("accepts a single object and rejects bad JSON", () => {
    assert.equal(parseAgentApprovalRequests(JSON.stringify({ action: "external_message", summary: "Email Bob", details: "Hi Bob" })).items.length, 1);
    assert.equal(parseAgentApprovalRequests("{").errors.length, 1);
  });
});

describe("prompt sections", () => {
  it("explains how to ask, only for what rules cover", () => {
    assert.equal(buildApprovalRulesPromptSection({ workspacePath: "/w", actions: [] }), "");
    const s = buildApprovalRulesPromptSection({ workspacePath: "/w/", actions: ["public_post"], gatedTools: ["gmail_send_message"], protectedBranches: ["main"] });
    assert.match(s, new RegExp(`/w/${APPROVAL_REQUESTS_FILE.replace(".", "\\.")}`));
    assert.match(s, /gmail_send_message/);
    assert.match(s, /Pushing to main/);
    assert.doesNotMatch(s, /external_message/);
  });
  it("tells the agent each decision", () => {
    const s = buildApprovalDecisionsPromptSection([
      { id: "1", action: "public_post", phase: "during_run", status: "approved", fingerprint: "declared:x", title: "Post launch", decisionNote: null },
      { id: "2", action: "external_message", phase: "during_run", status: "rejected", fingerprint: "tool:y", title: "Email Bob", decisionNote: "Wrong tone" },
    ]);
    assert.match(s, /Approved:\*\* Post launch\. Go ahead/);
    assert.match(s, /Rejected:\*\* Email Bob\. Reason: Wrong tone/);
    assert.equal(buildApprovalDecisionsPromptSection([]), "");
  });
});

describe("outcomeAfterDecision", () => {
  it("cancels on a rejected cost gate", () => {
    assert.equal(outcomeAfterDecision([{ action: "cost_over", phase: "before_run", status: "rejected", decisionNote: "too much" }]).kind, "cancel");
  });
  it("waits for the rest, then re-queues", () => {
    assert.equal(outcomeAfterDecision([{ action: "use_secret", phase: "before_run", status: "approved" }, { action: "cost_over", phase: "before_run", status: "pending" }]).kind, "wait");
    assert.deepEqual(outcomeAfterDecision([{ action: "use_secret", phase: "before_run", status: "rejected" }]), { kind: "requeue", bumpRetry: false });
    assert.deepEqual(outcomeAfterDecision([{ action: "push_protected_branch", phase: "before_push", status: "approved" }]), { kind: "requeue", bumpRetry: true });
  });
});

describe("isInternalPlanningRun", () => {
  it("uses the real planning-run labels", () => {
    assert.deepEqual([...INTERNAL_RUN_LABELS], [CYCLE_TASK_LABEL]);
  });
  it("spots agent cycles; the old suggestion-scan label no longer skips the gates", () => {
    assert.equal(isInternalPlanningRun(JSON.stringify(["agent-cycle"])), true);
    assert.equal(isInternalPlanningRun(JSON.stringify(["x", "suggestion-scan"])), false);
    assert.equal(isInternalPlanningRun(JSON.stringify(["deploy"])), false);
    assert.equal(isInternalPlanningRun(null), false);
    assert.equal(isInternalPlanningRun("not json"), false);
  });
});

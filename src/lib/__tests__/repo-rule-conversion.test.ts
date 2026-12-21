// The plan for converting the removed repository-scoped approval rules: enabled require rules
// become agent rules on every agent working in the repo plus a global rule (tasks no agent owns
// stay protected); allow / disabled / unknown rules are dropped and logged; nothing is duplicated.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentRepoKeys, planRepoRuleConversion, type LegacyRepoRule } from "../repo-rule-conversion";

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/acme/web.git";

let n = 0;
function legacy(partial: Partial<LegacyRepoRule> = {}): LegacyRepoRule {
  return { id: `old${++n}`, scopeKey: "github.com/acme/api", repoUrl: API, action: "push_protected_branch", effect: "require", config: JSON.stringify({ branches: ["main"] }), note: null, enabled: true, createdByUserId: "u1", ...partial };
}

const agents = [
  { id: "a1", name: "Release bot", repos: JSON.stringify([{ url: "git@github.com:acme/api.git", alias: "api" }]) },
  { id: "a2", name: "Web bot", repos: JSON.stringify([{ url: WEB, alias: "web" }]) },
  { id: "a3", name: "Both", repos: JSON.stringify([{ url: API, alias: "api" }, { url: WEB, alias: "web" }]) },
];

describe("agentRepoKeys", () => {
  it("normalizes each repo URL, tolerating junk", () => {
    assert.deepEqual(agentRepoKeys(agents[0]!.repos), ["github.com/acme/api"]);
    assert.deepEqual(agentRepoKeys("nope"), []);
    assert.deepEqual(agentRepoKeys(null), []);
  });
});

describe("planRepoRuleConversion", () => {
  it("turns a require rule into agent rules on every agent in that repo plus a global rule", () => {
    const plan = planRepoRuleConversion([legacy({ note: "release freeze" })], agents, [], { "github.com/acme/api": "api" });
    const agentRules = plan.creates.filter((c) => c.scope === "agent").map((c) => c.agentId).sort();
    assert.deepEqual(agentRules, ["a1", "a3"]);
    const global = plan.creates.filter((c) => c.scope === "global");
    assert.equal(global.length, 1);
    for (const c of plan.creates) {
      assert.equal(c.action, "push_protected_branch");
      assert.equal(c.effect, "require");
      assert.equal(c.enabled, true);
      assert.deepEqual(JSON.parse(c.config), { branches: ["main"] });
      assert.equal(c.createdByUserId, "u1");
      assert.match(c.note, /Converted from the repository rule for api/);
      assert.match(c.note, /Original note: release freeze/);
    }
    assert.match(global[0]!.note, /now applies to every task/);
    assert.match(plan.log[0]!, /converted: agent rules on Release bot and Both; a global rule, so tasks no agent owns stay protected/);
  });

  it("still keeps a global rule when no agent works in the repo", () => {
    const plan = planRepoRuleConversion([legacy({ scopeKey: "github.com/acme/solo", repoUrl: "https://github.com/acme/solo.git" })], agents, []);
    assert.deepEqual(plan.creates.map((c) => c.scope), ["global"]);
    assert.match(plan.log[0]!, /no agent works in this repository/);
  });

  it("drops allow, disabled and unknown rules, logging each", () => {
    const plan = planRepoRuleConversion(
      [legacy({ effect: "allow" }), legacy({ enabled: false }), legacy({ action: "launch_missiles" })],
      agents,
      [],
    );
    assert.equal(plan.creates.length, 0);
    assert.match(plan.log[0]!, /dropped: an allow rule/);
    assert.match(plan.log[1]!, /dropped: it was switched off/);
    assert.match(plan.log[2]!, /dropped: unknown action/);
    assert.match(plan.log[3]!, /Converted 0 repository rules into 0 new rules; dropped 3/);
  });

  it("doesn't duplicate an equivalent existing rule, and merges identical rules from several repos", () => {
    const existing = [{ scope: "global", agentId: null, action: "push_protected_branch", effect: "require", config: JSON.stringify({ branches: ["main"] }), enabled: true }];
    const plan = planRepoRuleConversion(
      [legacy(), legacy({ scopeKey: "github.com/acme/web", repoUrl: WEB })],
      agents,
      existing,
      { "github.com/acme/api": "api", "github.com/acme/web": "web" },
    );
    assert.equal(plan.creates.filter((c) => c.scope === "global").length, 0);
    assert.match(plan.log[0]!, /an equivalent global rule already existed/);
    // a3 works in both repos: one rule, from both.
    const both = plan.creates.filter((c) => c.agentId === "a3");
    assert.equal(both.length, 1);
    assert.match(both[0]!.note, /repository rules for api and web/);
    assert.equal(both[0]!.fromRuleIds.length, 2);
    assert.deepEqual(plan.creates.map((c) => c.agentId).sort(), ["a1", "a2", "a3"]);
  });

  it("an existing disabled or allow rule doesn't count as covering", () => {
    const existing = [
      { scope: "global", agentId: null, action: "push_protected_branch", effect: "require", config: JSON.stringify({ branches: ["main"] }), enabled: false },
      { scope: "agent", agentId: "a1", action: "push_protected_branch", effect: "allow", config: JSON.stringify({ branches: ["main"] }), enabled: true },
    ];
    const plan = planRepoRuleConversion([legacy()], agents, existing);
    assert.deepEqual(plan.creates.map((c) => c.agentId ?? "global").sort(), ["a1", "a3", "global"]);
  });

  it("keeps cost and secret settings", () => {
    const plan = planRepoRuleConversion([legacy({ action: "cost_over", config: JSON.stringify({ usd: 5, requireWhenUnknown: true }) })], [], []);
    assert.deepEqual(JSON.parse(plan.creates[0]!.config), { usd: 5, requireWhenUnknown: true });
  });
});

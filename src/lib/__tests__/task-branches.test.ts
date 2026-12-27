// Which branch a task starts from and where its work goes: the precedence rule (task → agent →
// saved repository → system), branch name and mode validation, merging an agent's settings on
// update, the agent markers on TaskRepo, and the preview shown before a task is approved.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  branchNameError,
  branchPreview,
  branchPreviewText,
  copyTaskRepo,
  describeBranchSettings,
  keepBranchAgents,
  mergeBranchSettings,
  missingBranchMessage,
  requiredBranches,
  resolveTaskBranches,
  storedBranchSettings,
  type AgentBranches,
  type RepoGitDefaults,
} from "../task-branches";

const APP = "https://github.com/acme/app.git";
const APP_SSH = "git@github.com:acme/app.git";
const WEB = "https://github.com/acme/web.git";

const saved: RepoGitDefaults[] = [{ url: APP, defaultBranch: "develop", defaultGitMode: "target", defaultTargetBranch: "develop" }];
const agent: AgentBranches = { name: "Fixer", repos: [{ url: APP_SSH, baseBranch: "agent", afterCompletion: "target", targetBranch: "agent" }] };
const app = { url: APP, alias: "app" };
const web = { url: WEB, alias: "web" };

describe("precedence", () => {
  it("the task's own value beats the agent's, the agent's beats the repository's, else the system default", () => {
    const own = resolveTaskBranches({ repos: [{ ...app, branch: "hotfix" }], choice: { createPR: true }, agent, saved });
    assert.equal(own.repos[0].branch, "hotfix");
    assert.equal(own.repos[0].branchSource, "task");
    assert.deepEqual(own.git, { pushToMain: false, createPR: true, targetBranch: null });
    assert.equal(own.gitSource, "task");
    assert.equal(own.repos[0].branchAgent, null);
    assert.equal(own.repos[0].targetBranchAgent, null);

    // The agent has the SSH form of the same repository.
    const byAgent = resolveTaskBranches({ repos: [app], agent, saved });
    assert.equal(byAgent.repos[0].branch, "agent");
    assert.deepEqual(byAgent.git, { pushToMain: false, createPR: false, targetBranch: "agent" });
    assert.deepEqual([byAgent.repos[0].branchSource, byAgent.gitSource], ["agent", "agent"]);
    assert.deepEqual([byAgent.repos[0].branchAgent, byAgent.repos[0].targetBranchAgent], ["Fixer", "Fixer"]);

    const byRepo = resolveTaskBranches({ repos: [app], agent: { name: "Fixer", repos: [{ url: APP }] }, saved });
    assert.equal(byRepo.repos[0].branch, "develop");
    assert.equal(byRepo.git.targetBranch, "develop");
    assert.deepEqual([byRepo.repos[0].branchSource, byRepo.gitSource], ["repository", "repository"]);
    assert.deepEqual([byRepo.repos[0].branchAgent, byRepo.repos[0].targetBranchAgent], [null, null]);

    const system = resolveTaskBranches({ repos: [web], agent, saved });
    assert.equal(system.repos[0].branch, null);
    assert.deepEqual(system.git, { pushToMain: false, createPR: false, targetBranch: null });
    assert.deepEqual([system.repos[0].branchSource, system.gitSource], ["system", "system"]);
  });

  it("resolves base branch and destination separately", () => {
    const baseOnly: AgentBranches = { name: "Fixer", repos: [{ url: APP, baseBranch: "agent" }] };
    const r = resolveTaskBranches({ repos: [app], agent: baseOnly, saved });
    assert.equal(r.repos[0].branch, "agent");
    assert.equal(r.git.targetBranch, "develop");
    assert.equal(r.gitSource, "repository");
    // An explicit false is the task's choice of "new branch".
    assert.equal(resolveTaskBranches({ repos: [app], agent, saved, choice: { pushToMain: false } }).git.targetBranch, null);
  });

  it("with several repositories, the agent's destination beats another repository's saved default", () => {
    const listed: AgentBranches = { name: "Fixer", repos: [{ url: APP }, { url: WEB, baseBranch: "agent", afterCompletion: "target", targetBranch: "agent" }] };
    const r = resolveTaskBranches({ repos: [app, web], agent: listed, saved });
    assert.equal(r.git.targetBranch, "agent");
    assert.deepEqual(r.repos.map((x) => x.branch), ["develop", "agent"]);
    // Only the repository whose setting names the target must already have it.
    assert.deepEqual(r.repos.map((x) => x.targetBranchAgent), [null, "Fixer"]);
  });
});

describe("settings", () => {
  it("rejects names git wouldn't accept", () => {
    for (const ok of ["main", "obistack-agent", "feature/x_1", "release-1.2"]) assert.equal(branchNameError(ok), null, ok);
    for (const bad of ["", "a b", "-x", "a..b", "/a", "a/", "a//b", "a.lock", "x/.hidden", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "@", "HEAD", "a@{1}", "a.", "x".repeat(201)]) {
      assert.ok(branchNameError(bad), JSON.stringify(bad));
    }
  });

  it("omitted fields keep their value and null clears them", () => {
    const stored = { baseBranch: "agent", afterCompletion: "target", targetBranch: "agent" } as const;
    const merge = (entry: Record<string, unknown>) => {
      const r = mergeBranchSettings(stored, entry, "app");
      assert.ok(r.ok, JSON.stringify(r));
      return r.value;
    };
    assert.deepEqual(merge({}), stored);
    assert.deepEqual(merge({ baseBranch: null }), { afterCompletion: "target", targetBranch: "agent" });
    assert.deepEqual(merge({ afterCompletion: null }), { baseBranch: "agent" });
    assert.deepEqual(merge({ afterCompletion: "pr" }), { baseBranch: "agent", afterCompletion: "pr" });
    assert.deepEqual(merge({ targetBranch: "other" }), { ...stored, targetBranch: "other" });
  });

  it("needs a target branch for mode target, and only then", () => {
    const error = (stored: object, entry: Record<string, unknown>) => {
      const r = mergeBranchSettings(stored, entry, "app");
      return r.ok ? null : r.message;
    };
    assert.match(error({}, { afterCompletion: "target" })!, /Repository 'app': 'targetBranch' is required when afterCompletion is 'target'/);
    assert.match(error({ afterCompletion: "target", targetBranch: "x" }, { targetBranch: null })!, /is required/);
    assert.match(error({}, { afterCompletion: "pr", targetBranch: "x" })!, /only applies when/);
    assert.match(error({}, { afterCompletion: "merge" })!, /must be one of branch, target, main, pr/);
    assert.match(error({}, { baseBranch: "a b" })!, /'a b' isn't a valid branch name for 'baseBranch'/);
    assert.match(error({}, { baseBranch: 5 })!, /must be a branch name, or null/);
    assert.deepEqual(mergeBranchSettings({}, { targetBranch: "x" }, "app"), { ok: true, value: { afterCompletion: "target", targetBranch: "x" } });
  });

  it("ignores broken stored settings and describes good ones", () => {
    assert.deepEqual(storedBranchSettings({ baseBranch: "a b", afterCompletion: "target" }), {});
    assert.equal(describeBranchSettings({}), null);
    assert.equal(describeBranchSettings({ baseBranch: "a", afterCompletion: "target", targetBranch: "b" }), "starts from a, finished work is pushed to b");
  });
});

describe("agent markers", () => {
  const stored = { alias: "app", url: APP, branch: "agent", branchAgent: "Fixer", targetBranchAgent: "Fixer" };

  it("name the branches that must exist", () => {
    assert.deepEqual(requiredBranches(stored, "agent").map((r) => r.setting), ["base branch", "target branch"]);
    assert.deepEqual(requiredBranches(stored, null).map((r) => r.setting), ["base branch"], "a read-only run pushes nothing");
    assert.deepEqual(requiredBranches({ branch: "develop" }, "develop"), []);
    assert.match(missingBranchMessage("app", requiredBranches(stored, null)[0]), /Branch 'agent' doesn't exist on the remote of app.*base branch.*agent "Fixer"/);
  });

  it("follow copies of a task and go when the user picks another branch", () => {
    assert.deepEqual(copyTaskRepo(stored), stored);
    assert.equal(copyTaskRepo(stored, { target: false }).targetBranchAgent, null);
    const [same] = keepBranchAgents([{ url: APP_SSH, branch: "agent" }], [stored], true);
    assert.deepEqual([same.branchAgent, same.targetBranchAgent], ["Fixer", "Fixer"]);
    const [changed] = keepBranchAgents([{ url: APP, branch: "develop" }], [stored], false);
    assert.deepEqual([changed.branchAgent, changed.targetBranchAgent], [null, null]);
  });
});

describe("preview", () => {
  const preview = (repos: { url: string; alias: string }[], a: AgentBranches | null, pushes = true) =>
    branchPreview(resolveTaskBranches({ repos, agent: a, saved }), { defaultBranch: "main", pushes });

  it("says where the task starts, where it goes and which setting decided", () => {
    const p = preview([app], agent);
    assert.deepEqual(p.repos[0], { url: APP, alias: "app", baseBranch: "agent", baseBranchSource: "agent", startsFrom: "agent" });
    assert.deepEqual(p.destination, { afterCompletion: "target", targetBranch: "agent", label: "Push to agent", source: "agent" });
    assert.deepEqual(branchPreviewText(p), {
      startsFrom: [{ repo: null, text: "agent", source: "agent setting" }],
      destination: { repo: null, text: "Push to agent", source: "agent setting" },
    });
  });

  it("shows the branch a run really works on when it differs from the base branch", () => {
    const p = preview([app], { name: "Fixer", repos: [{ url: APP, baseBranch: "agent" }] });
    assert.deepEqual([p.repos[0].baseBranch, p.repos[0].startsFrom], ["agent", "develop"]);
    assert.equal(branchPreviewText(p).startsFrom[0].source, "repository default");
  });

  it("names the default branch, several repositories, and a task that only reports", () => {
    const main = preview([web], { name: "Fixer", repos: [{ url: WEB, afterCompletion: "main" }] });
    assert.deepEqual(main.destination, { afterCompletion: "main", targetBranch: "main", label: "Push to main", source: "agent" });
    const both = branchPreviewText(preview([app, web], null, false));
    assert.deepEqual(both.startsFrom.map((l) => `${l.repo}:${l.text}`), ["app:develop", "web:main"]);
    assert.match(both.destination.text, /Nothing is pushed/);
  });
});

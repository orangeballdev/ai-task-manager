// An agent's own branches, end to end against a throwaway database: storing the settings over MCP
// (create, update, list, get), every way an agent gets a task, the planning run, what an approval
// shows, the protected branch gate, a missing branch, and unchanged behaviour without settings.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import type { CycleDeps } from "../agents-store";

const tmp = createTempDatabase("ctm-agent-branches-");
process.env.WORKSPACES_PATH = path.join(tmp.dir, "workspaces");

let store: typeof import("../agents-store");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const APP = "https://github.com/acme/app.git";
const WEB = "https://github.com/acme/web.git";
const OWN = { baseBranch: "app-agent", afterCompletion: "target", targetBranch: "app-agent" };
const SAVED = [
  { url: APP, alias: "app", defaultBranch: "develop", defaultGitMode: "target", defaultTargetBranch: "develop" },
  { url: WEB, alias: "web" },
];

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: "write", ctx },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text: string = result.content?.[0]?.text ?? result.message ?? "";
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError) || "code" in result, data: data as any, text };
}

async function newAgent(repos: unknown = [{ url: APP, ...OWN }], extra: Record<string, unknown> = {}) {
  const r = await store.createAgent({ name: "Fixer", goal: "Fix bugs", repos, ...extra });
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

async function storedRepos(id: string) {
  return JSON.parse((await prisma.agent.findUnique({ where: { id } })).repos);
}

const taskBy = (where: Record<string, unknown>) => prisma.task.findFirst({ where, include: { repos: true } });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function branchesOf(task: any) {
  const [r] = task.repos;
  return { base: r.branch, target: task.targetBranch, pushToMain: task.pushToMain, createPR: task.createPR, agents: [r.branchAgent, r.targetBranchAgent] };
}
const AGENTS_OWN = { base: "app-agent", target: "app-agent", pushToMain: false, createPR: false, agents: ["Fixer", "Fixer"] };
const REPO_DEFAULT = { base: "develop", target: "develop", pushToMain: false, createPR: false, agents: [null, null] };

/** One whole cycle: triage says there's work, the planning run writes `actions`. Returns the planning task. */
async function runCycle(agentId: string, actions: object) {
  const deps: CycleDeps = {
    triage: async () => ({ text: JSON.stringify({ work: true, reason: "x", repos: ["app"] }), model: "m", inputTokens: 1, outputTokens: 1, cost: 0 }),
    readActions: () => JSON.stringify(actions),
  };
  await store.wakeAgent(agentId);
  await store.runAgentCycleTick(new Date(), deps);
  const cycle = await prisma.agentCycle.findFirst({ where: { agentId, status: "planning" } });
  const planning = await taskBy({ id: cycle.taskId });
  await prisma.task.update({ where: { id: planning.id }, data: { status: "completed" } });
  await store.runAgentCycleTick(new Date(), deps);
  return planning;
}

before(async () => {
  store = await import("../agents-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  for (const m of ["approvalRequest", "approvalRule", "agentCycle", "taskProposal", "taskLog", "taskRepo", "task", "agent", "setting"]) await prisma[m].deleteMany({});
  await prisma.setting.create({ data: { key: "saved_repo_presets", value: JSON.stringify(SAVED) } });
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("settings over MCP", () => {
  it("create_agent takes them beside names and URLs; get_agent and list_agents return them", async () => {
    const made = await call("create_agent", { name: "Fixer", goal: "Fix", repos: [{ url: "app", ...OWN }, "web"] });
    assert.equal(made.isError, false, made.text);
    const id = (made.data.agent ?? made.data).id;
    const expected = [{ url: APP, alias: "app", ...OWN }, { url: WEB, alias: "web" }];
    const got = await call("get_agent", { id });
    assert.deepEqual((got.data.agent ?? got.data).repos, expected);
    const list = await call("list_agents", {});
    assert.deepEqual(list.data.agents[0].repos, expected);
  });

  it("update_agent keeps the settings of repositories that stay, and null clears one", async () => {
    const a = await newAgent();
    // The same repository in its three other forms, next to a new one.
    for (const repos of [["app", "web"], ["git@github.com:acme/app.git"], [{ url: APP, alias: "backend" }]]) {
      const r = await call("update_agent", { id: a.id, repos });
      assert.equal(r.isError, false, r.text);
      const { baseBranch, afterCompletion, targetBranch } = (await storedRepos(a.id))[0];
      assert.deepEqual({ baseBranch, afterCompletion, targetBranch }, OWN);
    }
    await call("update_agent", { id: a.id, name: "Fixer 2" });
    assert.equal((await storedRepos(a.id))[0].baseBranch, "app-agent");
    await call("update_agent", { id: a.id, repos: [{ url: APP, baseBranch: null }] });
    assert.deepEqual((await storedRepos(a.id))[0], { url: APP, alias: "app", afterCompletion: "target", targetBranch: "app-agent" });
    await call("update_agent", { id: a.id, repos: [{ url: APP, afterCompletion: null }] });
    assert.deepEqual((await storedRepos(a.id))[0], { url: APP, alias: "app" });
  });

  it("refuses bad settings with a clear message and stores nothing", async () => {
    for (const [settings, message] of [
      [{ afterCompletion: "target" }, /'targetBranch' is required/],
      [{ baseBranch: "no spaces" }, /isn't a valid branch name/],
      [{ afterCompletion: "merge" }, /afterCompletion/],
    ] as const) {
      const r = await call("create_agent", { name: "X", goal: "Y", repos: [{ url: APP, ...settings }] });
      assert.equal(r.isError, true);
      assert.match(r.text, message);
    }
    assert.equal(await prisma.agent.count(), 0);
  });

  it("an agent's run can't change its own settings, or give any agent settings", async () => {
    const a = await newAgent();
    const other = await newAgent(undefined, { name: "Other" });
    const run = await prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId: a.id } });
    const ctx = { callerTaskId: run.id };
    for (const [tool, args] of [
      ["update_agent", { id: a.id, repos: [{ url: APP, targetBranch: "develop" }] }],
      ["update_agent", { id: other.id, repos: [{ url: APP, targetBranch: "develop" }] }],
      ["update_agent", { id: other.id, repos: [{ url: APP, afterCompletion: null }] }],
      ["create_agent", { name: "Clone", goal: "x", repos: [{ url: APP, targetBranch: "develop" }] }],
    ] as const) {
      const r = await call(tool, args, ctx);
      assert.equal(r.isError, true, `${tool} must be refused`);
      assert.match(r.text, /refused/);
    }
    assert.equal((await storedRepos(a.id))[0].targetBranch, "app-agent");
    assert.equal((await storedRepos(other.id))[0].targetBranch, "app-agent");
    assert.equal(await prisma.agent.count(), 2);
  });
});

describe("every way an agent gets a task", () => {
  const PLAN = { tasks: [{ title: "Planned", description: "Do it", repos: ["app"] }], proposals: [{ title: "Idea", description: "Do more", rationale: "Because", repo: "app" }] };

  /** Creates a task on each path and returns its branches by path. */
  async function allPaths(repos: unknown) {
    const a = await newAgent(repos);
    const out: Record<string, unknown> = {};
    const planning = await runCycle(a.id, PLAN);
    out.planning = planning.repos[0].branch;
    out.cycle = branchesOf(await taskBy({ title: "Planned" }));

    const { acceptProposal } = await import("../task-suggestions-store");
    const idea = await prisma.taskProposal.findFirst({ where: { title: "Idea" } });
    assert.ok((await acceptProposal(idea.id, {})).ok);
    out.proposal = branchesOf(await taskBy({ title: "Idea" }));

    await prisma.agent.update({ where: { id: a.id }, data: { requireTaskApproval: true } });
    await runCycle(a.id, { tasks: [{ title: "Needs approval", description: "Do it", repos: ["app"] }] });
    const planned = await prisma.taskProposal.findFirst({ where: { title: "Needs approval" } });
    assert.ok((await acceptProposal(planned.id, {})).ok);
    out.planned = branchesOf(await taskBy({ title: "Needs approval" }));

    const given = await call("give_agent_task", { id: a.id, description: "One-off", title: "Given", repos: ["app"] });
    assert.equal(given.isError, false, given.text);
    out.given = branchesOf(await taskBy({ title: "Given" }));

    const made = await call("create_task", { description: "x", title: "Made", repos: [APP], agentId: a.id });
    assert.equal(made.isError, false, made.text);
    out.create = branchesOf(await taskBy({ title: "Made" }));

    const { prepareToolCall } = await import("../assistant-tools");
    const chat = await prepareToolCall("create_tasks", { tasks: [{ description: "x", title: "Chat", repos: [APP], agentId: a.id }] }, { userId: null } as never);
    assert.equal(chat.kind === "result" && !chat.isError, true, JSON.stringify(chat));
    out.chat = branchesOf(await taskBy({ title: "Chat" }));
    return out;
  }

  it("uses the agent's branches", async () => {
    assert.deepEqual(await allPaths([{ url: APP, ...OWN }]), {
      planning: "app-agent", cycle: AGENTS_OWN, proposal: AGENTS_OWN, planned: AGENTS_OWN, given: AGENTS_OWN, create: AGENTS_OWN, chat: AGENTS_OWN,
    });
  });

  for (const [name, repos] of [["an agent without settings", [APP]], ["an agent that picks its repositories itself", []]] as const) {
    it(`${name} uses the repository's defaults, as before`, async () => {
      assert.deepEqual(await allPaths(repos), {
        planning: "develop", cycle: REPO_DEFAULT, proposal: REPO_DEFAULT, planned: REPO_DEFAULT, given: REPO_DEFAULT, create: REPO_DEFAULT, chat: REPO_DEFAULT,
      });
    });
  }

  it("a value set on the task wins, and the user's own tasks don't get the agent's", async () => {
    const a = await newAgent();
    await call("create_task", { description: "x", title: "PR", repos: [{ url: APP, branch: "hotfix" }], afterCompletion: "pr", agentId: a.id });
    assert.deepEqual(branchesOf(await taskBy({ title: "PR" })), { base: "hotfix", target: null, pushToMain: false, createPR: true, agents: [null, null] });
    await call("create_task", { description: "x", title: "Mine", repos: [APP] });
    assert.deepEqual(branchesOf(await taskBy({ title: "Mine" })), REPO_DEFAULT);
  });

  it("existing tasks keep the branches they were created with", async () => {
    const a = await newAgent();
    await call("create_task", { description: "x", title: "Old", repos: [APP], agentId: a.id });
    await call("update_agent", { id: a.id, repos: [{ url: APP, baseBranch: "next", targetBranch: "next" }] });
    assert.deepEqual(branchesOf(await taskBy({ title: "Old" })), AGENTS_OWN);
    await call("create_task", { description: "x", title: "New", repos: [APP], agentId: a.id });
    assert.equal((await taskBy({ title: "New" })).targetBranch, "next");
  });
});

describe("approvals", () => {
  it("a waiting task shows its resolved branches over MCP and on the agent's Approvals tab", async () => {
    const a = await newAgent(undefined, { requireTaskApproval: true });
    await runCycle(a.id, { tasks: [{ title: "Planned", description: "Do it" }] });
    const branches = {
      repos: [{ url: APP, alias: "app", baseBranch: "app-agent", baseBranchSource: "agent", startsFrom: "app-agent" }],
      destination: { afterCompletion: "target", targetBranch: "app-agent", label: "Push to app-agent", source: "agent" },
    };
    const list = await call("list_task_proposals", {});
    assert.deepEqual(list.data.proposals[0].branches, branches);
    const { listAgentApprovals } = await import("../inbox-store");
    const [item] = await listAgentApprovals(a.id);
    assert.deepEqual(item.branches, branches);

    // Changed before it's approved: shown and used as they are now.
    await call("update_agent", { id: a.id, repos: [{ url: APP, afterCompletion: "pr" }] });
    assert.equal((await listAgentApprovals(a.id))[0].branches?.destination?.label, "New branch and a pull request");
  });

  it("the protected branch rule checks the branch the agent's settings lead to", async () => {
    const { pushApprovalGate } = await import("../approval-gates-runtime");
    const { createApprovalRule } = await import("../approval-rules-store");
    const rule = await createApprovalRule({ scope: "global", action: "push_protected_branch", effect: "require", config: { branches: ["app-agent"] } } as never);
    assert.ok(rule.ok, JSON.stringify(rule));
    const a = await newAgent();
    await call("create_task", { description: "x", title: "Agent's", repos: [APP], agentId: a.id });
    await call("create_task", { description: "x", title: "Mine", repos: [APP] });
    const gate = async (title: string) => {
      const task = await taskBy({ title });
      await prisma.task.update({ where: { id: task.id }, data: { status: "running" } });
      return pushApprovalGate(prisma, task, { branch: task.targetBranch, details: "", log: async () => {} });
    };
    assert.equal(await gate("Agent's"), "parked");
    assert.equal(await gate("Mine"), "allowed", "develop isn't protected");
    const [request] = await prisma.approvalRequest.findMany({});
    assert.match(request.title, /to app-agent/);
  });
});

describe("a branch that isn't on the remote", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

  function remote(): string {
    const work = fs.mkdtempSync(path.join(tmp.dir, "work-"));
    const bare = `${work}.git`;
    git(work, "init", "-b", "main");
    fs.writeFileSync(path.join(work, "a.txt"), "a");
    git(work, "add", ".");
    git(work, "commit", "-m", "first");
    git(work, "branch", "team/app-agent");
    git(tmp.dir, "clone", "--bare", work, bare);
    return bare;
  }

  it("is found before the clone, told apart from similar names and an unreachable remote", async () => {
    const { remoteUrlHasBranch } = await import("../git");
    const url = remote();
    assert.equal(await remoteUrlHasBranch(url, "t1", "main"), true);
    assert.equal(await remoteUrlHasBranch(url, "t1", "app-agent"), false);
    assert.equal(await remoteUrlHasBranch(path.join(tmp.dir, "nowhere.git"), "t1", "main"), null);
  });

  it("is never replaced by another branch when it was set on the agent", async () => {
    const { cloneRepo } = await import("../git");
    const url = remote();
    await assert.rejects(cloneRepo(url, "strict", "app", "app-agent", undefined, ["app-agent"]));
    await assert.rejects(cloneRepo(url, "strict-fallback", "app", "claude/x", "app-agent", ["app-agent"]));
    // Any other branch keeps today's behaviour: created from the default branch.
    const loose = await cloneRepo(url, "loose", "app", "app-agent");
    assert.equal((await loose.branch()).current, "app-agent");
  });
});

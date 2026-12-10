// MCP create_task inherits the saved repository defaults (src/lib/repo-task-defaults.ts)
// for every argument it leaves out, through the real JSON-RPC dispatcher and a
// throwaway database — and an explicit argument always wins.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-mcp-create-defaults-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let config: McpServerConfig<any>;
let nextId = 1;
let teamId = "";

const REPO = "git@github.com:acme/app.git";
const REPO_HTTPS = "https://github.com/acme/app"; // same repo, other URL form
const PLAIN_REPO = "https://github.com/acme/no-defaults.git";

async function createTask(args: Record<string, unknown>) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "create_task", arguments: args } },
    config,
    { access: "write", ctx: { tokenId: "t", tokenName: "test", origin: "https://tasks.example.com" } },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text = String(result.content?.[0]?.text ?? "");
  if (result.isError || "code" in result) throw new Error(`create_task failed: ${text || JSON.stringify(result)}`);
  const data = result.structuredContent ?? JSON.parse(text);
  return prisma.task.findUnique({ where: { id: data.task.id }, include: { repos: true } });
}

before(async () => {
  const { MCP_TOOLS, MCP_PROMPTS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS, prompts: MCP_PROMPTS, instructions: "test" };
  prisma = (await import("../db")).prisma;
  const team = await prisma.team.create({ data: { name: "Planner → Coder" } });
  teamId = team.id;
  await prisma.setting.create({
    data: {
      key: "saved_repo_presets",
      value: JSON.stringify([
        {
          url: REPO,
          alias: "app",
          defaultPriority: "low",
          defaultGitMode: "target",
          defaultTargetBranch: "develop",
          defaultBranch: "develop",
          defaultEffort: "high",
          defaultModel: "claude-opus-5-5",
          defaultLabels: ["mcp", "backend"],
          defaultContext: "Run npm test before committing.",
          defaultTokenBudget: 50000,
          defaultCostBudget: 2.5,
          defaultCreateValidationTask: true,
          defaultAllowSubtasks: true,
          defaultTeamId: team.id,
        },
      ]),
    },
  });
});

after(async () => {
  await prisma?.$disconnect();
  tmp.cleanup();
});

describe("MCP create_task — saved repository defaults", () => {
  it("fills every omitted argument from the repo's defaults", async () => {
    const task = await createTask({ description: "Fix the login bug", repos: [REPO] });
    assert.equal(task.priority, "low");
    assert.equal(task.pushToMain, false);
    assert.equal(task.createPR, false);
    assert.equal(task.targetBranch, "develop");
    assert.equal(task.repos[0].branch, "develop");
    assert.equal(task.effort, "high");
    assert.equal(task.model, "claude-opus-5-5");
    assert.deepEqual(JSON.parse(task.labels), ["mcp", "backend"]);
    assert.equal(task.tokenBudget, 50000);
    assert.equal(task.costBudget, 2.5);
    assert.equal(task.createValidationTask, true);
    assert.equal(task.allowSubtasks, true);
    assert.equal(task.teamId, teamId);
    // The default context isn't copied onto the task: the prompt builder injects it at
    // run time for every task on the repo, whatever path created it.
    assert.equal(task.context, null);
    const { getRepoDefaultContext } = await import("../repos");
    assert.equal(await getRepoDefaultContext(task.repos[0].url), "Run npm test before committing.");
  });

  it("matches the saved repo whatever URL form the caller used", async () => {
    const task = await createTask({ description: "Same repo over HTTPS", repos: [{ url: REPO_HTTPS }] });
    assert.equal(task.priority, "low");
    assert.equal(task.targetBranch, "develop");
  });

  it("reports the resolved after-completion mode back to the caller", async () => {
    const res = await handleMcpMessage(
      { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "create_task", arguments: { description: "x", repos: [REPO] } } },
      config,
      { access: "write", ctx: { tokenId: "t", tokenName: "test", origin: "https://tasks.example.com" } },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = (res as any).result;
    const data = result.structuredContent ?? JSON.parse(result.content[0].text);
    assert.equal(data.task.afterCompletion, "target");
    assert.equal(data.task.targetBranch, "develop");
    assert.equal(data.task.priority, "low");
  });

  it("lets explicit arguments win over the defaults", async () => {
    const task = await createTask({
      description: "Override everything",
      repos: [{ url: REPO, branch: "main" }],
      priority: "urgent",
      afterCompletion: "pr",
      effort: "low",
      model: "claude-sonnet-5",
      labels: ["hotfix"],
      tokenBudget: 1000,
      costBudget: 0.5,
      createValidationTask: false,
      allowSubtasks: false,
      teamId: "",
    });
    assert.equal(task.priority, "urgent");
    assert.equal(task.createPR, true);
    assert.equal(task.targetBranch, null);
    assert.equal(task.repos[0].branch, "main");
    assert.equal(task.effort, "low");
    assert.equal(task.model, "claude-sonnet-5");
    assert.deepEqual(JSON.parse(task.labels), ["hotfix"]);
    assert.equal(task.tokenBudget, 1000);
    assert.equal(task.costBudget, 0.5);
    assert.equal(task.createValidationTask, false);
    assert.equal(task.allowSubtasks, false);
    assert.equal(task.teamId, null);
  });

  it("treats a targetBranch on its own as afterCompletion 'target'", async () => {
    const task = await createTask({ description: "Push to staging", repos: [REPO], targetBranch: "staging" });
    assert.equal(task.targetBranch, "staging");
    assert.equal(task.createPR, false);
    assert.equal(task.pushToMain, false);
  });

  it("applies the defaults to a recurring template created through MCP", async () => {
    const task = await createTask({ description: "Nightly deps bump", repos: [REPO], cronExpression: "0 3 * * *" });
    assert.equal(task.isRecurringTemplate, true);
    assert.equal(task.priority, "low");
    assert.equal(task.targetBranch, "develop");
    assert.equal(task.teamId, teamId);
  });

  it("falls back to the global defaults for a repo with none saved", async () => {
    const task = await createTask({ description: "Plain repo", repos: [PLAIN_REPO] });
    assert.equal(task.priority, "normal");
    assert.equal(task.pushToMain, false);
    assert.equal(task.createPR, false);
    assert.equal(task.targetBranch, null);
    assert.equal(task.repos[0].branch, null);
    assert.equal(task.effort, null);
    assert.equal(task.model, null);
    assert.equal(task.labels, null);
    assert.equal(task.tokenBudget, null);
    assert.equal(task.costBudget, null);
    assert.equal(task.createValidationTask, false);
    assert.equal(task.allowSubtasks, false);
    assert.equal(task.teamId, null);
  });
});

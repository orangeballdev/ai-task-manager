// The platform assistant's loop (src/lib/assistant-runtime.ts) against a throwaway database
// and a scripted model: the tool list (the MCP server's), tool execution, the "on all my
// repositories" fan-out behind a confirmation, repository settings and deletes behind a
// confirmation, approve/reject, validation passing through the real services, ownership,
// and clearing a conversation (stale turns and confirmations can't write to or act on it).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import type Anthropic from "@anthropic-ai/sdk";
import { createTempDatabase } from "./helpers/temp-db";
import type { AssistantEvent, AssistantModel } from "../assistant-runtime";

const tmp = createTempDatabase("ctm-assistant-");
// The Files tools read these folders: keep them inside the throwaway dir.
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let runtime: typeof import("../assistant-runtime");
let store: typeof import("../assistant-store");
/* eslint-enable @typescript-eslint/no-explicit-any */
let userId = "";

const REPOS = [
  { url: "git@github.com:acme/api.git", alias: "api" },
  { url: "https://github.com/acme/web.git", alias: "web" },
  { url: "https://github.com/acme/infra.git", alias: "infra" },
];

type Step = Anthropic.ContentBlock[] | ((messages: Anthropic.MessageParam[]) => Anthropic.ContentBlock[]);

/** A model that replies with the scripted steps in order, recording every request. */
function scriptedModel(steps: Step[]): AssistantModel & { requests: Anthropic.MessageParam[][]; tools: string[] } {
  const queue = [...steps];
  const requests: Anthropic.MessageParam[][] = [];
  const tools: string[] = [];
  return {
    model: "claude-opus-5-5",
    requests,
    tools,
    async respond(params, onText) {
      requests.push(structuredClone(params.messages));
      if (!tools.length) tools.push(...params.tools.map((t) => t.name));
      const step = queue.shift();
      if (!step) throw new Error("scripted model ran out of replies");
      const content = typeof step === "function" ? step(params.messages) : step;
      for (const b of content) if (b.type === "text") onText(b.text);
      return {
        id: `msg_${requests.length}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content,
        stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      } as unknown as Anthropic.Message;
    },
  };
}

const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.ContentBlock;
const thinking = () => ({ type: "thinking", thinking: "", signature: "sig-abc" }) as Anthropic.ContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Anthropic.ContentBlock;

function lastToolResult(messages: Anthropic.MessageParam[]): { content: string; is_error?: boolean } {
  const last = messages[messages.length - 1];
  const blocks = Array.isArray(last.content) ? last.content : [];
  const r = blocks.filter((b) => b.type === "tool_result").pop() as Anthropic.ToolResultBlockParam;
  return { content: String(r.content), is_error: r.is_error };
}

const ctx = () => ({ userId, origin: "https://tasks.example.com", enabledPlugins: { coding: true, general: true, design: true, video: false } });

async function newConversation() {
  return store.createConversation(userId);
}

async function fresh(id: string) {
  return prisma.assistantConversation.findUnique({ where: { id } });
}

before(async () => {
  prisma = (await import("../db")).prisma;
  runtime = await import("../assistant-runtime");
  store = await import("../assistant-store");
  const user = await prisma.user.create({ data: { email: "owner@example.com" } });
  userId = user.id;
  await prisma.setting.create({ data: { key: "saved_repo_presets", value: JSON.stringify(REPOS) } });
});

beforeEach(async () => {
  await prisma.task.deleteMany({});
});

after(async () => {
  await prisma.$disconnect();
  tmp.cleanup();
});

describe("platform assistant", () => {
  it("offers the MCP server's tools (all but create_task, which create_tasks wraps, and send_chat_message) plus create_tasks", async () => {
    const { MCP_TOOLS } = await import("../mcp/tools");
    const model = scriptedModel([[text("Hi!")]]);
    await runtime.runAssistantTurn({ conversation: await newConversation(), text: "hello", model, ctx: ctx(), emit: () => {} });
    const expected = MCP_TOOLS.map((t) => t.name).filter((n) => n !== "create_task" && n !== "send_chat_message");
    assert.deepEqual(model.tools, [...expected, "create_tasks"]);
    // Every tool the old hand-written list or its descriptions pointed at is callable now.
    for (const name of [
      "list_files", "search_files", "get_task_logs", "send_task_message", "review_task", "update_repository",
      "get_team", "list_storage_connections", "create_upload", "list_task_files", "read_task_file", "get_download_url",
    ]) {
      assert.ok(model.tools.includes(name), name);
    }
    assert.ok(!model.tools.includes("create_task"));
  });

  it("runs the Files tools straight away", async () => {
    const model = scriptedModel([
      [toolUse("tu1", "list_files", {})],
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, undefined, r.content);
        return [toolUse("tu2", "search_files", { query: "report" })];
      },
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, undefined, r.content);
        return [text("Nothing called report yet.")];
      },
    ]);
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({ conversation: await newConversation(), text: "find my report", model, ctx: ctx(), emit: (e) => events.push(e) });
    assert.equal(events.filter((e) => e.type === "confirmation_required").length, 0);
    assert.equal(events.filter((e) => e.type === "tool_result").length, 2);
  });

  it("changes a saved repository's defaults only after the user approves", async () => {
    const LOGS = "git@github.com:acme/logs-saas.git";
    await prisma.setting.update({ where: { key: "saved_repo_presets" }, data: { value: JSON.stringify([...REPOS, { url: LOGS, alias: "logs-saas" }]) } });
    const { listRepositories } = await import("../repo-service");
    const logsRepo = async () => (await listRepositories()).find((r) => r.alias === "logs-saas")!;
    try {
      const conv = await newConversation();
      const model = scriptedModel([
        [toolUse("tu1", "update_repository", { url: LOGS, defaultGitMode: "target", defaultTargetBranch: "develop" })],
        (messages) => {
          assert.match(lastToolResult(messages).content, /awaiting_confirmation/);
          return [text("Approve to switch logs-saas to push to develop.")];
        },
      ]);
      const events: AssistantEvent[] = [];
      await runtime.runAssistantTurn({
        conversation: conv,
        text: "set logs-saas to push to target branch develop after completion",
        model,
        ctx: ctx(),
        emit: (e) => events.push(e),
      });
      const confirm = events.find((e) => e.type === "confirmation_required");
      assert.ok(confirm && confirm.type === "confirmation_required");
      assert.equal(confirm.action.toolName, "update_repository");
      assert.equal(confirm.action.summary?.title, "Change saved repository settings: logs-saas");
      assert.ok(confirm.action.summary?.lines.includes("defaultTargetBranch → develop"));
      // Nothing changed yet.
      assert.notEqual((await logsRepo()).defaultGitMode, "target");

      await runtime.decideAssistantAction({ conversation: await fresh(conv.id), actionId: confirm.action.id, decision: "approve", model: null, ctx: ctx(), emit: () => {} });
      const updated = await logsRepo();
      assert.equal(updated.defaultGitMode, "target");
      assert.equal(updated.defaultTargetBranch, "develop");
      assert.equal((await prisma.assistantAction.findUnique({ where: { id: confirm.action.id } })).status, "executed");
    } finally {
      await prisma.setting.update({ where: { key: "saved_repo_presets" }, data: { value: JSON.stringify(REPOS) } });
    }
  });

  it("changes an AI provider's default model only after the user approves", async () => {
    const p = await prisma.aIProvider.create({ data: { name: "Chat test sub", type: "cli", model: "claude-opus-5-5" } });
    try {
      const conv = await newConversation();
      const model = scriptedModel([
        [toolUse("tu1", "update_provider", { id: p.id, defaultModel: "claude-opus-5-6" })],
        (messages) => {
          assert.match(lastToolResult(messages).content, /awaiting_confirmation/);
          return [text("Approve to switch it to Opus 5.6.")];
        },
      ]);
      const events: AssistantEvent[] = [];
      await runtime.runAssistantTurn({ conversation: conv, text: "use opus 5.6 on my sub", model, ctx: ctx(), emit: (e) => events.push(e) });
      const confirm = events.find((e) => e.type === "confirmation_required");
      assert.ok(confirm && confirm.type === "confirmation_required");
      assert.equal(confirm.action.toolName, "update_provider");
      assert.ok(confirm.action.summary?.lines.includes("defaultModel → claude-opus-5-6"));
      assert.equal((await prisma.aIProvider.findUnique({ where: { id: p.id } })).model, "claude-opus-5-5");

      await runtime.decideAssistantAction({ conversation: await fresh(conv.id), actionId: confirm.action.id, decision: "approve", model: null, ctx: ctx(), emit: () => {} });
      assert.equal((await prisma.aIProvider.findUnique({ where: { id: p.id } })).model, "claude-opus-5-6");
      assert.equal((await prisma.assistantAction.findUnique({ where: { id: confirm.action.id } })).status, "executed");
    } finally {
      await prisma.aIProvider.delete({ where: { id: p.id } });
    }
  });

  it("asks before deleting a task", async () => {
    const task = await prisma.task.create({ data: { title: "Old", description: "d", status: "failed" } });
    const model = scriptedModel([[toolUse("tu1", "delete_task", { id: task.id })], [text("Approve to delete it.")]]);
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({ conversation: await newConversation(), text: "delete it", model, ctx: ctx(), emit: (e) => events.push(e) });
    const confirm = events.find((e) => e.type === "confirmation_required");
    assert.ok(confirm && confirm.type === "confirmation_required");
    assert.equal(confirm.action.summary?.destructive, true);
    assert.ok(await prisma.task.findUnique({ where: { id: task.id } }));
  });

  it("doesn't run create_task directly (create_tasks wraps it)", async () => {
    const model = scriptedModel([
      [toolUse("tu1", "create_task", { description: "x" })],
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, true);
        assert.match(r.content, /Unknown tool/);
        return [text("ok")];
      },
    ]);
    await runtime.runAssistantTurn({ conversation: await newConversation(), text: "make one", model, ctx: ctx(), emit: () => {} });
    assert.equal(await prisma.task.count(), 0);
  });

  it("runs read tools straight away and feeds the result back", async () => {
    await prisma.task.create({ data: { title: "Existing", description: "d", status: "failed" } });
    const model = scriptedModel([
      [toolUse("tu1", "list_tasks", { status: "failed" })],
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, undefined);
        assert.match(r.content, /"title":"Existing"/);
        return [text("One failed task: Existing.")];
      },
    ]);
    const events: AssistantEvent[] = [];
    const conv = await newConversation();
    await runtime.runAssistantTurn({ conversation: conv, text: "what failed?", model, ctx: ctx(), emit: (e) => events.push(e) });
    assert.deepEqual(events.map((e) => e.type), ["tool_call", "tool_result", "text", "done"]);
    const saved = await fresh(conv.id);
    assert.equal(saved.title, "what failed?");
    assert.equal(JSON.parse(saved.messages).length, 4); // user, assistant(tool_use), user(tool_result), assistant
  });

  it("fans 'rename claude.md to agents.md on all my repositories' out to one task per repo after approval", async () => {
    const conv = await newConversation();
    const model = scriptedModel([
      [thinking(), toolUse("tu1", "list_repositories", {})],
      (messages) => {
        const listed = JSON.parse(lastToolResult(messages).content);
        assert.equal(listed.repositories.length, 3);
        return [
          toolUse("tu2", "create_tasks", {
            template: {
              title: "Rename CLAUDE.md to AGENTS.md",
              description: "Rename CLAUDE.md to AGENTS.md in {repo} and update any references to it.",
            },
            repositories: "all",
          }),
        ];
      },
      (messages) => {
        const r = JSON.parse(lastToolResult(messages).content);
        assert.equal(r.status, "awaiting_confirmation");
        assert.equal(r.summary.count, 3);
        return [text("I've prepared 3 tasks — approve them to create.")];
      },
    ]);
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({
      conversation: conv,
      text: "rename claude.md to agents.md on all my repositories",
      model,
      ctx: ctx(),
      emit: (e) => events.push(e),
    });

    const confirm = events.find((e) => e.type === "confirmation_required");
    assert.ok(confirm && confirm.type === "confirmation_required");
    assert.equal(confirm.action.status, "pending");
    assert.equal(confirm.action.summary?.count, 3);
    assert.deepEqual(confirm.action.summary?.lines, [
      "Rename CLAUDE.md to AGENTS.md (api) — api",
      "Rename CLAUDE.md to AGENTS.md (web) — web",
      "Rename CLAUDE.md to AGENTS.md (infra) — infra",
    ]);
    assert.equal(await prisma.task.count(), 0, "nothing is created before the user approves");

    // Thinking blocks are kept in the history, unchanged, for replay.
    const history = JSON.parse((await fresh(conv.id)).messages);
    assert.deepEqual(history[1].content[0], { type: "thinking", thinking: "", signature: "sig-abc" });

    const follow = scriptedModel([
      (messages) => {
        const last = messages[messages.length - 1];
        const note = (last.content as Anthropic.TextBlockParam[])[0].text;
        assert.match(note, /approved action .* It was executed/);
        assert.match(note, /"created":3/);
        return [text("Created 3 tasks in the backlog.")];
      },
    ]);
    const decided: AssistantEvent[] = [];
    await runtime.decideAssistantAction({
      conversation: await fresh(conv.id),
      actionId: confirm.action.id,
      decision: "approve",
      model: follow,
      ctx: ctx(),
      emit: (e) => decided.push(e),
    });
    const result = decided.find((e) => e.type === "action_result");
    assert.ok(result && result.type === "action_result");
    assert.equal(result.action.status, "executed");

    const tasks = await prisma.task.findMany({ include: { repos: true }, orderBy: { position: "asc" } });
    assert.equal(tasks.length, 3);
    assert.deepEqual(tasks.map((t: { repos: { url: string }[] }) => t.repos.map((r) => r.url)), REPOS.map((r) => [r.url]));
    for (const [i, t] of tasks.entries()) {
      assert.equal(t.description, `Rename CLAUDE.md to AGENTS.md in ${REPOS[i].alias} and update any references to it.`);
      assert.equal(t.createdByUserId, userId, "owned by the signed-in user");
      assert.equal(t.isEnabled, false, "created in the backlog, like MCP create_task");
      assert.equal(t.workload, "coding");
    }

    // A second decision on the same action is refused.
    await assert.rejects(
      runtime.decideAssistantAction({ conversation: await fresh(conv.id), actionId: confirm.action.id, decision: "approve", model: null, ctx: ctx(), emit: () => {} }),
      runtime.ActionNotPendingError,
    );
    assert.equal(await prisma.task.count(), 3);
  });

  it("rejecting a pending action changes nothing", async () => {
    const conv = await newConversation();
    const model = scriptedModel([
      [toolUse("tu1", "create_tasks", { template: { description: "Upgrade Node in {repo}" }, repositories: ["api", "web"] })],
      [text("Waiting for your approval.")],
    ]);
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({ conversation: conv, text: "upgrade node in api and web", model, ctx: ctx(), emit: (e) => events.push(e) });
    const confirm = events.find((e) => e.type === "confirmation_required");
    assert.ok(confirm && confirm.type === "confirmation_required");

    await runtime.decideAssistantAction({ conversation: await fresh(conv.id), actionId: confirm.action.id, decision: "reject", model: null, ctx: ctx(), emit: () => {} });
    assert.equal(await prisma.task.count(), 0);
    const action = await prisma.assistantAction.findUnique({ where: { id: confirm.action.id } });
    assert.equal(action.status, "rejected");
    const history = JSON.parse((await fresh(conv.id)).messages);
    assert.match(history[history.length - 1].content.at(-1).text, /rejected action/);
  });

  it("creates a single task immediately, through create_task's validation and repo defaults", async () => {
    const model = scriptedModel([
      [toolUse("tu1", "create_tasks", { template: { title: "Fix login", description: "Fix the login bug", repos: ["https://github.com/acme/web"] } })],
      (messages) => {
        const r = JSON.parse(lastToolResult(messages).content);
        assert.equal(r.created, 1);
        return [text("Created.")];
      },
    ]);
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({ conversation: await newConversation(), text: "fix login in web", model, ctx: ctx(), emit: (e) => events.push(e) });
    assert.equal(events.some((e) => e.type === "confirmation_required"), false);
    const task = await prisma.task.findFirst({ include: { repos: true } });
    assert.equal(task.title, "Fix login");
    assert.equal(task.createdByUserId, userId);
  });

  it("doesn't bypass validation: invalid tasks come back as tool errors and nothing is created", async () => {
    const model = scriptedModel([
      // A coding task needs a repository.
      [toolUse("tu1", "create_tasks", { tasks: [{ description: "Refactor auth" }, { description: "Also this" }] })],
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, true);
        assert.match(r.content, /Nothing was created/);
        return [toolUse("tu2", "create_tasks", { template: { description: "x" }, repositories: ["mobile"] })];
      },
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, true);
        assert.match(r.content, /Unknown repository: mobile/);
        return [toolUse("tu3", "start_task", { id: "does-not-exist" })];
      },
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, true);
        return [text("Sorry, I couldn't do that.")];
      },
    ]);
    await runtime.runAssistantTurn({ conversation: await newConversation(), text: "do stuff", model, ctx: ctx(), emit: () => {} });
    assert.equal(await prisma.task.count(), 0);
    assert.equal(await prisma.assistantAction.count({ where: { status: "pending", toolName: "create_tasks", input: { contains: "Refactor auth" } } }), 0);
  });

  it("asks before cancelling a task, then cancels it on approval", async () => {
    const task = await prisma.task.create({ data: { title: "Running", description: "d", status: "pending" } });
    const conv = await newConversation();
    const model = scriptedModel([[toolUse("tu1", "cancel_task", { id: task.id })], [text("Approve to cancel it.")]]);
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({ conversation: conv, text: "cancel it", model, ctx: ctx(), emit: (e) => events.push(e) });
    const confirm = events.find((e) => e.type === "confirmation_required");
    assert.ok(confirm && confirm.type === "confirmation_required");
    assert.equal(confirm.action.summary?.destructive, true);
    assert.equal((await prisma.task.findUnique({ where: { id: task.id } })).status, "pending");

    await runtime.decideAssistantAction({ conversation: await fresh(conv.id), actionId: confirm.action.id, decision: "approve", model: null, ctx: ctx(), emit: () => {} });
    assert.equal((await prisma.task.findUnique({ where: { id: task.id } })).status, "killed");
  });

  it("keeps conversations private to their owner", async () => {
    const conv = await newConversation();
    assert.ok(await store.findConversation(conv.id, userId));
    assert.equal(await store.findConversation(conv.id, "someone-else"), null);
    assert.equal(await store.findConversation(conv.id, null), null);
    const mine = await store.listConversations(userId);
    assert.ok(mine.some((c: { id: string }) => c.id === conv.id));
    assert.equal((await store.listConversations("someone-else")).length, 0);
  });

  it("refuses a second concurrent turn in the same conversation", async () => {
    const conv = await newConversation();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const slow: AssistantModel = {
      model: "claude-opus-5-5",
      async respond() {
        await gate;
        return { id: "m", type: "message", role: "assistant", model: "x", content: [text("ok")], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
      },
    };
    const first = runtime.runAssistantTurn({ conversation: conv, text: "one", model: slow, ctx: ctx(), emit: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(runtime.runAssistantTurn({ conversation: conv, text: "two", model: slow, ctx: ctx(), emit: () => {} }), runtime.AssistantBusyError);
    release();
    await first;
  });

  it("clearing empties the stored history and actions; a stale turn can't save over it", async () => {
    const conv = await newConversation();
    const model = scriptedModel([
      [toolUse("tu1", "create_tasks", { template: { description: "Upgrade Node in {repo}" }, repositories: ["api", "web"] })],
      [text("Waiting for your approval.")],
    ]);
    await runtime.runAssistantTurn({ conversation: conv, text: "remember MANGO, upgrade node in api and web", model, ctx: ctx(), emit: () => {} });
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: conv.id } }), 1);

    const cleared = await store.clearConversationHistory(conv.id);
    assert.equal(cleared.generation, conv.generation + 1);
    assert.equal(cleared.messages, "[]");
    assert.equal(cleared.title, store.DEFAULT_CONVERSATION_TITLE);
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: conv.id } }), 0);
    assert.equal((await store.conversationDetail(cleared)).messages.length, 0);

    // A save tied to the old generation is refused and changes nothing.
    await assert.rejects(store.saveConversation(conv.id, conv.generation, [{ role: "user", content: "MANGO" }]), store.ConversationClearedError);
    assert.equal((await fresh(conv.id)).messages, "[]");

    // The next turn — even one started from the stale conversation object — doesn't see it.
    const next = scriptedModel([[text("Hi.")]]);
    await runtime.runAssistantTurn({ conversation: await fresh(conv.id), text: "hello", model: next, ctx: ctx(), emit: () => {} });
    assert.equal(next.requests[0].length, 1);
    assert.doesNotMatch(JSON.stringify(next.requests[0]), /MANGO/);
    await assert.rejects(
      runtime.runAssistantTurn({ conversation: conv, text: "stale tab", model: scriptedModel([[text("x")]]), ctx: ctx(), emit: () => {} }),
      store.ConversationClearedError,
    );
    assert.doesNotMatch((await fresh(conv.id)).messages, /MANGO|stale tab/);
  });

  it("a confirmation from before a clear can't be approved or rejected", async () => {
    const conv = await newConversation();
    const events: AssistantEvent[] = [];
    await runtime.runAssistantTurn({
      conversation: conv,
      text: "upgrade node in api and web",
      model: scriptedModel([
        [toolUse("tu1", "create_tasks", { template: { description: "Upgrade Node in {repo}" }, repositories: ["api", "web"] })],
        [text("Waiting for your approval.")],
      ]),
      ctx: ctx(),
      emit: (e) => events.push(e),
    });
    const confirm = events.find((e) => e.type === "confirmation_required");
    assert.ok(confirm && confirm.type === "confirmation_required");
    await store.clearConversationHistory(conv.id);

    for (const decision of ["approve", "reject"] as const) {
      // Both with the conversation as it was (a stale tab) and as it is now.
      for (const c of [conv, await fresh(conv.id)]) {
        await assert.rejects(
          runtime.decideAssistantAction({ conversation: c, actionId: confirm.action.id, decision, model: null, ctx: ctx(), emit: () => {} }),
          runtime.ActionNotPendingError,
        );
      }
    }
    // An action row from the old generation that survived (written while the clear ran) is refused too.
    const now = await fresh(conv.id);
    const stale = await prisma.assistantAction.create({
      data: { conversationId: conv.id, generation: now.generation - 1, toolUseId: "tu_x", toolName: "create_tasks", input: "{}", summary: "{}" },
    });
    assert.equal(await store.claimAction(conv.id, now.generation, stale.id), null);
    assert.equal(await store.claimAction(conv.id, now.generation - 1, stale.id), null, "the old generation no longer matches the conversation's");
    assert.equal(await prisma.task.count(), 0);
    assert.equal((await fresh(conv.id)).messages, "[]");
  });

  it("an action proposed by a turn that started before the clear is discarded", async () => {
    const conv = await newConversation();
    await store.clearConversationHistory(conv.id);
    await assert.rejects(
      store.createAction(conv.id, conv.generation, "tu_late", "create_tasks", {}, { title: "Late", lines: [], destructive: false, count: 1 }),
      store.ConversationClearedError,
    );
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: conv.id } }), 0);
  });

  it("cancelAssistantTurn() stops a reply in flight: no late events, no saved history, no tool calls", async () => {
    const conv = await newConversation();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let called = false;
    let sawAbort = false;
    // Ignores the abort on purpose (like a model that can't be interrupted) and answers late.
    const slow: AssistantModel = {
      model: "claude-opus-5-5",
      async respond(_params, onText, signal) {
        called = true;
        await gate;
        sawAbort = !!signal?.aborted;
        onText("LATE TEXT");
        const content = [text("LATE TEXT"), toolUse("tu_late", "create_tasks", { template: { description: "Late in {repo}" }, repositories: "all" })];
        return { id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
      },
    };
    const events: AssistantEvent[] = [];
    // Settled straight away so its (expected) rejection is never unhandled.
    const turn = runtime.runAssistantTurn({ conversation: conv, text: "slow one", model: slow, ctx: ctx(), emit: (e) => events.push(e) }).then(
      () => null,
      (err: unknown) => err,
    );
    for (let i = 0; i < 100 && !called; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(called && runtime.isAssistantBusy(conv.id));

    const cancelling = runtime.cancelAssistantTurn(conv.id);
    await store.clearConversationHistory(conv.id);
    release();
    await cancelling;
    assert.ok((await turn) instanceof store.ConversationClearedError);

    assert.ok(sawAbort, "the model call was given an aborted signal");
    assert.deepEqual(events, [], "nothing was emitted after the cancel");
    assert.ok(!runtime.isAssistantBusy(conv.id));
    assert.equal((await fresh(conv.id)).messages, "[]");
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: conv.id } }), 0);
    assert.equal(await prisma.task.count(), 0);
    // Nothing to cancel is fine.
    await runtime.cancelAssistantTurn(conv.id);
  });
});

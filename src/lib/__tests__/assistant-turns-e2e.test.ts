// Background chat turns end to end: the real agent loop (src/lib/assistant-runtime.ts) with
// a scripted model, recorded in a throwaway database (src/lib/assistant-turns-store.ts) and
// followed the way the chat page follows it. A turn finishes (and is billed) with no client
// attached; a client opening the conversation mid-turn sees the saved history plus the live
// events after its checkpoint, with nothing missing or doubled; Stop cancels it keeping what
// was written; a turn whose process died reads as interrupted and can be retried; and a turn
// running in another process blocks a second one. The runner itself: assistant-turns.test.ts.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import type Anthropic from "@anthropic-ai/sdk";
import { createTempDatabase } from "./helpers/temp-db";
import type { AssistantModel } from "../assistant-runtime";
import type { TurnStreamItem } from "../assistant-turns";

const tmp = createTempDatabase("ctm-assistant-turns-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let runtime: typeof import("../assistant-runtime");
let store: typeof import("../assistant-store");
let turns: typeof import("../assistant-turns");
let turnStore: typeof import("../assistant-turns-store").prismaTurnStore;
let chat: typeof import("../assistant-chat");
let usage: typeof import("../chat-usage-runtime");
/* eslint-enable @typescript-eslint/no-explicit-any */
let userId = "";

const REPOS = [{ url: "git@github.com:acme/api.git", alias: "api" }];

const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.ContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Anthropic.ContentBlock;
const ctx = () => ({ userId, origin: "https://tasks.example.com", enabledPlugins: { coding: true, general: true, design: false, video: false } });

type Step = { content: Anthropic.ContentBlock[]; wait?: Promise<void> };

/** A model that answers the scripted steps in order (each may wait on a gate first). */
function scriptedModel(steps: Step[]): AssistantModel & { calls: number; requests: Anthropic.MessageParam[][] } {
  const queue = [...steps];
  const model = {
    model: "claude-opus-5-5",
    calls: 0,
    requests: [] as Anthropic.MessageParam[][],
    async respond(params: { messages: Anthropic.MessageParam[] }, onText: (t: string) => void, signal?: AbortSignal) {
      model.calls++;
      model.requests.push(structuredClone(params.messages));
      const step = queue.shift();
      if (!step) throw new Error("scripted model ran out of replies");
      if (step.wait) {
        await new Promise<void>((resolve, reject) => {
          step.wait!.then(resolve);
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
      }
      for (const b of step.content) if (b.type === "text") onText(b.text);
      return {
        id: `msg_${model.calls}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: step.content,
        stop_reason: step.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 10 },
      } as unknown as Anthropic.Message;
    },
  };
  return model as unknown as AssistantModel & { calls: number; requests: Anthropic.MessageParam[][] };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

async function until(cond: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A client following the turn from `after`; with `stopAfter`, it leaves after that many events. */
async function follow(turnId: string, after = 0, stopAfter = Infinity): Promise<TurnStreamItem[]> {
  const controller = new AbortController();
  const out: TurnStreamItem[] = [];
  for await (const item of turns.turnEvents(turnStore, turnId, after, { signal: controller.signal, pollMs: 20 })) {
    out.push(item);
    if (out.filter((i) => i.kind === "event").length >= stopAfter) controller.abort();
  }
  return out;
}

/** Starts a message turn the way POST …/messages does: in the background, with no listener. */
function startMessage(conversation: Awaited<ReturnType<typeof store.createConversation>>, textIn: string, model: AssistantModel, traced = false) {
  return turns.startTurnInBackground((onTurnStarted) => {
    const run = (telemetry?: Parameters<typeof runtime.runAssistantTurn>[0]["telemetry"]) =>
      runtime.runAssistantTurn({ conversation, text: textIn, model, ctx: ctx(), emit: () => {}, telemetry, onTurnStarted });
    return traced
      ? usage.traceChatTurn({ turnKind: "message", conversationId: conversation.id, userId, provider: { id: "prov-1", name: "Claude API", type: "api", model: null }, model: model.model }, run)
      : run();
  });
}

async function fresh(id: string) {
  return prisma.assistantConversation.findUnique({ where: { id } });
}

before(async () => {
  prisma = (await import("../db")).prisma;
  runtime = await import("../assistant-runtime");
  store = await import("../assistant-store");
  turns = await import("../assistant-turns");
  turnStore = (await import("../assistant-turns-store")).prismaTurnStore;
  chat = await import("../assistant-chat");
  usage = await import("../chat-usage-runtime");
  userId = (await prisma.user.create({ data: { email: "owner@example.com" } })).id;
  await prisma.setting.create({ data: { key: "saved_repo_presets", value: JSON.stringify(REPOS) } });
});

after(async () => {
  await prisma.$disconnect();
  tmp.cleanup();
});

describe("background chat turns (database)", () => {
  it("finishes the turn, saves the reply and records its usage after the client has gone", async () => {
    const conversation = await store.createConversation(userId);
    const g = gate();
    const model = scriptedModel([
      { content: [toolUse("tu1", "list_repositories", {})] },
      { content: [text("You have one repository: api.")], wait: g.promise },
    ]);
    const turnId = await startMessage(conversation, "Which repos do I have?", model, true);
    // The page reads the first event (the tool call), then the tab is closed.
    const seen = await follow(turnId, 0, 1);
    assert.equal(seen.length, 1);
    g.open();
    await until(async () => (await turnStore.find(turnId))?.status === "completed", "the turn to finish");

    const detail = await store.conversationDetail(await fresh(conversation.id));
    assert.equal(detail.activeTurn, null);
    assert.equal(detail.lastTurn?.status, "completed");
    assert.equal(detail.messages.at(-1)?.text, "You have one repository: api.");
    // Billed like any other turn: both model calls, the tool call and the turn.
    const rows = await prisma.llmGatewayUsage.findMany({ where: { conversationId: conversation.id, source: "chat" } });
    assert.equal(rows.filter((r: { kind: string }) => r.kind === "model").length, 2);
    assert.ok(rows.every((r: { kind: string; inputTokens: number }) => r.kind !== "model" || r.inputTokens === 100));
    assert.ok(rows.some((r: { kind: string }) => r.kind === "tool"));
    assert.ok(rows.some((r: { kind: string }) => r.kind === "turn"));
  });

  it("a client opening the conversation mid-turn gets the saved history, then every later event once", async () => {
    const conversation = await store.createConversation(userId);
    const g = gate();
    const model = scriptedModel([
      { content: [text("Checking your repositories."), toolUse("tu1", "list_repositories", {})] },
      { content: [text("Here they are: api.")], wait: g.promise },
    ]);
    const turnId = await startMessage(conversation, "List my repos", model);
    await until(() => model.calls === 2, "the second model call");

    // Opening the conversation now (another tab, or after a reload).
    const detail = await store.conversationDetail(await fresh(conversation.id));
    assert.equal(detail.activeTurn?.id, turnId);
    const after = detail.activeTurn!.after;
    assert.ok(after >= 3, `checkpoint at ${after}: text, tool call and result are in the saved history`);
    assert.equal(detail.messages[1].toolCalls?.[0].name, "list_repositories");

    const live = follow(turnId, after);
    await new Promise((r) => setTimeout(r, 30));
    g.open();
    const items = await live;
    assert.deepEqual(items.at(-1), { kind: "end", status: "completed", error: null });

    // What the page shows: history + resumed events = the final transcript, nothing twice.
    let state = chat.resumeTurn({ messages: chat.messagesFromTranscript(detail.messages), actions: detail.actions });
    for (const item of items) if (item.kind === "event") state = chat.applyEvent(state, { ...item.event, seq: item.seq } as never);
    const final = chat.messagesFromTranscript((await store.conversationDetail(await fresh(conversation.id))).messages);
    const shape = (ms: typeof final) => ms.map((m) => [m.role, m.text, m.parts.map((p) => (p.type === "text" ? p.text : p.call.name))]);
    assert.deepEqual(shape(state.messages), shape(final));
    assert.equal(state.messages.at(-1)?.streaming, false);

    // A reconnect from any earlier seq replays exactly the missing tail.
    const all = await follow(turnId, 0);
    const seqs = all.flatMap((i) => (i.kind === "event" ? [i.seq] : []));
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1), "contiguous from 1");
  });

  it("Stop cancels the turn and keeps what the assistant had written", async () => {
    const conversation = await store.createConversation(userId);
    const model: AssistantModel = {
      model: "claude-opus-5-5",
      async respond(_params, onText, signal) {
        onText("Partial answ");
        await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
        throw new Error("unreachable");
      },
    };
    const turnId = await startMessage(conversation, "Write me an essay", model);
    const live = follow(turnId);
    await until(async () => (await turnStore.find(turnId))!.lastSeq >= 1, "the partial text to be recorded");
    assert.equal(await turns.stopTurn(turnStore, conversation.id), true);
    const items = await live;

    assert.deepEqual(items.at(-1), { kind: "end", status: "cancelled", error: null });
    const done = items.find((i) => i.kind === "event" && i.event.type === "done");
    assert.ok(done && done.kind === "event" && done.event.type === "done" && done.event.stopReason === "stopped");
    const history = JSON.parse((await fresh(conversation.id)).messages);
    assert.deepEqual(history.at(-1), { role: "assistant", content: [{ type: "text", text: "Partial answ" }] });
    // Free for the next message.
    assert.equal(await runtime.isConversationBusy(conversation.id), false);
  });

  it("a turn whose process died reads as interrupted, and Retry answers it", async () => {
    const conversation = await store.createConversation(userId);
    await store.saveConversation(conversation.id, 0, [{ role: "user", content: "Summarize my week" }]);
    await prisma.assistantTurn.create({
      data: { conversationId: conversation.id, kind: "message", status: "running", runningKey: conversation.id, heartbeatAt: new Date(Date.now() - 5 * 60_000) },
    });

    assert.equal((await store.listConversations(userId)).find((c: { id: string }) => c.id === conversation.id)?.running, false);
    const detail = await store.conversationDetail(await fresh(conversation.id));
    assert.equal(detail.activeTurn, null);
    assert.equal(detail.lastTurn?.status, "interrupted");
    assert.equal(detail.lastTurn?.error, turns.INTERRUPTED_MESSAGE);

    const model = scriptedModel([{ content: [text("Here's your week.")] }]);
    await runtime.retryAssistantTurn({ conversation: await fresh(conversation.id), model, ctx: ctx(), emit: () => {} });
    // The history already ended with the question: answered as is, no extra note.
    assert.deepEqual(model.requests[0].map((m) => m.role), ["user"]);
    const after = await store.conversationDetail(await fresh(conversation.id));
    assert.equal(after.messages.at(-1)?.text, "Here's your week.");
    assert.equal(after.lastTurn?.status, "completed");
  });

  it("a turn running in another process blocks a second one, and shows as running", async () => {
    const conversation = await store.createConversation(userId);
    await prisma.assistantTurn.create({ data: { conversationId: conversation.id, kind: "message", status: "running", runningKey: conversation.id } });
    assert.equal(await runtime.isConversationBusy(conversation.id), true);
    assert.equal((await store.listConversations(userId)).find((c: { id: string }) => c.id === conversation.id)?.running, true);
    await assert.rejects(
      runtime.runAssistantTurn({ conversation, text: "hello", model: scriptedModel([{ content: [text("hi")] }]), ctx: ctx(), emit: () => {} }),
      runtime.AssistantBusyError,
    );
    const detail = await store.conversationDetail(await fresh(conversation.id));
    assert.ok(detail.activeTurn);
    assert.equal(detail.activeTurn.after, 0);
  });
});

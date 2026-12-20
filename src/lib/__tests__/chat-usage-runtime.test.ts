// Chat usage tracking end to end (src/lib/chat-usage-runtime.ts): a real assistant turn
// (scripted model, throwaway database) run under traceChatTurn() records LlmGatewayUsage
// rows with source "chat" (model call tokens and cost, tool calls, the confirmation card and
// its approval), the OTel spans (invoke_agent → chat / execute_tool) and ctm.chat.* metrics,
// all tagged ctm.source=chat and free of message content.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import type Anthropic from "@anthropic-ai/sdk";
import type { Attributes, Meter } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { createTempDatabase } from "./helpers/temp-db";
import type { AssistantModel } from "../assistant-runtime";
import type { ChatTelemetryDeps } from "../chat-usage-runtime";

const tmp = createTempDatabase("ctm-chat-usage-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let runtime: typeof import("../assistant-runtime");
let store: typeof import("../assistant-store");
let usage: typeof import("../chat-usage-runtime");
/* eslint-enable @typescript-eslint/no-explicit-any */
let userId = "";

const exporter = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

/** A meter that remembers every recording. */
function fakeMeter() {
  const records: { name: string; value: number; attrs: Attributes }[] = [];
  const instrument = (name: string) => ({
    add: (value: number, attrs: Attributes = {}) => records.push({ name, value, attrs }),
    record: (value: number, attrs: Attributes = {}) => records.push({ name, value, attrs }),
  });
  const meter = { createCounter: instrument, createHistogram: instrument } as unknown as Meter;
  return { meter, records };
}

const SECRET = "please delete the thing called hunter2";

type Step = Anthropic.ContentBlock[];
function scriptedModel(steps: Step[]): AssistantModel {
  const queue = [...steps];
  return {
    model: "claude-opus-5-5",
    async respond(_params, onText, _signal, onFirstToken) {
      onFirstToken?.();
      const content = queue.shift();
      if (!content) throw new Error("scripted model ran out of replies");
      for (const b of content) if (b.type === "text") onText(b.text);
      return {
        id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content,
        stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 4000, cache_creation_input_tokens: 200 },
      } as unknown as Anthropic.Message;
    },
  };
}
const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.ContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Anthropic.ContentBlock;
const ctx = () => ({ userId, origin: "https://tasks.example.com", enabledPlugins: { coding: true, general: true, design: false, video: false } });
const provider = { id: "prov-1", name: "Claude API", type: "api", model: null };

before(async () => {
  prisma = (await import("../db")).prisma;
  runtime = await import("../assistant-runtime");
  store = await import("../assistant-store");
  usage = await import("../chat-usage-runtime");
  userId = (await prisma.user.create({ data: { email: "owner@example.com" } })).id;
});

after(async () => {
  await prisma.$disconnect();
  tmp.cleanup();
});

const spanAttrs = (s: ReadableSpan) => s.attributes as Record<string, unknown>;

describe("chat usage tracking", () => {
  it("records a turn's model calls, tool calls and confirmation, then the approval", async () => {
    const task = await prisma.task.create({ data: { title: "Old", description: "d", status: "failed" } });
    const conversation = await store.createConversation(userId);
    const { meter, records } = fakeMeter();
    const deps: ChatTelemetryDeps = { tracer: () => tracerProvider.getTracer("test"), meter: () => meter, recordContent: () => false };
    exporter.reset();

    // Turn 1: list tasks, then propose a delete (needs confirmation), then answer.
    const model = scriptedModel([
      [toolUse("tu1", "list_tasks", {}), toolUse("tu2", "delete_task", { id: task.id })],
      [text("Approve to delete it.")],
    ]);
    let actionId = "";
    await usage.traceChatTurn(
      { turnKind: "message", conversationId: conversation.id, userId, provider, model: model.model },
      (telemetry) =>
        runtime.runAssistantTurn({
          conversation, text: SECRET, model, ctx: ctx(), providerId: provider.id, telemetry,
          emit: (e) => { if (e.type === "confirmation_required") actionId = e.action.id; },
        }),
      deps,
    );
    assert.ok(actionId);

    const rows = await prisma.llmGatewayUsage.findMany({ where: { source: "chat" }, orderBy: { createdAt: "asc" } });
    const models = rows.filter((r: { kind: string }) => r.kind === "model");
    assert.equal(models.length, 2);
    for (const r of models) {
      assert.equal(r.inputTokens, 1000);
      assert.equal(r.outputTokens, 100);
      assert.equal(r.cacheReadTokens, 4000);
      assert.equal(r.cacheCreationTokens, 200);
      assert.ok(r.estimatedCost > 0);
      assert.equal(r.model, "claude-opus-5-5");
      assert.equal(r.providerId, "prov-1");
      assert.equal(r.userId, userId);
      assert.equal(r.conversationId, conversation.id);
      assert.equal(r.apiKeyId, null);
      assert.ok(r.timeToFirstTokenMs != null);
    }
    assert.deepEqual(models.map((r: { messageCount: number }) => r.messageCount), [1, 3]);
    const tools = rows.filter((r: { kind: string }) => r.kind === "tool").map((r: { toolName: string; outcome: string }) => [r.toolName, r.outcome]);
    assert.deepEqual(tools.sort(), [["delete_task", "awaiting_confirmation"], ["list_tasks", "ok"]]);
    const cards = rows.filter((r: { kind: string }) => r.kind === "confirmation").map((r: { toolName: string; outcome: string }) => [r.toolName, r.outcome]);
    assert.deepEqual(cards, [["delete_task", "prepared"]]);
    const turn = rows.find((r: { kind: string }) => r.kind === "turn");
    assert.equal(turn.turnKind, "message");
    assert.equal(turn.messageCount, 4);
    assert.equal(turn.errorType, null);
    // One turn id ties them together; nothing of the message is stored.
    assert.equal(new Set(rows.map((r: { turnId: string }) => r.turnId)).size, 1);
    assert.ok(!JSON.stringify(rows).includes("hunter2"));

    // Spans: invoke_agent → 2 × chat + 2 × execute_tool, all source=chat; usage only on chat spans.
    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "invoke_agent assistant")!;
    assert.ok(root);
    assert.equal(spanAttrs(root)["ctm.source"], "chat");
    assert.equal(spanAttrs(root)["gen_ai.conversation.id"], conversation.id);
    assert.equal(spanAttrs(root)["user.id"], userId);
    assert.equal(spanAttrs(root)["ctm.chat.model_calls"], 2);
    assert.equal(spanAttrs(root)["ctm.chat.tool_calls"], 2);
    assert.equal(spanAttrs(root)["gen_ai.usage.input_tokens"], undefined);
    assert.deepEqual(root.events.map((e) => [e.name, e.attributes?.["ctm.chat.confirmation.outcome"]]), [["ctm.chat.confirmation", "prepared"]]);
    const children = spans.filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId);
    assert.deepEqual(children.map((s) => s.name).sort(), ["chat claude-opus-5-5", "chat claude-opus-5-5", "execute_tool delete_task", "execute_tool list_tasks"]);
    const chat = children.find((s) => s.name.startsWith("chat"))!;
    assert.equal(spanAttrs(chat)["gen_ai.usage.input_tokens"], 1000);
    assert.equal(spanAttrs(chat)["gen_ai.usage.cache_read.input_tokens"], 4000);
    assert.equal(spanAttrs(chat)["gen_ai.provider.name"], "anthropic");
    assert.ok(Number(spanAttrs(chat)["ctm.ai.cost.usd"]) > 0);
    assert.equal(spanAttrs(chat)["ctm.source"], "chat");
    const del = children.find((s) => s.name === "execute_tool delete_task")!;
    assert.equal(spanAttrs(del)["gen_ai.tool.name"], "delete_task");
    assert.equal(spanAttrs(del)["ctm.chat.tool.outcome"], "awaiting_confirmation");
    assert.equal(spanAttrs(del)["ctm.chat.confirmation.outcome"], "prepared");
    // No content by default: no prompts, no tool arguments.
    for (const s of spans) {
      const a = spanAttrs(s);
      assert.equal(a["gen_ai.tool.call.arguments"], undefined);
      assert.equal(a["gen_ai.input.messages"], undefined);
      assert.ok(!JSON.stringify(a).includes("hunter2"));
    }

    // Metrics, all tagged source=chat.
    assert.ok(records.length > 0);
    for (const r of records) assert.equal(r.attrs["ctm.source"], "chat", r.name);
    const sum = (name: string, filter: (a: Attributes) => boolean = () => true) =>
      records.filter((r) => r.name === name && filter(r.attrs)).reduce((n, r) => n + r.value, 0);
    assert.equal(sum("ctm.chat.requests"), 2);
    assert.equal(sum("ctm.chat.tokens", (a) => a["gen_ai.token.type"] === "input"), 2000);
    assert.equal(sum("ctm.chat.tokens", (a) => a["gen_ai.token.type"] === "cache_read"), 8000);
    assert.ok(sum("ctm.chat.cost") > 0);
    assert.equal(sum("ctm.chat.tool_calls", (a) => a["gen_ai.tool.name"] === "list_tasks" && a["ctm.chat.tool.outcome"] === "ok"), 1);
    assert.equal(sum("ctm.chat.confirmations", (a) => a["ctm.chat.confirmation.outcome"] === "prepared"), 1);
    assert.equal(sum("ctm.chat.turns"), 1);
    assert.equal(sum("ctm.chat.errors"), 0);
    assert.equal(records.filter((r) => r.name === "gen_ai.client.token.usage").length, 4);

    // Turn 2: the user approves; no model available, so no follow-up call.
    exporter.reset();
    records.length = 0;
    const fresh = await prisma.assistantConversation.findUnique({ where: { id: conversation.id } });
    await usage.traceChatTurn(
      { turnKind: "decision", conversationId: conversation.id, userId, provider: null, model: null },
      (telemetry) => runtime.decideAssistantAction({ conversation: fresh, actionId, decision: "approve", model: null, ctx: ctx(), emit: () => {}, telemetry }),
      deps,
    );
    assert.equal(await prisma.task.findUnique({ where: { id: task.id } }), null);
    const decision = await prisma.llmGatewayUsage.findMany({ where: { source: "chat", turnKind: null, kind: { in: ["tool", "confirmation"] }, outcome: { in: ["approved", "ok"] }, toolName: "delete_task" } });
    assert.deepEqual(decision.map((r: { kind: string; outcome: string }) => [r.kind, r.outcome]).sort(), [["confirmation", "approved"], ["tool", "ok"]]);
    const decisionTurn = await prisma.llmGatewayUsage.findFirst({ where: { source: "chat", kind: "turn", turnKind: "decision" } });
    assert.ok(decisionTurn);
    const droot = exporter.getFinishedSpans().find((s) => s.name === "invoke_agent assistant")!;
    assert.equal(spanAttrs(droot)["ctm.chat.turn.kind"], "decision");
    assert.equal(spanAttrs(droot)["ctm.chat.confirmation.outcome"], "approved");
    assert.equal(spanAttrs(droot)["gen_ai.tool.name"], "delete_task");
    const exec = exporter.getFinishedSpans().find((s) => s.name === "execute_tool delete_task")!;
    assert.equal(spanAttrs(exec)["ctm.chat.confirmation.outcome"], "approved");
    assert.equal(spanAttrs(exec)["ctm.chat.tool.outcome"], "ok");
    assert.equal(sum("ctm.chat.confirmations", (a) => a["ctm.chat.confirmation.outcome"] === "approved"), 1);

    // The overview's source split sees the chat's model calls as their own line.
    const { buildTokenSpendBreakdown } = await import("../token-spend");
    const chatRows = await prisma.llmGatewayUsage.findMany({ where: { source: "chat", kind: "model" } });
    const spend = buildTokenSpendBreakdown([], [], chatRows);
    assert.equal(spend.sources[2].source, "chat");
    assert.equal(spend.sources[2].tokens, 2200);
    assert.equal(spend.chatConversations, 1);
  });

  it("records a rejected card and a failed model call", async () => {
    const conversation = await store.createConversation(userId);
    const { meter, records } = fakeMeter();
    const deps: ChatTelemetryDeps = { tracer: () => tracerProvider.getTracer("test"), meter: () => meter, recordContent: () => false };
    const task = await prisma.task.create({ data: { title: "Keep", description: "d", status: "failed" } });
    let actionId = "";
    await usage.traceChatTurn(
      { turnKind: "message", conversationId: conversation.id, userId, provider, model: "claude-opus-5-5" },
      (telemetry) => runtime.runAssistantTurn({
        conversation, text: "delete", model: scriptedModel([[toolUse("tu1", "delete_task", { id: task.id })], [text("ok")]]), ctx: ctx(), telemetry,
        emit: (e) => { if (e.type === "confirmation_required") actionId = e.action.id; },
      }),
      deps,
    );
    const fresh = await prisma.assistantConversation.findUnique({ where: { id: conversation.id } });
    const failing: AssistantModel = { model: "claude-opus-5-5", respond: async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); } };
    await assert.rejects(
      usage.traceChatTurn(
        { turnKind: "decision", conversationId: conversation.id, userId, provider, model: "claude-opus-5-5" },
        (telemetry) => runtime.decideAssistantAction({ conversation: fresh, actionId, decision: "reject", model: failing, ctx: ctx(), emit: () => {}, telemetry }),
        deps,
      ),
    );
    const rows = await prisma.llmGatewayUsage.findMany({ where: { conversationId: conversation.id } });
    assert.ok(rows.some((r: { kind: string; outcome: string }) => r.kind === "confirmation" && r.outcome === "rejected"));
    const failedCall = rows.find((r: { kind: string; errorType: string | null }) => r.kind === "model" && r.errorType);
    assert.equal(failedCall.errorType, "529");
    assert.equal(failedCall.inputTokens, 0);
    const failedTurn = rows.find((r: { kind: string; turnKind: string }) => r.kind === "turn" && r.turnKind === "decision");
    assert.equal(failedTurn.errorType, "529");
    assert.ok(records.some((r) => r.name === "ctm.chat.errors" && r.attrs["error.type"] === "529"));
    assert.ok(records.some((r) => r.name === "ctm.chat.requests" && r.attrs["error.type"] === "529"));
    assert.ok(await prisma.task.findUnique({ where: { id: task.id } }));
  });

  it("records tool arguments only with chat content on (redacted)", async () => {
    const conversation = await store.createConversation(userId);
    const { meter } = fakeMeter();
    exporter.reset();
    await usage.traceChatTurn(
      { turnKind: "message", conversationId: conversation.id, userId, provider, model: "claude-opus-5-5" },
      (telemetry) => runtime.runAssistantTurn({
        conversation, text: "find", ctx: ctx(), telemetry, emit: () => {},
        model: scriptedModel([[toolUse("tu1", "list_tasks", { search: "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789" })], [text("none")]]),
      }),
      { tracer: () => tracerProvider.getTracer("test"), meter: () => meter, recordContent: () => true },
    );
    const span = exporter.getFinishedSpans().find((s) => s.name === "execute_tool list_tasks")!;
    const args = String(spanAttrs(span)["gen_ai.tool.call.arguments"]);
    assert.match(args, /search/);
    assert.ok(!args.includes("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), args);
  });
});

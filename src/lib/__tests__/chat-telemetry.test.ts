// The chat's usage tracking, pure half (src/lib/chat-telemetry.ts): the rows a turn records,
// its cost, the OTel attributes (tagged ctm.source=chat, no content) and the Analytics → Chat
// aggregation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_SOURCE,
  buildChatAnalytics,
  chatCallCost,
  chatCommonAttributes,
  chatErrorType,
  chatModelCallSpanAttributes,
  chatToolOutcome,
  chatToolSpanAttributes,
  chatTurnSpanAttributes,
  chatUsageRow,
  percentile,
  type ChatTurnMeta,
  type ChatUsageRow,
} from "../chat-telemetry";
import { requestCost } from "../token-cost";

const api = { id: "p1", name: "Claude API", type: "api", model: null };
const cli = { id: "p2", name: "Claude Max", type: "cli", model: null };

const meta = (over: Partial<ChatTurnMeta> = {}): ChatTurnMeta => ({
  turnId: "turn-1",
  turnKind: "message",
  conversationId: "conv-1",
  userId: "user-1",
  provider: api,
  model: "claude-opus-5-5",
  ...over,
});

const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheCreationTokens: 300, responseModel: "claude-opus-5-5" };

describe("chat usage rows", () => {
  it("records a model call's tokens, cost, latency and message count under source chat", () => {
    const row = chatUsageRow(meta(), { kind: "model", usage, durationMs: 1234.4, timeToFirstTokenMs: 321.6, messageCount: 3 });
    assert.equal(row.source, CHAT_SOURCE);
    assert.equal(row.kind, "model");
    assert.equal(row.inputTokens, 1000);
    assert.equal(row.outputTokens, 200);
    assert.equal(row.cacheReadTokens, 5000);
    assert.equal(row.cacheCreationTokens, 300);
    assert.equal(row.model, "claude-opus-5-5");
    assert.equal(row.providerId, "p1");
    assert.equal(row.providerType, "api");
    assert.equal(row.userId, "user-1");
    assert.equal(row.conversationId, "conv-1");
    assert.equal(row.turnId, "turn-1");
    assert.equal(row.messageCount, 3);
    assert.equal(row.durationMs, 1234);
    assert.equal(row.timeToFirstTokenMs, 322);
    assert.equal(row.errorType, null);
    // Same pricing as gateway requests: one metered call, priced per request.
    const expected = requestCost("claude-opus-5-5", { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheCreationTokens: 300, cacheCreation1hTokens: 0 });
    assert.ok(expected && expected > 0);
    assert.equal(row.estimatedCost, expected);
  });

  it("stores no cost for a subscription CLI connection (like tasks)", () => {
    const row = chatUsageRow(meta({ provider: cli, model: "default" }), { kind: "model", usage, durationMs: 10, timeToFirstTokenMs: 10, messageCount: 1 });
    assert.equal(row.estimatedCost, null);
    assert.equal(row.model, "claude-opus-5-5"); // the answering model, not "default"
    assert.equal(chatCallCost(null, "claude-opus-5-5", usage), null);
  });

  it("uses custom pricing from the connection", () => {
    const provider = { ...api, customPricing: JSON.stringify({ "my-model": { input: 1, output: 2 } }) };
    const cost = chatCallCost(provider, "my-model", { inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.equal(cost, 3);
  });

  it("records tool calls, confirmation cards and turns without tokens", () => {
    const tool = chatUsageRow(meta(), { kind: "tool", toolName: "delete_task", outcome: "awaiting_confirmation", durationMs: 12 });
    assert.deepEqual([tool.kind, tool.toolName, tool.outcome, tool.inputTokens, tool.estimatedCost], ["tool", "delete_task", "awaiting_confirmation", 0, null]);
    const failed = chatUsageRow(meta(), { kind: "tool", toolName: "get_task", outcome: "error", durationMs: 3, errorType: "tool_error" });
    assert.equal(failed.errorType, "tool_error");
    const card = chatUsageRow(meta({ turnKind: "decision" }), { kind: "confirmation", toolName: "delete_task", outcome: "rejected" });
    assert.deepEqual([card.kind, card.toolName, card.outcome], ["confirmation", "delete_task", "rejected"]);
    const turn = chatUsageRow(meta(), { kind: "turn", durationMs: 99, messageCount: 4, errorType: "refusal" });
    assert.deepEqual([turn.kind, turn.turnKind, turn.messageCount, turn.errorType, turn.outputTokens], ["turn", "message", 4, "refusal", 0]);
  });

  it("classifies tool outcomes and errors without their messages", () => {
    assert.deepEqual(chatToolOutcome({ kind: "confirm" }), { outcome: "awaiting_confirmation" });
    assert.deepEqual(chatToolOutcome({ kind: "result", isError: false }), { outcome: "ok" });
    assert.deepEqual(chatToolOutcome({ kind: "result", isError: true }), { outcome: "error", errorType: "tool_error" });
    const named = (name: string) => Object.assign(new Error("secret text"), { name });
    assert.equal(chatErrorType(named("ModelRefusalError")), "refusal");
    assert.equal(chatErrorType(named("ConversationClearedError")), "cancelled");
    assert.equal(chatErrorType(Object.assign(new Error("x"), { status: 429 })), "429");
    assert.equal(chatErrorType(new Error("whatever")), "_OTHER");
  });
});

describe("chat OTel attributes", () => {
  it("tags everything source=chat and follows gen_ai conventions", () => {
    const common = chatCommonAttributes(meta());
    assert.equal(common["ctm.source"], "chat");
    assert.equal(common["ctm.llm.feature"], "assistant");
    assert.equal(common["gen_ai.provider.name"], "anthropic");
    assert.equal(common["gen_ai.request.model"], "claude-opus-5-5");
    assert.equal(common["ctm.provider.name"], "Claude API");
    // Metric dimensions stay low-cardinality: no conversation or user ids.
    assert.equal(common["gen_ai.conversation.id"], undefined);
    assert.equal(common["user.id"], undefined);

    const turn = chatTurnSpanAttributes(meta());
    assert.equal(turn["gen_ai.operation.name"], "invoke_agent");
    assert.equal(turn["gen_ai.agent.name"], "assistant");
    assert.equal(turn["gen_ai.conversation.id"], "conv-1");
    assert.equal(turn["user.id"], "user-1");
    assert.equal(turn["ctm.chat.turn.kind"], "message");
    // The turn span carries no usage: its chat children do.
    assert.equal(turn["gen_ai.usage.input_tokens"], undefined);
  });

  it("puts usage, cost and latency on the model call span", () => {
    const attrs = chatModelCallSpanAttributes(meta(), { kind: "model", usage, durationMs: 900, timeToFirstTokenMs: 250, messageCount: 5 });
    assert.equal(attrs["gen_ai.operation.name"], "chat");
    assert.equal(attrs["gen_ai.usage.input_tokens"], 1000);
    assert.equal(attrs["gen_ai.usage.output_tokens"], 200);
    assert.equal(attrs["gen_ai.usage.cache_read.input_tokens"], 5000);
    assert.equal(attrs["gen_ai.usage.cache_creation.input_tokens"], 300);
    assert.equal(attrs["ctm.chat.time_to_first_token_ms"], 250);
    assert.equal(attrs["ctm.chat.message_count"], 5);
    assert.ok(Number(attrs["ctm.ai.cost.usd"]) > 0);
    assert.equal(attrs["ctm.source"], "chat");
  });

  it("names the tool, its outcome and the confirmation outcome on execute_tool", () => {
    const attrs = chatToolSpanAttributes(meta(), { id: "tu1", name: "cancel_task", outcome: "ok", confirmation: "approved" });
    assert.equal(attrs["gen_ai.operation.name"], "execute_tool");
    assert.equal(attrs["gen_ai.tool.name"], "cancel_task");
    assert.equal(attrs["gen_ai.tool.call.id"], "tu1");
    assert.equal(attrs["ctm.chat.tool.outcome"], "ok");
    assert.equal(attrs["ctm.chat.confirmation.outcome"], "approved");
    assert.equal(attrs["gen_ai.tool.call.arguments"], undefined);
  });

  it("drops user.id while signed out", () => {
    assert.equal(chatTurnSpanAttributes(meta({ userId: null }))["user.id"], undefined);
  });
});

describe("chat analytics", () => {
  const at = (h: number) => new Date(2026, 11, 18, h);
  const row = (over: Partial<ChatUsageRow>): ChatUsageRow => ({
    createdAt: at(10), kind: "model", providerId: "p1", providerName: "Claude API", providerType: "api", model: "claude-opus-5-5",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, estimatedCost: null, errorType: null, durationMs: 0,
    userId: "u1", conversationId: "c1", turnId: "t1", turnKind: null, toolName: null, outcome: null, messageCount: null, timeToFirstTokenMs: null,
    ...over,
  });

  it("aggregates conversations, messages, tokens, tools, confirmations, errors and latency", () => {
    const rows: ChatUsageRow[] = [
      row({ kind: "turn", turnKind: "message", durationMs: 2000, messageCount: 4 }),
      row({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, estimatedCost: 0.01, durationMs: 800, timeToFirstTokenMs: 200 }),
      row({ inputTokens: 150, outputTokens: 30, estimatedCost: 0.02, durationMs: 900, timeToFirstTokenMs: 400 }),
      row({ kind: "tool", toolName: "list_tasks", outcome: "ok", durationMs: 10 }),
      row({ kind: "tool", toolName: "delete_task", outcome: "awaiting_confirmation", durationMs: 30 }),
      row({ kind: "confirmation", toolName: "delete_task", outcome: "prepared" }),
      row({ kind: "turn", turnKind: "decision", turnId: "t2", durationMs: 1000 }),
      row({ kind: "confirmation", toolName: "delete_task", outcome: "approved", turnId: "t2" }),
      row({ kind: "tool", toolName: "delete_task", outcome: "ok", durationMs: 50, turnId: "t2" }),
      // A second user, another day, a failed turn on a subscription connection.
      row({ createdAt: new Date(2026, 11, 19, 9), userId: "u2", conversationId: "c2", turnId: "t3", kind: "turn", turnKind: "message", durationMs: 500, errorType: "429" }),
      row({ createdAt: new Date(2026, 11, 19, 9), userId: "u2", conversationId: "c2", turnId: "t3", providerId: "p2", providerName: "Claude Max", providerType: "cli", errorType: "429", durationMs: 100 }),
      row({ createdAt: new Date(2026, 11, 19, 9), userId: "u2", conversationId: "c2", turnId: "t3", kind: "confirmation", toolName: "cancel_task", outcome: "rejected" }),
    ];
    const a = buildChatAnalytics(rows, new Date(2026, 11, 19, 12), undefined, new Map([["u1", "Ada"]]));
    const t = a.totals;
    assert.equal(t.conversations, 2);
    assert.equal(t.messages, 2);
    assert.equal(t.decisions, 1);
    assert.equal(t.turns, 3);
    assert.equal(t.turnErrors, 1);
    assert.equal(t.errorRate, 1 / 3);
    assert.equal(t.modelCalls, 3);
    assert.equal(t.modelCallErrors, 1);
    assert.equal(t.tokens, 300);
    assert.equal(t.cacheReadTokens, 50);
    assert.ok(Math.abs(t.estimatedCost - 0.03) < 1e-9);
    assert.equal(t.avgTimeToFirstTokenMs, 300);
    assert.equal(t.p95TimeToFirstTokenMs, 400);
    assert.equal(t.toolCalls, 3);
    assert.equal(t.confirmationsPrepared, 1);
    assert.equal(t.confirmationsApproved, 1);
    assert.equal(t.confirmationsRejected, 1);
    assert.equal(t.approvalRate, 0.5);

    const del = a.byTool.find((r) => r.toolName === "delete_task")!;
    assert.deepEqual([del.calls, del.awaitingConfirmation, del.prepared, del.approved, del.rejected, del.approvalRate], [2, 1, 1, 1, 0, 1]);
    assert.equal(del.avgDurationMs, 40);
    assert.equal(a.byTool.find((r) => r.toolName === "cancel_task")!.approvalRate, 0);

    assert.deepEqual(a.byModel.map((m) => [m.providerName, m.requests]), [["Claude API", 2], ["Claude Max", 1]]);
    const ada = a.byUser.find((u) => u.userId === "u1")!;
    assert.deepEqual([ada.name, ada.conversations, ada.messages, ada.modelCalls, ada.tokens], ["Ada", 1, 1, 2, 300]);
    assert.ok(Math.abs(ada.cost - 0.03) < 1e-9);
    assert.equal(a.byUser.find((u) => u.userId === "u2")!.name, "u2");
    assert.deepEqual(a.errorsByType, [{ errorType: "429", count: 1 }]);
    assert.deepEqual(a.activity.map((d) => [d.label, d.conversations, d.messages, d.toolCalls, d.errors]), [["12/18", 1, 1, 3, 0], ["12/19", 1, 1, 0, 1]]);
    assert.equal(a.daily.length, 2);
  });

  it("is empty-safe", () => {
    const a = buildChatAnalytics([]);
    assert.equal(a.totals.errorRate, null);
    assert.equal(a.totals.approvalRate, null);
    assert.equal(a.totals.avgTimeToFirstTokenMs, null);
    assert.deepEqual(a.byTool, []);
  });

  it("computes nearest-rank percentiles", () => {
    assert.equal(percentile([], 0.95), null);
    assert.equal(percentile([5], 0.95), 5);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
    assert.equal(percentile([10, 1, 5], 0.5), 5);
  });
});

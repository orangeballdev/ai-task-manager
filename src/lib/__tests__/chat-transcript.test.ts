// Pure: how get_chat shapes a conversation for an MCP client (src/lib/chat-transcript.ts) —
// transcript summaries, paging and truncation, turn state, pending actions — and whose chats
// an MCP call reaches (resolveChatViewer() in src/lib/mcp/chat-access.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { CHAT_EXCLUDED_TOOLS, isChatTool, transcriptForDisplay, type DisplayMessage } from "../assistant";
import {
  DEFAULT_TRANSCRIPT_LIMIT,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_TOOL_INPUT_CHARS,
  MAX_TRANSCRIPT_LIMIT,
  chatTranscriptPage,
  chatTurnState,
  pendingChatActions,
  redactSecrets,
  summarizeToolInput,
} from "../chat-transcript";
import { ASSISTANT_SEND_REFUSAL, RUN_REFUSAL, UNKNOWN_OWNER_REFUSAL, resolveChatViewer } from "../mcp/chat-access";

const msgs = (n: number): DisplayMessage[] =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}` }) as DisplayMessage);

describe("chat transcript", () => {
  it("summarises tool calls and hides thinking, raw results and file contents", () => {
    const history: Anthropic.MessageParam[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "[Attached file: plan.md (text/markdown, 1 KB) #att:abc123]" },
          { type: "text", text: "Start the task" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret reasoning", signature: "sig" },
          { type: "text", text: "Starting it." },
          { type: "tool_use", id: "tu1", name: "start_task", input: { id: "t1", apiKey: "sk-live-123" } },
          { type: "tool_use", id: "tu2", name: "delete_task", input: { id: "t2" } },
          { type: "tool_use", id: "tu3", name: "get_task", input: { id: "t3" } },
        ],
      } as Anthropic.MessageParam,
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu1", content: JSON.stringify({ ok: true, task: { id: "t1", title: "Fix it", status: "pending" }, raw: "RAW-PAYLOAD" }) },
          { type: "tool_result", tool_use_id: "tu2", content: JSON.stringify({ status: "awaiting_confirmation", actionId: "act1" }) },
          { type: "tool_result", tool_use_id: "tu3", content: "Task not found", is_error: true },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ];
    const page = chatTranscriptPage(transcriptForDisplay(history));
    assert.equal(page.total, 3);
    assert.equal(page.note, null);
    const [user, assistant, last] = page.messages;
    assert.deepEqual(user, { index: 0, role: "user", text: "Start the task", attachments: ["plan.md"] });
    assert.equal(assistant.text, "Starting it.");
    assert.deepEqual(assistant.toolCalls, [
      { name: "start_task", input: '{"id":"t1","apiKey":"[redacted]"}', outcome: "ok", tasks: [{ id: "t1", title: "Fix it", status: "pending" }] },
      { name: "delete_task", input: '{"id":"t2"}', outcome: "awaiting_approval", actionId: "act1" },
      { name: "get_task", input: '{"id":"t3"}', outcome: "error", error: "Task not found" },
    ]);
    assert.equal(last.text, "Done.");
    const json = JSON.stringify(page);
    for (const hidden of ["secret reasoning", "RAW-PAYLOAD", "sk-live-123", "#att:"]) assert.ok(!json.includes(hidden), hidden);
  });

  it("marks an unanswered tool call and a decision note", () => {
    const page = chatTranscriptPage([
      { role: "user", text: "[The user approved: Delete task]", system: true },
      { role: "assistant", text: "", toolCalls: [{ id: "x", name: "list_tasks", input: {} }] },
    ]);
    assert.equal(page.messages[0].system, true);
    assert.equal(page.messages[1].toolCalls?.[0].outcome, "no_result");
  });

  it("returns the newest messages by default and pages back with before", () => {
    const all = msgs(45);
    const first = chatTranscriptPage(all);
    assert.equal(first.messages.length, DEFAULT_TRANSCRIPT_LIMIT);
    assert.equal(first.messages[0].index, 25);
    assert.equal(first.messages.at(-1)?.index, 44);
    assert.equal(first.hasOlder, true);
    assert.equal(first.hasNewer, false);
    assert.equal(first.olderBefore, 25);
    assert.match(first.note ?? "", /25 older messages not shown: call again with before: 25/);

    const second = chatTranscriptPage(all, { before: first.olderBefore });
    assert.deepEqual(second.messages.map((m) => m.index), Array.from({ length: 20 }, (_, i) => 5 + i));
    assert.equal(second.hasNewer, true);
    assert.equal(second.olderBefore, 5);

    const third = chatTranscriptPage(all, { before: second.olderBefore, limit: 50 });
    assert.deepEqual(third.messages.map((m) => m.text), ["m0", "m1", "m2", "m3", "m4"]);
    assert.equal(third.hasOlder, false);
    assert.equal(third.olderBefore, null);
  });

  it("bounds the page size and the cursor", () => {
    assert.equal(chatTranscriptPage(msgs(300), { limit: 1000 }).messages.length, MAX_TRANSCRIPT_LIMIT);
    assert.equal(chatTranscriptPage(msgs(10), { limit: 0 }).messages.length, 1);
    assert.equal(chatTranscriptPage(msgs(10), { before: 99 }).messages.length, 10);
    const none = chatTranscriptPage(msgs(10), { before: 0 });
    assert.equal(none.messages.length, 0);
    assert.equal(none.hasNewer, true);
    assert.deepEqual(chatTranscriptPage([]), { messages: [], total: 0, hasOlder: false, olderBefore: null, hasNewer: false, note: null });
  });

  it("cuts long texts and tool inputs and says so", () => {
    const long = "x".repeat(MAX_MESSAGE_TEXT_CHARS + 500);
    const page = chatTranscriptPage([{ role: "assistant", text: long, toolCalls: [{ id: "a", name: "create_task", input: { description: "y".repeat(2000) } }] }]);
    const m = page.messages[0];
    assert.equal(m.textTruncated, true);
    assert.equal(m.textLength, long.length);
    assert.ok(m.text.length < long.length);
    assert.match(m.text, /\[truncated\]$/);
    assert.match(page.note ?? "", /1 long message was cut/);
    assert.ok(m.toolCalls![0].input.length <= MAX_TOOL_INPUT_CHARS + 20);
  });

  it("redacts secret-looking keys at any depth", () => {
    assert.deepEqual(redactSecrets({ headers: { Authorization: "Bearer x", accept: "json" }, list: [{ password: "p" }], token: "" }), {
      headers: { Authorization: "[redacted]", accept: "json" },
      list: [{ password: "[redacted]" }],
      token: "",
    });
    assert.equal(summarizeToolInput(undefined), "{}");
  });
});

describe("chat turn state and pending actions", () => {
  it("reports running, how the last turn ended, or idle", () => {
    assert.deepEqual(chatTurnState({ activeTurn: { id: "t1", kind: "message", startedAt: "2026-01-01T00:00:00.000Z", after: 3 }, lastTurn: null }), {
      state: "running", turnId: "t1", kind: "message", startedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.deepEqual(chatTurnState({ activeTurn: null, lastTurn: { id: "t2", kind: "message", status: "failed", error: "Rate limited", finishedAt: "x" } }), {
      state: "failed", turnId: "t2", kind: "message", error: "Rate limited", finishedAt: "x",
    });
    assert.deepEqual(chatTurnState({ activeTurn: null, lastTurn: null }), { state: "idle" });
  });

  it("lists only pending, unexpired actions with a bounded summary", () => {
    const now = Date.parse("2026-06-01T00:00:00Z");
    const later = "2026-06-05T00:00:00.000Z";
    const lines = Array.from({ length: 25 }, (_, i) => `Task ${i}`);
    const out = pendingChatActions(
      [
        { id: "a", toolName: "create_tasks", status: "pending", summary: { title: "Create 25 tasks", lines, destructive: false, count: 25 }, createdAt: "c", expiresAt: later },
        { id: "b", toolName: "delete_task", status: "executed", summary: null, createdAt: "c", expiresAt: later },
        { id: "c", toolName: "delete_task", status: "pending", summary: null, createdAt: "c", expiresAt: "2026-05-01T00:00:00.000Z" },
      ],
      now,
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].title, "Create 25 tasks");
    assert.equal(out[0].lines.length, 20);
    assert.equal(out[0].linesTruncated, 5);
  });
});

describe("whose chats an MCP call reaches", () => {
  const on = { authRequired: true, ownerExists: true };
  const off = { authRequired: false, ownerExists: true };

  it("a token reaches its owner's chats, sign-in on or off", () => {
    assert.deepEqual(resolveChatViewer({ tokenUserId: "u1" }, on), { ok: true, userId: "u1" });
    assert.deepEqual(resolveChatViewer({ tokenUserId: "u1" }, off), { ok: true, userId: "u1" });
  });

  it("with sign-in off, a token without an owner reaches the signed-out chats", () => {
    assert.deepEqual(resolveChatViewer({ tokenUserId: null }, off), { ok: true, userId: null });
    assert.deepEqual(resolveChatViewer({}, off), { ok: true, userId: null });
    // A deleted owner is unknown: the signed-out chats, never the deleted account's.
    assert.deepEqual(resolveChatViewer({ tokenUserId: "gone" }, { authRequired: false, ownerExists: false }), { ok: true, userId: null });
  });

  it("with sign-in required, an unknown owner is refused (never everyone's or the unowned chats)", () => {
    assert.deepEqual(resolveChatViewer({ tokenUserId: null }, on), { ok: false, message: UNKNOWN_OWNER_REFUSAL });
    assert.deepEqual(resolveChatViewer({ tokenUserId: "gone" }, { authRequired: true, ownerExists: false }), { ok: false, message: UNKNOWN_OWNER_REFUSAL });
    assert.match(UNKNOWN_OWNER_REFUSAL, /Settings → MCP/);
  });

  it("task and agent runs are refused, reading and sending", () => {
    for (const write of [false, true]) {
      assert.deepEqual(resolveChatViewer({ tokenUserId: "u1", callerTaskId: "task1" }, { ...off, write }), { ok: false, message: RUN_REFUSAL });
    }
  });

  it("inside the assistant chat: reads as the chat's user, never sends", () => {
    const ctx = { via: "the assistant", createdByUserId: "u1" };
    assert.deepEqual(resolveChatViewer(ctx, on), { ok: true, userId: "u1" });
    assert.deepEqual(resolveChatViewer(ctx, { ...on, write: true }), { ok: false, message: ASSISTANT_SEND_REFUSAL });
    // send_chat_message isn't even offered there.
    assert.equal(isChatTool("send_chat_message"), false);
    assert.ok(CHAT_EXCLUDED_TOOLS.send_chat_message.length > 20);
    assert.equal(isChatTool("get_chat"), true);
  });
});

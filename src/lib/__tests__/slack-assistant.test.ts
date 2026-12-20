// Slack on the platform assistant: which events are answered and in which thread
// (src/lib/slack-assistant.ts), the message → conversation mapping, thread follow-ups,
// Approve/Reject buttons and who may use them (src/lib/slack-assistant-bridge.ts, with
// Slack, the DB and the assistant faked), and markdown → mrkdwn.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AssistantEvent } from "../assistant-runtime";
import {
  APPROVE_ACTION_ID,
  REJECT_ACTION_ID,
  RecentKeys,
  TurnCollector,
  absoluteUrl,
  appBaseUrl,
  canActInThread,
  chooseAppUser,
  confirmationCard,
  decidedCard,
  decodeButtonValue,
  encodeButtonValue,
  markdownToMrkdwn,
  parseIncoming,
  parseSlackConfig,
  parseSlackUserIds,
  replyMessages,
  splitMrkdwn,
  stripBotMention,
  type AppUserChoice,
  type CardAction,
  type SlackMessagePayload,
} from "../slack-assistant";
import { handleDecision, handleMessage, type ActionRow, type BridgeDeps, type ConversationRow, type ThreadRow } from "../slack-assistant-bridge";

const BOT = "UBOT";
const BASE = "https://tasks.example.com";

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

describe("parseIncoming", () => {
  it("starts a thread on a channel @mention, keyed by the message's ts", () => {
    const m = parseIncoming("app_mention", { channel: "C1", user: "U1", ts: "100.1", text: `<@${BOT}> list my tasks` }, BOT);
    assert.deepEqual(m, { kind: "mention", channelId: "C1", threadTs: "100.1", messageTs: "100.1", slackUserId: "U1", text: "list my tasks", mustExist: false });
  });

  it("keys a mention inside a thread by the thread's root", () => {
    const m = parseIncoming("app_mention", { channel: "C1", user: "U1", ts: "105.0", thread_ts: "100.1", text: `<@${BOT}> and the other one?` }, BOT);
    assert.equal(m?.threadTs, "100.1");
    assert.equal(m?.messageTs, "105.0");
  });

  it("threads DMs: a top-level DM starts a conversation, a reply continues it", () => {
    const top = parseIncoming("message", { channel: "D1", channel_type: "im", user: "U1", ts: "200.0", text: "hi" }, BOT);
    assert.equal(top?.kind, "dm");
    assert.equal(top?.threadTs, "200.0");
    assert.equal(top?.mustExist, false);
    const reply = parseIncoming("message", { channel: "D1", channel_type: "im", user: "U1", ts: "201.0", thread_ts: "200.0", text: "more" }, BOT);
    assert.equal(reply?.threadTs, "200.0");
  });

  it("only continues channel threads (never top-level chatter), and leaves mentions to app_mention", () => {
    assert.equal(parseIncoming("message", { channel: "C1", channel_type: "channel", user: "U1", ts: "1.0", text: "lunch?" }, BOT), null);
    const reply = parseIncoming("message", { channel: "C1", channel_type: "channel", user: "U1", ts: "2.0", thread_ts: "1.0", text: "and api too" }, BOT);
    assert.equal(reply?.kind, "thread_reply");
    assert.equal(reply?.mustExist, true);
    assert.equal(parseIncoming("message", { channel: "C1", channel_type: "channel", user: "U1", ts: "3.0", thread_ts: "1.0", text: `<@${BOT}> hi` }, BOT), null);
  });

  it("ignores bots (itself included), edits and DM mentions arriving as app_mention", () => {
    assert.equal(parseIncoming("message", { channel: "D1", channel_type: "im", user: BOT, ts: "1.0", text: "x" }, BOT), null);
    assert.equal(parseIncoming("message", { channel: "D1", channel_type: "im", user: "U2", bot_id: "B1", ts: "1.0", text: "x" }, BOT), null);
    assert.equal(parseIncoming("message", { channel: "D1", channel_type: "im", subtype: "message_changed", user: "U1", ts: "1.0" }, BOT), null);
    assert.equal(parseIncoming("app_mention", { channel: "D1", channel_type: "im", user: "U1", ts: "1.0", text: "x" }, BOT), null);
    assert.equal(parseIncoming("message", { channel: "D1", channel_type: "im", subtype: "file_share", user: "U1", ts: "1.0", text: "see file" }, BOT)?.text, "see file");
  });

  it("strips only the bot's mention", () => {
    assert.equal(stripBotMention(`<@${BOT}>  ask <@U9|joe> about it`, BOT), "ask <@U9|joe> about it");
    assert.equal(stripBotMention("<@UX> hello", null), "hello");
  });

  it("RecentKeys answers a redelivered event once", () => {
    const keys = new RecentKeys(2);
    assert.equal(keys.add("a"), true);
    assert.equal(keys.add("a"), false);
    keys.add("b");
    keys.add("c"); // evicts "a"
    assert.equal(keys.add("a"), true);
  });
});

// ---------------------------------------------------------------------------
// Config, identity, permissions
// ---------------------------------------------------------------------------

describe("config and identity", () => {
  it("keeps the existing provider/model settings and reads the new ones", () => {
    const c = parseSlackConfig(JSON.stringify({ botToken: "xoxb", aiProviderId: "p1", model: "claude-x", defaultUserEmail: " Ops@Example.com ", approvers: "U1, <@U2|bob> nonsense" }));
    assert.deepEqual(c, { aiProviderId: "p1", model: "claude-x", defaultUserEmail: "ops@example.com", approverIds: ["U1", "U2"] });
    assert.deepEqual(parseSlackConfig("{broken"), { aiProviderId: undefined, model: undefined, defaultUserEmail: undefined, approverIds: [] });
    assert.deepEqual(parseSlackUserIds(["u3", "W4"]), ["U3", "W4"]);
  });

  it("runs unowned while sign-in is off, else as the matching account, else the fallback, else refuses", () => {
    assert.deepEqual(chooseAppUser({ authRequired: false, email: "a@x.com", emailUserId: "user-a", defaultUserId: null }), { ok: true, userId: null, via: "signed_out" });
    assert.deepEqual(chooseAppUser({ authRequired: true, email: "a@x.com", emailUserId: "user-a", defaultUserId: "ops" }), { ok: true, userId: "user-a", via: "email" });
    assert.deepEqual(chooseAppUser({ authRequired: true, email: "z@x.com", emailUserId: null, defaultUserId: "ops" }), { ok: true, userId: "ops", via: "default" });
    const refused = chooseAppUser({ authRequired: true, email: "z@x.com", emailUserId: null, defaultUserId: null });
    assert.equal(refused.ok, false);
    assert.match((refused as { message: string }).message, /z@x\.com/);
    assert.match((chooseAppUser({ authRequired: true, email: null, emailUserId: null, defaultUserId: null }) as { message: string }).message, /users:read\.email/);
  });

  it("lets the starter, the same app account or an approver decide; only the first two continue", () => {
    const owner = { slackUserId: "U1", appUserId: "acct-1" };
    assert.equal(canActInThread(owner, { slackUserId: "U1", appUserId: null }, "decide"), true);
    assert.equal(canActInThread(owner, { slackUserId: "U2", appUserId: "acct-1" }, "decide"), true);
    assert.equal(canActInThread(owner, { slackUserId: "U3", appUserId: "acct-3" }, "decide"), false);
    assert.equal(canActInThread(owner, { slackUserId: "U3", appUserId: "acct-3" }, "decide", ["U3"]), true);
    assert.equal(canActInThread(owner, { slackUserId: "U3", appUserId: "acct-3" }, "continue", ["U3"]), false);
  });

  it("doesn't treat 'no account' (sign-in off) as the same account", () => {
    const owner = { slackUserId: "U1", appUserId: null };
    assert.equal(canActInThread(owner, { slackUserId: "U2", appUserId: null }, "decide"), false);
    assert.equal(canActInThread(owner, { slackUserId: "U2", appUserId: null }, "continue"), false);
  });
});

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

describe("markdownToMrkdwn", () => {
  it("converts emphasis, headings, bullets and strikethrough", () => {
    const out = markdownToMrkdwn("## Created **3** tasks\n- one *quick* fix\n- ~~old~~ new\n\n**Note:** done", BASE);
    assert.equal(out, "*Created 3 tasks*\n• one _quick_ fix\n• ~old~ new\n\n*Note:* done");
  });

  it("makes task and download links absolute", () => {
    assert.equal(markdownToMrkdwn("See [the task](/tasks/abc123).", BASE), `See <${BASE}/tasks/abc123|the task>.`);
    assert.equal(markdownToMrkdwn("Open /tasks/abc123.", BASE), `Open <${BASE}/tasks/abc123|/tasks/abc123>.`);
    assert.equal(markdownToMrkdwn("[report.pdf](/api/v1/downloads/tok?x=1)", BASE), `<${BASE}/api/v1/downloads/tok?x=1|report.pdf>`);
    assert.equal(markdownToMrkdwn("[docs](https://example.org/a)", BASE), "<https://example.org/a|docs>");
  });

  it("escapes Slack's control characters but keeps code as code and quotes as quotes", () => {
    assert.equal(markdownToMrkdwn("a < b & c > d", BASE), "a &lt; b &amp; c &gt; d");
    assert.equal(markdownToMrkdwn("run `a && b` now", BASE), "run `a &amp;&amp; b` now");
    assert.equal(markdownToMrkdwn("```ts\nconst x = **y**;\n```", BASE), "```\nconst x = **y**;\n```");
    assert.equal(markdownToMrkdwn("> quoted **bit**", BASE), "> quoted *bit*");
  });

  it("turns tables into a code block", () => {
    const out = markdownToMrkdwn("| Task | Status |\n|---|---|\n| a | done |\n", BASE);
    assert.equal(out, "```\n| Task | Status |\n| a | done |\n```");
  });

  it("builds base URLs and absolute links", () => {
    assert.equal(appBaseUrl("tasks.example.com/"), "http://tasks.example.com");
    assert.equal(appBaseUrl("https://tasks.example.com"), "https://tasks.example.com");
    assert.equal(absoluteUrl("/tasks/1", BASE), `${BASE}/tasks/1`);
    assert.equal(absoluteUrl("mailto:a@b.c", BASE), "mailto:a@b.c");
  });

  it("splits long replies without breaking code blocks", () => {
    const code = "```\n" + Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") + "\n```";
    const pieces = splitMrkdwn(code, 500);
    assert.ok(pieces.length > 1);
    for (const p of pieces) {
      assert.ok(p.length <= 510, `piece of ${p.length}`);
      assert.equal((p.match(/```/g)?.length ?? 0) % 2, 0);
    }
    const msgs = replyMessages("x".repeat(10), BASE);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].blocks[0].text.text, "xxxxxxxxxx");
  });
});

// ---------------------------------------------------------------------------
// Cards and turn collection
// ---------------------------------------------------------------------------

const PENDING: CardAction = {
  id: "act1",
  toolName: "create_tasks",
  status: "pending",
  summary: { title: "Create 2 tasks and queue them to run", lines: ["Rename CLAUDE.md (api)", "Rename CLAUDE.md (web)"], destructive: false, count: 2 },
};

describe("confirmation cards", () => {
  it("shows the summary with Approve/Reject buttons carrying the conversation and action", () => {
    const card = confirmationCard(PENDING, "conv1", "U1", BASE);
    const text = JSON.stringify(card.blocks);
    assert.match(text, /Create 2 tasks and queue them to run/);
    assert.match(text, /Rename CLAUDE\.md \(web\)/);
    const actions = card.blocks.find((b) => b.type === "actions");
    assert.deepEqual(actions.elements.map((e: { action_id: string }) => e.action_id), [APPROVE_ACTION_ID, REJECT_ACTION_ID]);
    assert.deepEqual(decodeButtonValue(actions.elements[0].value), { conversationId: "conv1", actionId: "act1" });
    assert.equal(actions.elements[0].style, "primary");
    assert.equal(actions.elements[0].confirm, undefined);
  });

  it("asks again before a destructive approval", () => {
    const card = confirmationCard({ ...PENDING, toolName: "delete_task", summary: { title: "Delete a task", lines: [], destructive: true, count: 1 } }, "c", "U1", BASE);
    const approve = card.blocks.find((b) => b.type === "actions").elements[0];
    assert.equal(approve.style, "danger");
    assert.ok(approve.confirm);
  });

  it("replaces the buttons with the outcome", () => {
    const done = decidedCard({ ...PENDING, status: "failed", result: { error: "repo not found" } }, "U2", BASE);
    assert.equal(done.blocks.some((b) => b.type === "actions"), false);
    assert.match(JSON.stringify(done.blocks), /Approved by <@U2>, but it failed: repo not found/);
    assert.match(JSON.stringify(decidedCard({ ...PENDING, status: "rejected" }, "U1", BASE).blocks), /Rejected by <@U1>/);
  });

  it("rejects malformed button values", () => {
    assert.equal(decodeButtonValue("nope"), null);
    assert.equal(decodeButtonValue(JSON.stringify({ c: "x" })), null);
    assert.equal(decodeButtonValue(42), null);
  });
});

describe("TurnCollector", () => {
  it("joins the text around tool calls and collects confirmations, created tasks and errors", () => {
    const c = new TurnCollector();
    const events: AssistantEvent[] = [
      { type: "text", text: "Let me look." },
      { type: "tool_call", id: "t1", name: "list_tasks", input: {} },
      { type: "tool_result", id: "t1", name: "list_tasks", isError: false, result: { tasks: [{ id: "seen" }] } },
      { type: "tool_result", id: "t2", name: "create_tasks", isError: false, result: { task: { id: "new1", title: "A" } } },
      { type: "tool_result", id: "t3", name: "cancel_task", isError: false, result: { task: { id: "gone" } } },
      { type: "text", text: "Created " },
      { type: "text", text: "it." },
      { type: "confirmation_required", action: { ...PENDING, input: null, result: null, createdAt: "", decidedAt: null } as never },
      { type: "error", message: "boom" },
      { type: "done", conversationId: "c", stopReason: "end_turn" },
    ];
    for (const e of events) c.push(e);
    assert.equal(c.replyText(), "Let me look.\n\nCreated it.");
    assert.equal(c.confirmations.length, 1);
    assert.deepEqual([...c.taskIds], ["new1"]);
    assert.deepEqual(c.errors, ["boom"]);
  });
});

// ---------------------------------------------------------------------------
// The flow, with fakes
// ---------------------------------------------------------------------------

interface Posted {
  op: "post" | "update" | "ephemeral" | "react" | "unreact";
  channel: string;
  threadTs?: string;
  ts?: string;
  user?: string;
  text: string;
  message?: SlackMessagePayload;
}

function fakeWorld(opts: { users?: Record<string, AppUserChoice>; approvers?: string[]; script?: (text: string, conv: ConversationRow) => AssistantEvent[] } = {}) {
  const threads: ThreadRow[] = [];
  const conversations = new Map<string, ConversationRow & { turns: string[] }>();
  const actions = new Map<string, ActionRow & { conversationId: string }>();
  const posted: Posted[] = [];
  const decisions: { conversationId: string; actionId: string; decision: string; asUser: string | null }[] = [];
  const watched: string[] = [];
  const busy = new Set<string>();
  let n = 0;

  const deps: BridgeDeps = {
    slack: {
      async post(channel, threadTs, message) {
        posted.push({ op: "post", channel, threadTs, text: message.text, message });
        return `ts${++n}`;
      },
      async update(channel, ts, message) {
        posted.push({ op: "update", channel, ts, text: message.text, message });
      },
      async ephemeral(channel, user, threadTs, text) {
        posted.push({ op: "ephemeral", channel, user, threadTs, text });
      },
      async react(channel, ts, name) {
        posted.push({ op: "react", channel, ts, text: name });
      },
      async unreact(channel, ts, name) {
        posted.push({ op: "unreact", channel, ts, text: name });
      },
    },
    config: async () => ({ approverIds: opts.approvers ?? [] }),
    appUrl: async () => BASE,
    resolveUser: async (id) => opts.users?.[id] ?? { ok: true, userId: `acct-${id}`, via: "email" },
    findThread: async (c, t) => threads.find((r) => r.channelId === c && r.threadTs === t) ?? null,
    findThreadByConversation: async (id) => threads.find((r) => r.conversationId === id) ?? null,
    async startConversation(t) {
      const conv = { id: `conv${++n}`, generation: 0, createdByUserId: t.appUserId, turns: [] };
      conversations.set(conv.id, conv);
      const existing = threads.find((r) => r.channelId === t.channelId && r.threadTs === t.threadTs);
      if (existing) {
        existing.conversationId = conv.id;
        return existing;
      }
      const row = { id: `thread${++n}`, conversationId: conv.id, ...t };
      threads.push(row);
      return row;
    },
    loadConversation: async (id) => conversations.get(id) ?? null,
    isBusy: (id) => busy.has(id),
    async runTurn(conv, text, emit) {
      (conv as ConversationRow & { turns: string[] }).turns.push(text);
      for (const e of opts.script?.(text, conv) ?? [{ type: "text", text: `**ok**: ${text}` } as AssistantEvent]) {
        if (e.type === "confirmation_required") actions.set(e.action.id, { ...(e.action as unknown as ActionRow), generation: conv.generation, conversationId: conv.id });
        emit(e);
      }
      emit({ type: "done", conversationId: conv.id, stopReason: "end_turn" });
    },
    async decide(conv, actionId, decision, emit) {
      decisions.push({ conversationId: conv.id, actionId, decision, asUser: conv.createdByUserId });
      const a = actions.get(actionId)!;
      a.status = decision === "approve" ? "executed" : "rejected";
      a.result = decision === "approve" ? { results: [{ ok: true, task: { id: "task-9", title: "A" } }] } : null;
      emit({ type: "action_result", action: a as never });
      emit({ type: "text", text: decision === "approve" ? "Created [task 9](/tasks/task-9)." : "OK, nothing changed." });
      emit({ type: "done", conversationId: conv.id, stopReason: "end_turn" });
    },
    findAction: async (cid, aid) => {
      const a = actions.get(aid);
      return a && a.conversationId === cid ? a : null;
    },
    async watchTasks(_c, _t, ids) {
      watched.push(...ids);
    },
  };
  return { deps, threads, conversations, actions, posted, decisions, watched, busy };
}

const mention = (user: string, ts: string, text: string, threadTs?: string) =>
  parseIncoming("app_mention", { channel: "C1", user, ts, text: `<@${BOT}> ${text}`, ...(threadTs && { thread_ts: threadTs }) }, BOT)!;
const reply = (user: string, ts: string, text: string, threadTs: string) =>
  parseIncoming("message", { channel: "C1", channel_type: "channel", user, ts, text, thread_ts: threadTs }, BOT)!;

describe("handleMessage: message → conversation", () => {
  it("starts one conversation per thread, as the sender's account, and replies in the thread", async () => {
    const w = fakeWorld();
    assert.equal(await handleMessage(w.deps, mention("U1", "100.0", "list my tasks")), "answered");
    assert.equal(w.threads.length, 1);
    assert.deepEqual({ ...w.threads[0], id: "", conversationId: "" }, { id: "", conversationId: "", channelId: "C1", threadTs: "100.0", slackUserId: "U1", appUserId: "acct-U1" });
    const conv = w.conversations.get(w.threads[0].conversationId)!;
    assert.equal(conv.createdByUserId, "acct-U1");
    assert.deepEqual(conv.turns, ["list my tasks"]);
    // Thinking indicator, then the placeholder replaced by the reply (mrkdwn).
    assert.deepEqual(w.posted.map((p) => p.op), ["react", "post", "update", "unreact"]);
    assert.equal(w.posted[1].threadTs, "100.0");
    assert.equal(w.posted[2].message!.blocks[0].text.text, "*ok*: list my tasks");
  });

  it("keeps context on follow-ups: thread replies go to the same conversation", async () => {
    const w = fakeWorld();
    await handleMessage(w.deps, mention("U1", "100.0", "create a task"));
    assert.equal(await handleMessage(w.deps, reply("U1", "101.0", "on api please", "100.0")), "answered");
    assert.equal(await handleMessage(w.deps, mention("U1", "102.0", "and start it", "100.0")), "answered");
    assert.equal(w.threads.length, 1);
    assert.deepEqual(w.conversations.get(w.threads[0].conversationId)!.turns, ["create a task", "on api please", "and start it"]);
  });

  it("separate threads are separate conversations; unknown threads are ignored", async () => {
    const w = fakeWorld();
    await handleMessage(w.deps, mention("U1", "100.0", "a"));
    await handleMessage(w.deps, mention("U1", "200.0", "b"));
    assert.equal(new Set(w.threads.map((t) => t.conversationId)).size, 2);
    assert.equal(await handleMessage(w.deps, reply("U1", "301.0", "hello?", "300.0")), "ignored");
    assert.equal(w.threads.length, 2);
  });

  it("refuses follow-ups from someone else in the thread (they'd act as the starter)", async () => {
    const w = fakeWorld();
    await handleMessage(w.deps, mention("U1", "100.0", "a"));
    assert.equal(await handleMessage(w.deps, reply("U2", "101.0", "delete everything", "100.0")), "not_allowed");
    const note = w.posted.at(-1)!;
    assert.equal(note.op, "ephemeral");
    assert.equal(note.user, "U2");
    assert.deepEqual(w.conversations.get(w.threads[0].conversationId)!.turns, ["a"]);
  });

  it("refuses an unmatched Slack user with a readable message and starts nothing", async () => {
    const w = fakeWorld({ users: { U5: { ok: false, message: "No account for u5@x.com" } } });
    assert.equal(await handleMessage(w.deps, mention("U5", "100.0", "a")), "refused_user");
    assert.equal(w.threads.length, 0);
    assert.match(w.posted[0].text, /:warning: No account for u5@x\.com/);
  });

  it("says it's busy instead of interleaving two turns", async () => {
    const w = fakeWorld();
    await handleMessage(w.deps, mention("U1", "100.0", "a"));
    w.busy.add(w.threads[0].conversationId);
    assert.equal(await handleMessage(w.deps, reply("U1", "101.0", "b", "100.0")), "busy");
  });

  it("starts afresh when the thread's conversation was deleted in the app", async () => {
    const w = fakeWorld();
    await handleMessage(w.deps, mention("U1", "100.0", "a"));
    const first = w.threads[0].conversationId;
    w.conversations.delete(first);
    await handleMessage(w.deps, reply("U1", "101.0", "b", "100.0"));
    assert.notEqual(w.threads[0].conversationId, first);
    assert.equal(w.threads.length, 1);
  });

  it("posts errors in readable form and replaces the thinking message", async () => {
    const w = fakeWorld();
    w.deps.runTurn = async () => {
      throw new Error("The assistant needs an AI provider (Settings → AI). None is enabled.");
    };
    assert.equal(await handleMessage(w.deps, mention("U1", "100.0", "a")), "failed");
    const update = w.posted.find((p) => p.op === "update")!;
    assert.equal(update.text, ":warning: The assistant needs an AI provider (Settings → AI). None is enabled.");
    assert.equal(w.posted.at(-1)!.op, "unreact");
  });
});

describe("handleDecision: Approve / Reject buttons", () => {
  const confirmScript = (_text: string, conv: ConversationRow): AssistantEvent[] => [
    { type: "text", text: "I've prepared 2 tasks." },
    { type: "confirmation_required", action: { ...PENDING, id: `act-${conv.id}`, input: null, result: null, createdAt: "", decidedAt: null } as never },
  ];

  async function withCard(opts: Parameters<typeof fakeWorld>[0] = {}) {
    const w = fakeWorld({ script: confirmScript, ...opts });
    await handleMessage(w.deps, mention("U1", "100.0", "rename CLAUDE.md on all repos"));
    const card = w.posted.find((p) => p.op === "post" && p.message?.blocks.some((b) => b.type === "actions"))!;
    const button = card.message!.blocks.find((b) => b.type === "actions").elements[0];
    return { w, value: button.value as string, cardTs: "ts-card" };
  }

  it("posts the card with the same summary as the Chat page", async () => {
    const { w, value } = await withCard();
    const ids = decodeButtonValue(value)!;
    assert.equal(ids.conversationId, w.threads[0].conversationId);
    assert.ok(w.actions.has(ids.actionId));
  });

  it("approves through the assistant's decision flow as the conversation's account, then reports back", async () => {
    const { w, value, cardTs } = await withCard();
    assert.equal(await handleDecision(w.deps, { decision: "approve", value, clickerSlackUserId: "U1", channelId: "C1", messageTs: cardTs }), "decided");
    assert.deepEqual(w.decisions, [{ conversationId: w.threads[0].conversationId, actionId: decodeButtonValue(value)!.actionId, decision: "approve", asUser: "acct-U1" }]);
    const cardUpdates = w.posted.filter((p) => p.op === "update" && p.ts === cardTs);
    assert.match(JSON.stringify(cardUpdates[0].message!.blocks), /running/);
    assert.match(JSON.stringify(cardUpdates.at(-1)!.message!.blocks), /Approved by <@U1> and done/);
    assert.equal(cardUpdates.at(-1)!.message!.blocks.some((b) => b.type === "actions"), false);
    // The follow-up reply, with an absolute task link, and the created task watched.
    assert.ok(w.posted.some((p) => p.op === "update" && p.message?.blocks[0]?.text?.text === `Created <${BASE}/tasks/task-9|task 9>.`));
    assert.deepEqual(w.watched, ["task-9"]);
  });

  it("rejects through the same flow", async () => {
    const { w, value, cardTs } = await withCard();
    assert.equal(await handleDecision(w.deps, { decision: "reject", value, clickerSlackUserId: "U1", channelId: "C1", messageTs: cardTs }), "decided");
    assert.equal(w.decisions[0].decision, "reject");
    assert.match(JSON.stringify(w.posted.filter((p) => p.ts === cardTs).at(-1)!.message!.blocks), /Rejected by <@U1>/);
  });

  it("refuses a click from anyone but the requester, the same account or an approver", async () => {
    const { w, value, cardTs } = await withCard();
    assert.equal(await handleDecision(w.deps, { decision: "approve", value, clickerSlackUserId: "U2", channelId: "C1", messageTs: cardTs }), "not_allowed");
    assert.equal(w.decisions.length, 0);
    const note = w.posted.at(-1)!;
    assert.equal(note.op, "ephemeral");
    assert.equal(note.user, "U2");
    assert.match(note.text, /Only <@U1>/);
    assert.equal(w.posted.some((p) => p.ts === cardTs), false, "the card is left alone");
  });

  it("lets an approver or another Slack user on the same account decide", async () => {
    const { w, value, cardTs } = await withCard({ approvers: ["UADMIN"] });
    assert.equal(await handleDecision(w.deps, { decision: "approve", value, clickerSlackUserId: "UADMIN", channelId: "C1", messageTs: cardTs }), "decided");
    // Executes as the conversation's owner, not as the approver.
    assert.equal(w.decisions[0].asUser, "acct-U1");

    const same = await withCard({ users: { U1: { ok: true, userId: "shared", via: "email" }, U7: { ok: true, userId: "shared", via: "email" } } });
    assert.equal(await handleDecision(same.w.deps, { decision: "reject", value: same.value, clickerSlackUserId: "U7", channelId: "C1", messageTs: same.cardTs }), "decided");
  });

  it("doesn't decide twice (a double click, or decided in the app already)", async () => {
    const { w, value, cardTs } = await withCard();
    await handleDecision(w.deps, { decision: "approve", value, clickerSlackUserId: "U1", channelId: "C1", messageTs: cardTs });
    assert.equal(await handleDecision(w.deps, { decision: "approve", value, clickerSlackUserId: "U1", channelId: "C1", messageTs: cardTs }), "already_decided");
    assert.equal(w.decisions.length, 1);
    assert.match(w.posted.at(-1)!.text, /already executed/);
  });

  it("refuses a card from a cleared conversation and a malformed button", async () => {
    const { w, value, cardTs } = await withCard();
    w.conversations.get(w.threads[0].conversationId)!.generation = 1;
    assert.equal(await handleDecision(w.deps, { decision: "approve", value, clickerSlackUserId: "U1", channelId: "C1", messageTs: cardTs }), "stale");
    assert.equal(w.decisions.length, 0);
    assert.equal(await handleDecision(w.deps, { decision: "approve", value: "garbage", clickerSlackUserId: "U1", channelId: "C1", messageTs: cardTs }), "invalid");
  });
});

// Pending approvals in the assistant chat (src/lib/assistant-approvals.ts): the state each
// card shows, expiry, which actions are still pending, the sticky banner's show/hide logic,
// the send hint and the indicator outside the chat.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTION_EXPIRY_MS,
  actionExpiresAt,
  approvalState,
  approvalTimeLabel,
  chatApprovalsBadge,
  chatApprovalsSummary,
  isActionExpired,
  NO_CHAT_APPROVALS,
  pendingApprovals,
  pendingBanner,
  pendingHeading,
  pendingSendHint,
  actionsForTurn,
  approvalOutcome,
  bulkDecisionConfirm,
  type ApprovalActionLike,
} from "../assistant-approvals";
import { awaitingConfirmation } from "../assistant-chat-queue";
import type { ChatAction, ChatState } from "../assistant-chat";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const action = (over: Partial<ApprovalActionLike> = {}): ApprovalActionLike => ({
  id: "a1",
  toolName: "create_tasks",
  status: "pending",
  summary: { title: "Create 3 tasks", destructive: false, count: 3 },
  createdAt: minutesAgo(5),
  decidedAt: null,
  ...over,
});

test("approvalState maps stored statuses to the card's badge", () => {
  assert.equal(approvalState(action(), NOW), "pending");
  assert.equal(approvalState(action({ status: "running" }), NOW), "running");
  assert.equal(approvalState(action({ status: "executed" }), NOW), "approved");
  assert.equal(approvalState(action({ status: "executed", autoApproved: true }), NOW), "auto_approved");
  assert.equal(approvalState(action({ status: "rejected" }), NOW), "rejected");
  assert.equal(approvalState(action({ status: "failed" }), NOW), "failed");
  assert.equal(approvalState(action({ status: "something-new" }), NOW), "failed"); // never left hanging as pending
});

test("a pending action expires after ACTION_EXPIRY_MS; decided ones never do", () => {
  const old = new Date(NOW.getTime() - ACTION_EXPIRY_MS - 1000).toISOString();
  assert.equal(isActionExpired(action({ createdAt: old }), NOW), true);
  assert.equal(approvalState(action({ createdAt: old }), NOW), "expired");
  assert.equal(isActionExpired(action({ createdAt: old, status: "executed", decidedAt: old }), NOW), false);
  // Exactly at the boundary it's expired; a moment before, it isn't.
  const created = minutesAgo(0);
  assert.equal(isActionExpired(action({ createdAt: created }), new Date(Date.parse(created) + ACTION_EXPIRY_MS)), true);
  assert.equal(isActionExpired(action({ createdAt: created }), new Date(Date.parse(created) + ACTION_EXPIRY_MS - 1)), false);
  // The server's expiresAt wins over the derived one.
  assert.equal(isActionExpired(action({ expiresAt: minutesAgo(1) }), NOW), true);
  assert.equal(actionExpiresAt("2026-12-01T00:00:00.000Z"), "2026-12-08T00:00:00.000Z");
});

test("approvalTimeLabel says when it was requested, decided or expired", () => {
  assert.equal(approvalTimeLabel(action(), NOW), "Requested 5 min ago");
  assert.equal(approvalTimeLabel(action({ status: "executed", decidedAt: minutesAgo(2) }), NOW), "Approved 2 min ago");
  assert.equal(approvalTimeLabel(action({ status: "rejected", decidedAt: minutesAgo(120) }), NOW), "Rejected 2 hr ago");
  assert.equal(approvalTimeLabel(action({ status: "failed", decidedAt: minutesAgo(0) }), NOW), "Failed just now");
  const old = new Date(NOW.getTime() - ACTION_EXPIRY_MS - 2 * 86_400_000).toISOString();
  assert.equal(approvalTimeLabel(action({ createdAt: old }), NOW), "Expired 2 days ago");
});

test("pendingApprovals keeps unresolved, unexpired actions, oldest first", () => {
  const old = new Date(NOW.getTime() - ACTION_EXPIRY_MS - 1).toISOString();
  const list = [
    action({ id: "new", createdAt: minutesAgo(1) }),
    action({ id: "done", status: "executed", decidedAt: minutesAgo(1) }),
    action({ id: "expired", createdAt: old }),
    action({ id: "older", createdAt: minutesAgo(30) }),
    action({ id: "running", status: "running" }),
  ];
  assert.deepEqual(pendingApprovals(list, NOW).map((a) => a.id), ["older", "new"]);
});

test("the banner shows while anything is pending and hides once nothing is", () => {
  assert.equal(pendingBanner([], { now: NOW }), null);
  assert.equal(pendingBanner([action({ status: "executed" }), action({ id: "a2", status: "rejected" })], { now: NOW }), null);

  const two = [action({ id: "a1" }), action({ id: "a2", summary: { title: "Cancel a task", destructive: true, count: 1 }, createdAt: minutesAgo(1) })];
  const view = pendingBanner(two, { now: NOW })!;
  assert.ok(view);
  assert.equal(view.count, 2);
  assert.equal(view.heading, "2 actions waiting for approval");
  assert.deepEqual(view.items.map((i) => [i.id, i.title, i.destructive, i.approveLabel]), [
    ["a1", "Create 3 tasks", false, "Approve 3"],
    ["a2", "Cancel a task", true, "Approve"],
  ]);
  assert.equal(view.disabled, false);

  // Approving one: its row leaves at once, the rest are disabled until the decision finishes.
  const deciding = pendingBanner(two, { now: NOW, decidingId: "a1" });
  assert.equal(deciding?.count, 1);
  assert.equal(deciding?.heading, "1 action waiting for approval");
  assert.equal(deciding?.disabled, true);
  // The last one decided: gone.
  assert.equal(pendingBanner([two[0]], { now: NOW, decidingId: "a1" }), null);
  // A reply streaming: shown but disabled.
  assert.equal(pendingBanner(two, { now: NOW, busy: true })?.disabled, true);
  // While the conversation loads: hidden.
  assert.equal(pendingBanner(two, { now: NOW, loading: true }), null);
  // Expired actions don't keep the banner up.
  const old = new Date(NOW.getTime() - ACTION_EXPIRY_MS - 1).toISOString();
  assert.equal(pendingBanner([action({ createdAt: old })], { now: NOW }), null);
  // No summary: the tool name stands in.
  assert.equal(pendingBanner([action({ summary: null })], { now: NOW })?.items[0].title, "create_tasks");
});

test("the banner is derived from stored records alone (a reload shows the same thing)", () => {
  // What GET /api/assistant/conversations/[id] returns after a reload: only the actions.
  const stored = [action({ id: "x", createdAt: minutesAgo(60) }), action({ id: "y", status: "executed", decidedAt: minutesAgo(10) })];
  const before = pendingBanner(stored, { now: NOW });
  const after = pendingBanner(JSON.parse(JSON.stringify(stored)), { now: NOW });
  assert.deepEqual(after, before);
  assert.equal(after?.count, 1);
});

test("pendingSendHint only after sending past pending actions", () => {
  assert.equal(pendingSendHint(0, true), null);
  assert.equal(pendingSendHint(2, false), null);
  assert.match(pendingSendHint(1, true)!, /An action above is still waiting/);
  assert.match(pendingSendHint(3, true)!, /3 actions above are still waiting/);
});

test("pendingHeading pluralises", () => {
  assert.equal(pendingHeading(1), "1 action waiting for approval");
  assert.equal(pendingHeading(4), "4 actions waiting for approval");
});

test("outside the chat: summary and the Assistant nav badge", () => {
  assert.deepEqual(chatApprovalsSummary([]), NO_CHAT_APPROVALS);
  assert.deepEqual(chatApprovalsSummary([{ conversationId: "c 1" }, { conversationId: "c2" }]), { count: 2, href: "/chat?c=c%201" });

  const summary = { count: 2, href: "/chat?c=c1" };
  assert.deepEqual(chatApprovalsBadge(summary, "inbox"), { count: 2, label: "2 actions waiting for approval" });
  assert.equal(chatApprovalsBadge(summary, "chat"), null); // the banner covers it there
  assert.equal(chatApprovalsBadge(NO_CHAT_APPROVALS, "inbox"), null);
  assert.equal(chatApprovalsBadge(undefined, null), null); // an older server without the field
});

test("the message queue isn't held by an expired action", () => {
  const old = new Date(Date.now() - ACTION_EXPIRY_MS - 1000).toISOString();
  const pending: ChatAction = { id: "a1", toolName: "create_tasks", status: "pending", summary: null, input: {}, result: null, createdAt: old, decidedAt: null };
  const state: ChatState = {
    messages: [{ key: "m1", role: "assistant", text: "", parts: [{ type: "tool", call: { id: "t1", name: "create_tasks", input: {}, status: "done", result: { isError: false, tasks: [], awaitingActionId: "a1" } } }] }],
    actions: [pending],
  };
  assert.equal(awaitingConfirmation(state), null);
  assert.equal(awaitingConfirmation({ ...state, actions: [{ ...pending, createdAt: new Date().toISOString() }] })?.id, "a1");
});

test("the pending bar: count, Review target and Approve all / Reject all only with several", () => {
  const five = Array.from({ length: 5 }, (_, i) => action({
    id: `d${i}`,
    toolName: "delete_task",
    summary: { title: `Delete task ${i}`, destructive: true, count: 1 },
    createdAt: minutesAgo(10 - i),
  }));
  const view = pendingBanner(five, { now: NOW })!;
  assert.equal(view.count, 5);
  assert.equal(view.heading, "5 actions waiting for approval");
  assert.equal(view.firstId, "d0"); // the oldest: where Review scrolls
  assert.equal(view.bulk, true);
  assert.equal(pendingBanner([five[0]], { now: NOW })!.bulk, false);
  // Approve all in flight: every row it covers leaves the bar, which is then hidden.
  assert.equal(pendingBanner(five, { now: NOW, decidingIds: five.map((a) => a.id) }), null);
  const some = pendingBanner(five, { now: NOW, decidingIds: ["d0", "d1"] })!;
  assert.equal(some.count, 3);
  assert.equal(some.firstId, "d2");
  assert.equal(some.disabled, true);
});

test("bulk decisions are confirmed with a list of what will happen", () => {
  const items = [{ title: "Delete task A", destructive: true }, { title: "Create 3 tasks", destructive: false }];
  const approve = bulkDecisionConfirm(items, "approve");
  assert.match(approve.heading, /^Approve all 2 actions\? Some can't be undone\./);
  assert.deepEqual(approve.lines, ["Will run (can't be undone): Delete task A", "Will run: Create 3 tasks"]);
  assert.equal(approve.confirmLabel, "Approve 2");
  assert.equal(approve.destructive, true);
  const reject = bulkDecisionConfirm(items, "reject");
  assert.match(reject.heading, /Reject all 2 actions\? Nothing will be changed\./);
  assert.deepEqual(reject.lines, ["Won't run: Delete task A", "Won't run: Create 3 tasks"]);
  assert.equal(reject.destructive, false);
});

test("actionsForTurn: a turn's actions in tool-call order, once each, known ones only", () => {
  const acts = [action({ id: "x" }), action({ id: "y" }), action({ id: "z" })];
  assert.deepEqual(actionsForTurn(["z", null, "x", undefined, "x", "gone"], acts).map((a) => a.id), ["z", "x"]);
  assert.deepEqual(actionsForTurn([], acts), []);
});

test("approvalOutcome: the result a decided card shows in place", () => {
  const created = { created: 3, failed: 0, results: [0, 1, 2].map((i) => ({ index: i, ok: true, task: { id: `t${i}`, title: `T${i}` } })) };
  assert.equal(approvalOutcome({ ...action({ status: "executed" }), result: created }, NOW).label, "Approved · 3 tasks created");
  assert.equal(approvalOutcome({ ...action({ status: "executed", autoApproved: true }), result: created }, NOW).label, "Auto-approved · 3 tasks created");
  assert.equal(approvalOutcome({ ...action({ status: "executed", toolName: "delete_task" }), result: { ok: true } }, NOW).label, "Approved · deleted");
  assert.equal(approvalOutcome({ ...action({ status: "executed", toolName: "cancel_task" }), result: { task: { id: "t1", title: "X" } } }, NOW).label, "Approved · 1 task cancelled");
  assert.deepEqual(approvalOutcome(action({ status: "rejected" }), NOW), { label: "Rejected · nothing was changed", detail: null });
  assert.deepEqual(approvalOutcome({ ...action({ status: "failed", toolName: "delete_task" }), result: { error: "No task found with id 't9'" } }, NOW), { label: "Failed", detail: "No task found with id 't9'" });
  assert.equal(approvalOutcome(action(), NOW).label, "Waiting for your approval");
});

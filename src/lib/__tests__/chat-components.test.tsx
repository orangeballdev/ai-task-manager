// Chat UI components (src/components/chat/*) rendered to HTML with react-dom/server: what
// a conversation, its tool activity, created-task links, confirmation cards, attachments,
// the composer and the sidebar show for a given state. No browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatMessageList, AttachmentChip, ToolCallRow } from "@/components/chat/ChatMessages";
import { ConfirmationCard } from "@/components/chat/ConfirmationCard";
import { ChatComposer, canSend, type ComposerAttachment } from "@/components/chat/ChatComposer";
import { ChatSidebar } from "@/components/chat/ChatSidebar";
import { TaskLinks } from "@/components/chat/TaskLinks";
import { ChatQueue } from "@/components/chat/ChatQueue";
import type { QueuedMessage } from "@/lib/assistant-chat-queue";
import { applyEvent, startTurn, type ChatAction, type ChatState } from "@/lib/assistant-chat";

const noop = () => {};

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

const pendingAction = (over: Partial<ChatAction> = {}): ChatAction => ({
  id: "act1",
  toolName: "create_tasks",
  status: "pending",
  summary: { title: "Create 3 tasks in the backlog", lines: ["Rename CLAUDE.md (api) — api", "Rename CLAUDE.md (web) — web", "Rename CLAUDE.md (infra) — infra"], destructive: false, count: 3 },
  input: {},
  result: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  decidedAt: null,
  ...over,
});

test("a conversation renders user bubbles with files, markdown replies and tool rows", () => {
  let s: ChatState = { messages: [], actions: [] };
  s = startTurn(s, { text: "Turn this plan into tasks", attachments: [{ id: "att1", name: "plan.md", mimeType: "text/plain", size: 2048 }] });
  s = applyEvent(s, { type: "text", text: "Here's the **plan**:\n\n- one\n- two" });
  s = applyEvent(s, { type: "tool_call", id: "tu1", name: "create_tasks", input: { tasks: [{ description: "one" }] } });
  s = applyEvent(s, {
    type: "tool_result",
    id: "tu1",
    name: "create_tasks",
    isError: false,
    result: { created: 1, failed: 0, results: [{ index: 0, ok: true, task: { id: "task123", title: "Step one", status: "pending" } }] },
  });
  s = applyEvent(s, { type: "done", conversationId: "conv1", stopReason: "end_turn" });

  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={s.actions} conversationId="conv1" />);
  assert.equal(count(html, 'data-testid="message-user"'), 1);
  assert.equal(count(html, 'data-testid="message-assistant"'), 1);
  assert.match(html, /Turn this plan into tasks/);
  // The attached file links to its download, scoped to the conversation.
  assert.match(html, /href="\/api\/assistant\/conversations\/conv1\/attachments\/att1"/);
  assert.match(html, /plan\.md/);
  // Markdown is rendered, not shown raw.
  assert.match(html, /<strong[^>]*>plan<\/strong>/);
  assert.match(html, /<li[^>]*>one<\/li>/);
  // The tool row and the created task's link.
  assert.match(html, /data-tool="create_tasks"/);
  assert.match(html, /Created 1 task/);
  assert.match(html, /href="\/tasks\/task123"/);
  assert.match(html, /Step one/);
  // Not streaming any more: no "Thinking…".
  assert.doesNotMatch(html, /Thinking…/);
});

test("a streaming turn shows the thinking indicator until text arrives", () => {
  const s = startTurn({ messages: [], actions: [] }, { text: "hi" });
  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={[]} conversationId="c" />);
  assert.match(html, /Thinking…/);
});

test("a turn error is shown as an alert", () => {
  let s = startTurn({ messages: [], actions: [] }, { text: "hi" });
  s = applyEvent(s, { type: "error", message: "The assistant needs an Anthropic API connection (Settings → AI). None is enabled." });
  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={[]} conversationId="c" />);
  assert.match(html, /role="alert"/);
  assert.match(html, /Anthropic API connection/);
});

test("a pending bulk action shows its confirmation card inline, under the tool call", () => {
  let s = startTurn({ messages: [], actions: [] }, { text: "rename on all repos" });
  s = applyEvent(s, { type: "tool_call", id: "tu1", name: "create_tasks", input: {} });
  s = applyEvent(s, { type: "tool_result", id: "tu1", name: "create_tasks", isError: false, result: { status: "awaiting_confirmation", actionId: "act1" } });
  s = applyEvent(s, { type: "confirmation_required", action: pendingAction() });
  s = applyEvent(s, { type: "done", conversationId: "c", stopReason: "end_turn" });
  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={s.actions} conversationId="c" onDecide={noop} />);
  assert.equal(count(html, 'data-testid="confirmation-card"'), 1);
  assert.match(html, /data-status="pending"/);
  assert.match(html, /Create 3 tasks in the backlog/);
  assert.match(html, /Rename CLAUDE\.md \(infra\) — infra/);
  assert.match(html, /Approve 3/);
  assert.match(html, />Reject</);
  assert.match(html, /Prepared tasks for your approval/);
});

test("a pending action with no visible tool row still gets a card", () => {
  const html = renderToStaticMarkup(<ChatMessageList messages={[]} actions={[pendingAction()]} conversationId="c" />);
  assert.equal(count(html, 'data-testid="confirmation-card"'), 1);
});

test("confirmation card states: destructive, executed with links, failed, rejected", () => {
  const destructive = renderToStaticMarkup(
    <ConfirmationCard action={pendingAction({ toolName: "cancel_task", summary: { title: "Cancel a task", lines: ["Task t1"], destructive: true, count: 1 } })} />,
  );
  assert.match(destructive, /can&#x27;t be undone/);
  assert.match(destructive, /border-red-500/);

  const executed = renderToStaticMarkup(
    <ConfirmationCard
      action={pendingAction({
        status: "executed",
        result: {
          created: 2,
          failed: 1,
          results: [
            { index: 0, ok: true, task: { id: "t1", title: "Rename (api)" } },
            { index: 1, ok: true, task: { id: "t2", title: "Rename (web)" } },
            { index: 2, ok: false, error: "Workload 'video' is disabled" },
          ],
        },
      })}
    />,
  );
  assert.match(executed, /Approved/);
  assert.match(executed, /href="\/tasks\/t1"/);
  assert.match(executed, /href="\/tasks\/t2"/);
  assert.match(executed, /Task 3: Workload &#x27;video&#x27; is disabled/);
  assert.doesNotMatch(executed, />Reject</); // decided: no buttons

  const rejected = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ status: "rejected" })} />);
  assert.match(rejected, /nothing was changed/);

  const failed = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ status: "failed", result: { error: "boom" } })} />);
  assert.match(failed, /Failed/);
  assert.match(failed, /boom/);
});

test("confirmation buttons are disabled while deciding", () => {
  const html = renderToStaticMarkup(<ConfirmationCard action={pendingAction()} deciding onDecide={noop} />);
  assert.equal(count(html, " disabled=\"\""), 2);
});

test("a failed tool call shows its error", () => {
  const html = renderToStaticMarkup(
    <ToolCallRow call={{ id: "tu1", name: "start_task", input: { id: "nope" }, status: "error", result: { isError: true, error: "No task found with id 'nope'", tasks: [] } }} />,
  );
  assert.match(html, /Starting a task failed/);
  assert.match(html, /No task found with id &#x27;nope&#x27;/);
});

test("TaskLinks collapses long lists", () => {
  const tasks = Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, title: `Task ${i}` }));
  const html = renderToStaticMarkup(<TaskLinks tasks={tasks} />);
  assert.equal(count(html, 'data-testid="task-link"'), 9);
  assert.match(html, /Show 3 more/);
});

test("attachment chips show upload state", () => {
  const uploading = renderToStaticMarkup(<AttachmentChip attachment={{ name: "a.pdf", mimeType: "application/pdf", size: 10 }} status="uploading" onRemove={noop} />);
  assert.match(uploading, /Uploading…/);
  assert.match(uploading, /aria-label="Remove a\.pdf"/);
  const failed = renderToStaticMarkup(<AttachmentChip attachment={{ name: "a.exe", mimeType: "x", size: 10 }} status="error" error="a.exe: this file type can't be attached." />);
  assert.match(failed, /this file type can&#x27;t be attached/);
  const ready = renderToStaticMarkup(<AttachmentChip attachment={{ name: "notes.md", mimeType: "text/plain", size: 2048 }} status="ready" />);
  assert.match(ready, /MD · 2\.0 KB/);
});

test("composer: attachments above the box, send enabled only when there's something ready", () => {
  const files: ComposerAttachment[] = [
    { localId: "1", name: "notes.md", size: 10, mimeType: "text/plain", status: "ready", attachmentId: "a1" },
    { localId: "2", name: "big.png", size: 10, mimeType: "image/png", status: "uploading" },
  ];
  const html = renderToStaticMarkup(
    <ChatComposer value="hi" onChange={noop} attachments={files} onAttachFiles={noop} onRemoveAttachment={noop} onSend={noop} />,
  );
  assert.equal(count(html, 'data-testid="attachment-chip"'), 2);
  assert.match(html, /aria-label="Attach files"/);
  assert.match(html, /accept="[^"]*\.pdf[^"]*"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="Send message"/);

  assert.equal(canSend("hi", files), false); // still uploading
  assert.equal(canSend("", [files[0]]), true); // a file alone is enough
  assert.equal(canSend("  ", []), false);
  assert.equal(canSend("", [{ ...files[0], status: "error" }]), false);

  const busy = renderToStaticMarkup(<ChatComposer value="" onChange={noop} attachments={[]} onAttachFiles={noop} onRemoveAttachment={noop} onSend={noop} busy />);
  assert.match(busy, /aria-label="Stop"/);
  assert.doesNotMatch(busy, /aria-label="Send message"/);
  assert.doesNotMatch(busy, /aria-label="Queue message"/); // nothing typed yet
});

test("composer while busy: the box stays usable and a draft can be queued next to Stop", () => {
  const html = renderToStaticMarkup(
    <ChatComposer value="and then the docs" onChange={noop} attachments={[]} onAttachFiles={noop} onRemoveAttachment={noop} onSend={noop} busy />,
  );
  assert.match(html, /aria-label="Stop"/);
  assert.match(html, /aria-label="Queue message"/);
  assert.doesNotMatch(html, /<textarea[^>]*disabled/);
});

const queued: QueuedMessage[] = [
  { id: "q1", text: "Now do the same for web", attachments: [] },
  { id: "q2", text: "", attachments: [{ id: "att9", name: "notes.md", mimeType: "text/plain", size: 2048 }] },
];

test("queued messages show greyed out with a Queued tag, edit and remove", () => {
  const html = renderToStaticMarkup(<ChatQueue queue={queued} status={{ kind: "busy" }} onEdit={noop} onRemove={noop} />);
  assert.equal(count(html, 'data-testid="message-queued"'), 2);
  assert.equal(count(html, ">Queued<"), 2);
  assert.match(html, /Now do the same for web/);
  assert.match(html, /text-foreground\/60/); // greyed out
  assert.match(html, /notes\.md/);
  assert.equal(count(html, 'aria-label="Edit queued message"'), 2);
  assert.equal(count(html, 'aria-label="Remove queued message"'), 2);
  assert.doesNotMatch(html, /role="status"/); // just waiting for the reply: no note

  assert.equal(renderToStaticMarkup(<ChatQueue queue={[]} status={{ kind: "empty" }} onEdit={noop} onRemove={noop} />), "");
});

test("a queued message in edit mode shows its text in a box with Save / Cancel", () => {
  const html = renderToStaticMarkup(<ChatQueue queue={queued} status={{ kind: "busy" }} onEdit={noop} onRemove={noop} editingId="q1" />);
  assert.match(html, /<textarea[^>]*aria-label="Edit queued message"[^>]*>Now do the same for web<\/textarea>/);
  assert.match(html, />Save</);
  assert.match(html, />Cancel</);
  // Only the other one still has its tag.
  assert.equal(count(html, ">Queued<"), 1);
});

test("the queue explains a hold for approval (with Send anyway) and a pause after an error (with Resume)", () => {
  const held = renderToStaticMarkup(
    <ChatQueue queue={queued} status={{ kind: "confirmation", action: pendingAction() }} onEdit={noop} onRemove={noop} onSendAnyway={noop} onResume={noop} />,
  );
  assert.match(held, /data-queue-status="confirmation"/);
  assert.match(held, /Your 2 queued messages wait until you approve or reject/);
  assert.match(held, />Send anyway</);
  assert.doesNotMatch(held, /Resume queue/);

  const paused = renderToStaticMarkup(
    <ChatQueue queue={queued} status={{ kind: "paused", reason: "The last reply failed: Overloaded" }} onEdit={noop} onRemove={noop} onSendAnyway={noop} onResume={noop} />,
  );
  assert.match(paused, /data-queue-status="paused"/);
  assert.match(paused, /The last reply failed: Overloaded/);
  assert.match(paused, /Resume queue/);
  assert.doesNotMatch(paused, /Send anyway/);
});

test("sidebar groups conversations and marks the active one and pending approvals", () => {
  const now = new Date("2026-12-18T15:00:00");
  const conversations = [
    { id: "c1", title: "Rename CLAUDE.md everywhere", model: null, pendingActions: 1, createdAt: "", updatedAt: new Date("2026-12-18T14:00:00").toISOString() },
    { id: "c2", title: "Why did the deploy fail?", model: null, pendingActions: 0, createdAt: "", updatedAt: new Date("2026-12-10T10:00:00").toISOString() },
  ];
  const html = renderToStaticMarkup(
    <ChatSidebar conversations={conversations} activeId="c1" onSelect={noop} onNew={noop} onRename={noop} onDelete={noop} now={now} />,
  );
  assert.match(html, /New chat/);
  assert.match(html, />Today</);
  assert.match(html, />Previous 30 days</);
  assert.equal(count(html, 'data-testid="conversation-row"'), 2);
  assert.match(html, /aria-current="page"[^>]*>Rename CLAUDE\.md everywhere/);
  assert.match(html, /1 action\(s\) waiting for your approval/);

  const empty = renderToStaticMarkup(<ChatSidebar conversations={[]} activeId={null} onSelect={noop} onNew={noop} onRename={noop} onDelete={noop} />);
  assert.match(empty, /No conversations yet/);
});

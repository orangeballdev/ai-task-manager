// Chat UI components (src/components/chat/*) rendered to HTML with react-dom/server: what
// a conversation, its tool activity, created-task links, confirmation cards, attachments,
// the composer and the sidebar show for a given state. No browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatMessageList, AttachmentChip, ToolCallRow } from "@/components/chat/ChatMessages";
import { ConfirmationCard, ConfirmationGroup } from "@/components/chat/ConfirmationCard";
import { ChatComposer, canSend, composerFiles, type ComposerAttachment } from "@/components/chat/ChatComposer";
import { ChatModelPicker, chatPickerLabels, type ChatModelOptions } from "@/components/chat/ChatModelPicker";
import { ChatSidebar } from "@/components/chat/ChatSidebar";
import { TaskLinks } from "@/components/chat/TaskLinks";
import { AssistantMark } from "@/components/chat/AssistantMark";
import { ChatQueue } from "@/components/chat/ChatQueue";
import { PendingApprovalsBar, PendingSendHint } from "@/components/chat/PendingApprovalsBanner";
import { pendingBanner, pendingSendHint } from "@/lib/assistant-approvals";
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
  // Relative to now, so a pending card never reads as expired (assistant-approvals.ts) whenever the suite runs.
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  decidedAt: null,
  ...over,
});
/** A fixed proposal time for tests that pass their own `now`. */
const T0 = "2026-12-18T10:00:00.000Z";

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
  // The indicator is the app's own mark.
  assert.match(html, /data-testid="assistant-mark"/);
});

test("the assistant's mark is the app logo's glyph in the theme's brand colour", () => {
  const html = renderToStaticMarkup(<AssistantMark className="size-7" />);
  assert.match(html, /lucide-bot/);
  assert.match(html, /size-7[^"]*text-brand/);
  assert.match(html, /aria-hidden="true"/);
});

test("the chat's own UI names no provider", () => {
  // Sources, minus comments and imports. ChatModelPicker is left out: it names real providers.
  for (const file of ["ChatApp", "ChatComposer", "ChatMessages", "ChatSidebar", "ChatQueue", "ConfirmationCard", "PendingApprovalsBanner", "TaskLinks", "AssistantMark"]) {
    const lines = readFileSync(join(process.cwd(), "src/components/chat", `${file}.tsx`), "utf8").split("\n");
    for (const line of lines) {
      if (/^\s*(\/\/|\/?\*|import )/.test(line)) continue;
      assert.doesNotMatch(line, /claude|anthropic|chatgpt|openai|gemini|#d97757|#c96442|#b85a3b/i, `${file}: ${line.trim()}`);
    }
  }
});

test("a turn error is shown as an alert", () => {
  let s = startTurn({ messages: [], actions: [] }, { text: "hi" });
  s = applyEvent(s, { type: "error", message: "The assistant needs an Anthropic API connection (Settings → AI). None is enabled." });
  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={[]} conversationId="c" />);
  assert.match(html, /role="alert"/);
  assert.match(html, /Anthropic API connection/);
});

test("a pending bulk action shows its confirmation card after the turn's text", () => {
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
  // A distinct card with a clear heading and labelled buttons.
  assert.match(html, /Needs your approval/);
  assert.match(html, /aria-label="Approve: Create 3 tasks in the backlog"/);
  assert.match(html, /aria-label="Reject: Create 3 tasks in the backlog"/);
});

test("the card comes after the assistant's reply text, not above it", () => {
  let s = startTurn({ messages: [], actions: [] }, { text: "delete the old ones" });
  s = applyEvent(s, { type: "tool_call", id: "tu1", name: "delete_task", input: { id: "t1" } });
  s = applyEvent(s, { type: "tool_result", id: "tu1", name: "delete_task", isError: false, result: { status: "awaiting_confirmation", actionId: "act1" } });
  s = applyEvent(s, { type: "confirmation_required", action: pendingAction({ toolName: "delete_task", summary: { title: "Delete task: Old", lines: ["Task t1 — Old"], destructive: true, count: 1 } }) });
  s = applyEvent(s, { type: "text", text: "I've prepared the deletion — a long explanation follows here." });
  s = applyEvent(s, { type: "done", conversationId: "c", stopReason: "end_turn" });
  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={s.actions} conversationId="c" onDecide={noop} />);
  assert.ok(html.indexOf("a long explanation follows") < html.indexOf('data-testid="confirmation-card"'));
});

test("several actions from one turn render as one grouped card with per-item and all-at-once buttons", () => {
  let s = startTurn({ messages: [], actions: [] }, { text: "delete these five" });
  for (let i = 0; i < 5; i++) {
    s = applyEvent(s, { type: "tool_call", id: `tu${i}`, name: "delete_task", input: { id: `t${i}` } });
    s = applyEvent(s, { type: "tool_result", id: `tu${i}`, name: "delete_task", isError: false, result: { status: "awaiting_confirmation", actionId: `d${i}` } });
    s = applyEvent(s, {
      type: "confirmation_required",
      action: pendingAction({ id: `d${i}`, toolName: "delete_task", summary: { title: `Delete task: T${i}`, lines: [`Task t${i}`], destructive: true, count: 1 } }),
    });
  }
  s = applyEvent(s, { type: "text", text: "Approve them when ready." });
  s = applyEvent(s, { type: "done", conversationId: "c", stopReason: "end_turn" });
  const html = renderToStaticMarkup(<ChatMessageList messages={s.messages} actions={s.actions} conversationId="c" onDecide={noop} onDecideAll={noop} />);
  assert.equal(count(html, 'data-testid="confirmation-group"'), 1);
  assert.equal(count(html, 'data-testid="confirmation-card"'), 0);
  assert.equal(count(html, 'data-testid="confirmation-group-item"'), 5);
  assert.match(html, /Needs your approval · 5 of 5 actions/);
  assert.equal(count(html, ">Approve delete<"), 5);
  assert.match(html, /Approve all \(5\)/);
  assert.match(html, /Reject all/);
  // Each row keeps its card id, so the bar's Review lands on it.
  assert.match(html, /id="approval-d0"/);
  assert.ok(html.indexOf("Approve them when ready") < html.indexOf('data-testid="confirmation-group"'));
});

test("a group shows each decided item's result in place, without its buttons", () => {
  const acts = [
    pendingAction({ id: "g1", status: "executed", decidedAt: new Date().toISOString(), result: { created: 3, failed: 0, results: [] } }),
    pendingAction({ id: "g2", status: "rejected", decidedAt: new Date().toISOString() }),
    pendingAction({ id: "g3" }),
  ];
  const html = renderToStaticMarkup(<ConfirmationGroup actions={acts} onDecide={noop} onDecideAll={noop} />);
  assert.match(html, /Approved · 3 tasks created/);
  assert.match(html, /Rejected · nothing was changed/);
  assert.match(html, /Needs your approval · 1 of 3 actions/);
  assert.equal(count(html, 'aria-label="Approve: '), 1); // only the pending one
  assert.doesNotMatch(html, /Approve all/); // one left: no "all"
  const done = renderToStaticMarkup(<ConfirmationGroup actions={acts.slice(0, 2)} onDecide={noop} />);
  assert.match(done, /2 actions · all decided/);
  assert.doesNotMatch(done, /aria-label="Approve: /);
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
  assert.match(destructive, /border-status-bad/);
  assert.match(destructive, /Will delete \/ change — can&#x27;t be undone/);
  assert.match(destructive, /Task t1/);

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
  assert.match(executed, /Approved · 2 tasks created/); // the result in place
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

test("composer paste: a clipboard screenshot becomes a named image file; plain text is left to the browser", () => {
  const at = new Date(2026, 11, 21, 9, 5, 7);
  const shot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });
  // Chrome/Edge: in `files`. Safari/Firefox from some apps: only as a `kind: "file"` item.
  const viaFiles = composerFiles({ files: [shot], getData: () => "" }, "paste", at);
  const viaItems = composerFiles({ files: [], items: [{ kind: "file", type: "image/png", getAsFile: () => shot }], getData: () => "" }, "paste", at);
  for (const out of [viaFiles, viaItems]) {
    assert.equal(out.length, 1);
    assert.ok(out[0] instanceof File);
    assert.equal(out[0].name, "screenshot-2026-12-21-090507.png");
    assert.equal(out[0].type, "image/png");
    assert.equal(out[0].size, shot.size);
  }
  // Plain text (and text with a bundled rendering of it) pastes as text, as before.
  assert.deepEqual(composerFiles({ files: [], items: [{ kind: "string", type: "text/plain", getAsFile: () => null }], getData: () => "hello" }, "paste"), []);
  assert.deepEqual(composerFiles({ files: [shot], getData: () => "hello" }, "paste"), []);
  // A drop takes its files even when the drag also carries text; real names are kept.
  const dropped = new File(["x"], "mockup.png", { type: "image/png" });
  const drop = composerFiles({ files: [dropped], getData: () => "https://example.com/mockup.png" }, "drop", at);
  assert.equal(drop.length, 1);
  assert.equal(drop[0], dropped);
});

test("composer: an uploaded image shows its thumbnail with a remove button; uploading and failed ones don't", () => {
  const files: ComposerAttachment[] = [
    { localId: "1", name: "screenshot.png", size: 10, mimeType: "image/png", status: "ready", attachmentId: "a1", previewUrl: "/api/assistant/conversations/c1/attachments/a1" },
    { localId: "2", name: "next.png", size: 10, mimeType: "image/png", status: "uploading" },
    { localId: "3", name: "huge.png", size: 10, mimeType: "image/png", status: "error", error: "huge.png is 7.0 MB; Images can be at most 5.0 MB." },
  ];
  const html = renderToStaticMarkup(
    <ChatComposer value="" onChange={noop} attachments={files} onAttachFiles={noop} onRemoveAttachment={noop} onSend={noop} />,
  );
  assert.equal(count(html, 'data-testid="attachment-thumb"'), 1);
  assert.match(html, /<img src="\/api\/assistant\/conversations\/c1\/attachments\/a1"/);
  assert.match(html, /aria-label="Remove screenshot\.png"/);
  assert.match(html, /Images can be at most 5\.0 MB/);
  // A sent image in the conversation shows its thumbnail from its link.
  const sent = renderToStaticMarkup(<AttachmentChip attachment={{ name: "shot.png", mimeType: "image/png", size: 10 }} href="/x/shot" />);
  assert.match(sent, /<img src="\/x\/shot"/);
  const text = renderToStaticMarkup(<AttachmentChip attachment={{ name: "plan.md", mimeType: "text/plain", size: 10 }} href="/x/plan" />);
  assert.doesNotMatch(text, /<img/);
});

test("composer while busy: the box stays usable and a draft can be queued next to Stop", () => {
  const html = renderToStaticMarkup(
    <ChatComposer value="and then the docs" onChange={noop} attachments={[]} onAttachFiles={noop} onRemoveAttachment={noop} onSend={noop} busy />,
  );
  assert.match(html, /aria-label="Stop"/);
  assert.match(html, /aria-label="Queue message"/);
  // The attribute, not the `disabled:` style variant in the class list.
  assert.doesNotMatch(html, /<textarea[^>]*\sdisabled(=|\s|>)/);
});

const LONG_PROVIDER = "Personal Anthropic API key for the marketing team (EU region)";
const LONG_MODEL = "claude-opus-5-5-20261201-custom-deployment-eu-west";
const pickerOptions: ChatModelOptions = {
  providers: [{ id: "p1", name: LONG_PROVIDER, type: "api", isEnabled: true }],
  effective: { id: "p1", name: LONG_PROVIDER, type: "api" },
  models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
  defaultModel: "claude-opus-5-5",
};

test("picker labels: the full text is kept, the 'Auto · ' / 'Default · ' prefix is separable", () => {
  const auto = chatPickerLabels(pickerOptions, "", "");
  assert.deepEqual(auto.provider, { prefix: "Auto · ", main: LONG_PROVIDER, full: `Auto · ${LONG_PROVIDER}` });
  assert.deepEqual(auto.model, { prefix: "Default · ", main: "Claude Opus 5.5", full: "Default · Claude Opus 5.5" });
  const chosen = chatPickerLabels(pickerOptions, "p1", LONG_MODEL);
  assert.equal(chosen.provider.full, LONG_PROVIDER);
  assert.equal(chosen.provider.prefix, "");
  assert.equal(chosen.model.full, LONG_MODEL); // an id the list doesn't know shows as itself
  const none = chatPickerLabels({ providers: [], effective: null, models: [], defaultModel: null }, "", "");
  assert.equal(none.provider.full, "Automatic");
  assert.equal(none.model.full, "Default model");
});

test("picker triggers truncate the label (not the chevron), wrap the row and expose the full text", () => {
  const html = renderToStaticMarkup(
    <ChatModelPicker
      options={pickerOptions}
      providerChoice=""
      onProviderChange={noop}
      modelChoice={LONG_MODEL}
      onModelChange={noop}
      effort="medium"
      levels={["low", "medium", "high"]}
      onEffortChange={noop}
    />,
  );
  // The row can wrap and is a size container (prefixes hide when it's narrow).
  assert.match(html, /data-testid="chat-model-picker"[^>]*/);
  assert.match(html, /class="[^"]*@container[^"]*flex-wrap[^"]*"[^>]*data-testid="chat-model-picker"/);
  // Full labels in the accessible name and tooltip, even though the visible text may be cut.
  assert.ok(html.includes(`aria-label="Provider: Auto · ${LONG_PROVIDER}"`));
  assert.ok(html.includes(`title="AI provider: Auto · ${LONG_PROVIDER}"`));
  assert.ok(html.includes(`aria-label="Model: ${LONG_MODEL}"`));
  assert.ok(html.includes(`title="Model: ${LONG_MODEL}"`));
  assert.match(html, /aria-label="Effort: Medium"/);
  // Triggers can shrink; the label span (not the button) carries the ellipsis.
  assert.equal(count(html, 'data-testid="picker-label"'), 3);
  assert.match(html, /<span class="block min-w-0 truncate" data-testid="picker-label">/);
  assert.match(html, /<button[^>]*class="[^"]*min-w-0[^"]*shrink[^"]*"/);
  assert.doesNotMatch(html, /<button[^>]*class="[^"]*truncate/);
  // The "Auto · " prefix is only shown when there's room.
  assert.match(html, /<span class="hidden @\[22rem\]:inline">Auto · <\/span>/);
});

test("the composer's footer area doesn't clip the pickers", () => {
  const html = renderToStaticMarkup(
    <ChatComposer value="" onChange={noop} attachments={[]} onAttachFiles={noop} onRemoveAttachment={noop} onSend={noop} footer={<span>pickers</span>} />,
  );
  const footer = html.match(/<div class="([^"]*)"><span>pickers<\/span><\/div>/);
  assert.ok(footer, "footer wrapper rendered");
  assert.match(footer[1], /min-w-0/);
  assert.doesNotMatch(footer[1], /overflow-hidden/);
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

test("sidebar shows the Manage history menu only when its actions are wired", () => {
  const conversations = [{ id: "c1", title: "Old chat", model: null, pendingActions: 0, createdAt: "", updatedAt: new Date("2026-01-01T00:00:00").toISOString() }];
  const plain = renderToStaticMarkup(<ChatSidebar conversations={conversations} activeId={null} onSelect={noop} onNew={noop} onRename={noop} onDelete={noop} />);
  assert.doesNotMatch(plain, /data-testid="manage-history"/);
  const html = renderToStaticMarkup(
    <ChatSidebar
      conversations={conversations}
      activeId={null}
      onSelect={noop}
      onNew={noop}
      onRename={noop}
      onDelete={noop}
      onDeleteAll={noop}
      onDeleteOlderThan={noop}
      autoDeleteDays={30}
      onAutoDeleteChange={noop}
    />,
  );
  assert.equal(count(html, 'data-testid="manage-history"'), 1);
  assert.match(html, /aria-label="Manage history"/);
});

test("approval cards carry a state badge and time; resolved ones collapse to one line", () => {
  const now = new Date("2026-12-18T10:05:00.000Z");
  const pending = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ createdAt: T0 })} now={now} />);
  assert.match(pending, /id="approval-act1"/);
  assert.match(pending, /data-state="pending"/);
  assert.match(pending, /Waiting for your approval/);
  assert.match(pending, /Requested 5 min ago/);
  assert.doesNotMatch(pending, /data-compact/);

  const approved = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ createdAt: T0, status: "executed", decidedAt: "2026-12-18T10:04:00.000Z" })} now={now} />);
  assert.match(approved, /data-compact="true"/);
  assert.match(approved, /data-state="approved"/);
  assert.match(approved, /Approved 1 min ago/);
  assert.doesNotMatch(approved, /Rename CLAUDE\.md \(infra\)/); // the item list is behind "expand"

  const rejected = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ createdAt: T0, status: "rejected", decidedAt: "2026-12-18T10:04:00.000Z" })} now={now} />);
  assert.match(rejected, /data-state="rejected"/);
  assert.match(rejected, />Rejected</);

  const failed = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ createdAt: T0, status: "failed", result: { error: "boom" } })} now={now} />);
  assert.match(failed, /data-state="failed"/);
  assert.match(failed, /bg-status-bad-bg/);
});

test("an expired pending action shows Expired and can't be approved", () => {
  const html = renderToStaticMarkup(<ConfirmationCard action={pendingAction({ createdAt: T0 })} now={new Date("2026-12-26T10:00:00.000Z")} onDecide={noop} />);
  assert.match(html, /data-state="expired"/);
  assert.match(html, /Expired/);
  assert.doesNotMatch(html, />Approve/);
  assert.doesNotMatch(html, />Reject</);
});

test("a card highlighted by Jump to gets a ring", () => {
  const html = renderToStaticMarkup(<ConfirmationCard action={pendingAction()} highlighted />);
  assert.match(html, /ring-status-needs/);
  const list = renderToStaticMarkup(<ChatMessageList messages={[]} actions={[pendingAction()]} conversationId="c" highlightedId="act1" />);
  assert.match(list, /ring-status-needs/);
});

test("the pending bar: hidden with nothing pending; a count with Review and Approve all / Reject all", () => {
  assert.equal(renderToStaticMarkup(<PendingApprovalsBar view={null} onDecide={noop} onDecideAll={noop} onReview={noop} />), "");
  const view = pendingBanner(
    [pendingAction({ createdAt: T0 }), pendingAction({ createdAt: T0, id: "act2", toolName: "cancel_task", summary: { title: "Cancel a task", lines: [], destructive: true, count: 1 } })],
    { now: new Date("2026-12-18T10:05:00.000Z") },
  );
  const html = renderToStaticMarkup(<PendingApprovalsBar view={view} onDecide={noop} onDecideAll={noop} onReview={noop} />);
  assert.match(html, /data-testid="pending-approvals-banner"/);
  assert.match(html, /2 actions waiting for approval/);
  assert.match(html, /data-testid="pending-review"/);
  assert.match(html, />Review</);
  assert.match(html, /Approve all \(2\)/);
  assert.match(html, /Reject all/);
  assert.doesNotMatch(html, / disabled=""/);
  const busy = renderToStaticMarkup(<PendingApprovalsBar view={{ ...view!, disabled: true }} onDecide={noop} onDecideAll={noop} onReview={noop} />);
  assert.equal(count(busy, ' disabled=""'), 2); // Approve all / Reject all; Review still works

  // One action: named, with its own Approve / Reject (no "all").
  const one = pendingBanner([pendingAction({ createdAt: T0 })], { now: new Date("2026-12-18T10:05:00.000Z") });
  const single = renderToStaticMarkup(<PendingApprovalsBar view={one} onDecide={noop} onDecideAll={noop} onReview={noop} />);
  assert.match(single, /1 action waiting for approval/);
  assert.match(single, /Create 3 tasks in the backlog/);
  assert.match(single, />Approve 3</);
  assert.doesNotMatch(single, /Approve all/);

  assert.equal(renderToStaticMarkup(<PendingSendHint hint={null} />), "");
  assert.match(renderToStaticMarkup(<PendingSendHint hint={pendingSendHint(2, true)} />), /2 actions above are still waiting/);
});

test("a connected server's arguments keep their line breaks in the card", () => {
  const html = renderToStaticMarkup(
    <ConfirmationCard action={pendingAction({ toolName: "call_connected_tool", summary: { title: "Publish post on blog", lines: ["Server: blog", "Tool: publish_post", "body:\n  | one\n  | two"], destructive: false, count: 1 } })} />,
  );
  assert.match(html, /Server: blog/);
  assert.match(html, /whitespace-pre-wrap[^>]*>body:\n {2}\| one\n {2}\| two/);
});

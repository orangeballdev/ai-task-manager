"use client";
// Messages queued while the assistant is busy (src/lib/assistant-chat-queue.ts): greyed-out
// user bubbles with a "Queued" tag under the conversation, each editable and removable,
// plus a note when the queue is held for an approval or paused after an error.
import { useState } from "react";
import { Clock, Pencil, Play, X } from "lucide-react";
import type { QueuedMessage, QueueStatus } from "@/lib/assistant-chat-queue";
import { AttachmentChip } from "./ChatMessages";

function QueuedItem({
  message,
  editing: initialEditing,
  onEdit,
  onRemove,
}: {
  message: QueuedMessage;
  editing?: boolean;
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
}) {
  const [editing, setEditing] = useState(!!initialEditing);
  const [draft, setDraft] = useState(message.text);
  const canSave = draft.trim().length > 0 || message.attachments.length > 0;

  function save() {
    if (!canSave) return;
    onEdit(message.id, draft);
    setEditing(false);
  }

  return (
    <div data-testid="message-queued" className="flex flex-col items-end gap-2">
      {message.attachments.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-2 opacity-60">
          {message.attachments.map((a) => (
            <AttachmentChip key={a.id} attachment={{ name: a.name, mimeType: a.mimeType, size: a.size ?? 0 }} />
          ))}
        </div>
      )}
      {editing ? (
        <div className="w-full max-w-[85%] rounded-2xl border border-border bg-muted/40 p-2">
          <textarea
            value={draft}
            autoFocus
            rows={Math.min(8, Math.max(2, draft.split("\n").length))}
            aria-label="Edit queued message"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                save();
              } else if (e.key === "Escape") {
                setDraft(message.text);
                setEditing(false);
              }
            }}
            className="block w-full resize-none bg-transparent px-2 py-1 text-[15px] leading-relaxed text-foreground focus:outline-none"
          />
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setDraft(message.text);
                setEditing(false);
              }}
              className="rounded-md px-2.5 py-1 touch:min-h-10 touch:px-3 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={save}
              disabled={!canSave}
              className="rounded-md bg-foreground px-2.5 py-1 touch:min-h-10 touch:px-3 text-xs text-background hover:opacity-90 disabled:opacity-40"
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        message.text && (
          <div className="max-w-[85%] rounded-2xl border border-dashed border-border bg-muted/40 px-4 py-2.5 text-[15px] leading-relaxed text-foreground/60 whitespace-pre-wrap break-words">
            {message.text}
          </div>
        )
      )}
      {!editing && (
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-medium">
            <Clock className="size-3" />
            Queued
          </span>
          <button
            type="button"
            onClick={() => {
              setDraft(message.text);
              setEditing(true);
            }}
            aria-label="Edit queued message"
            title="Edit"
            className="rounded-md p-1 touch:p-3.5 hover:bg-muted hover:text-foreground"
          >
            <Pencil className="size-3" />
          </button>
          <button
            type="button"
            onClick={() => onRemove(message.id)}
            aria-label="Remove queued message"
            title="Remove from the queue"
            className="rounded-md p-1 touch:p-3.5 hover:bg-muted hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      )}
    </div>
  );
}

export function ChatQueue({
  queue,
  status,
  onEdit,
  onRemove,
  onResume,
  onSendAnyway,
  editingId,
}: {
  queue: QueuedMessage[];
  status: QueueStatus;
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
  /** Continue after a pause (error / stop). */
  onResume?: () => void;
  /** Send past a pending approval: the queued message becomes the next turn. */
  onSendAnyway?: () => void;
  /** Opens this message in edit mode (tests). */
  editingId?: string;
}) {
  if (!queue.length) return null;
  const note =
    status.kind === "confirmation" ? (
      <>
        <span className="min-w-0 flex-1">
          {queue.length === 1 ? "Your queued message waits" : `Your ${queue.length} queued messages wait`} until you approve or reject the
          action above.
        </span>
        {onSendAnyway && (
          <button type="button" onClick={onSendAnyway} className="touch:min-h-10 shrink-0 rounded-md border border-border px-2 py-0.5 hover:bg-muted hover:text-foreground">
            Send anyway
          </button>
        )}
      </>
    ) : status.kind === "paused" ? (
      <>
        <span className="min-w-0 flex-1">{status.reason}</span>
        {onResume && (
          <button
            type="button"
            onClick={onResume}
            className="inline-flex touch:min-h-10 shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 hover:bg-muted hover:text-foreground"
          >
            <Play className="size-3" />
            Resume queue
          </button>
        )}
      </>
    ) : null;
  return (
    <div data-testid="chat-queue" data-queue-status={status.kind} className="mt-6 flex flex-col gap-4">
      {note && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {note}
        </div>
      )}
      {queue.map((m) => (
        <QueuedItem key={m.id} message={m} editing={editingId === m.id} onEdit={onEdit} onRemove={onRemove} />
      ))}
    </div>
  );
}

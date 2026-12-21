"use client";
// The conversation column: user bubbles (with their attached files), the assistant's
// markdown replies interleaved with its tool activity, the tasks it created, and the
// confirmation cards for actions waiting on the user. A turn's cards come after its text (so a
// long reply never buries them): one action → a ConfirmationCard, several → one
// ConfirmationGroup with a checklist and Approve all / Reject all.
import { useState } from "react";
import { AlertCircle, Check, ChevronRight, FileText, Image as ImageIcon, Loader2, RotateCcw, Wrench, X } from "lucide-react";
import { MarkdownContent } from "@/components/MarkdownContent";
import { CopyButton } from "@/components/CopyButton";
import { toolCallLabel, type ChatAction, type ChatAttachment, type ChatMessageView, type ChatToolCall } from "@/lib/assistant-chat";
import { formatBytes } from "@/lib/assistant-attachments";
import { ConfirmationCard, ConfirmationGroup } from "./ConfirmationCard";
import { actionsForTurn } from "@/lib/assistant-approvals";
import { TaskLinks } from "./TaskLinks";
import { ClaudeSpark } from "./ClaudeSpark";

export function attachmentUrl(conversationId: string, attachmentId: string): string {
  return `/api/assistant/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/** A file chip — in a sent message (links to the file) or the composer (removable). */
export function AttachmentChip({
  attachment,
  href,
  status,
  error,
  previewUrl,
  onRemove,
}: {
  attachment: Pick<ChatAttachment, "name" | "mimeType" | "size">;
  href?: string;
  status?: "uploading" | "ready" | "error";
  error?: string;
  /** Thumbnail for an image; a sent image uses its `href`. */
  previewUrl?: string;
  onRemove?: () => void;
}) {
  const isImage = attachment.mimeType.startsWith("image/");
  const thumb = isImage && status !== "uploading" && status !== "error" ? previewUrl ?? href : undefined;
  const ext = attachment.name.includes(".") ? attachment.name.split(".").pop()!.toUpperCase().slice(0, 4) : "FILE";
  const body = (
    <>
      <span
        className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${
          status === "error" ? "bg-red-500/15 text-red-400" : isImage ? "bg-sky-500/15 text-sky-400" : "bg-[#d97757]/15 text-[#d97757]"
        }`}
      >
        {status === "uploading" ? (
          <Loader2 className="size-4 animate-spin" />
        ) : status === "error" ? (
          <AlertCircle className="size-4" />
        ) : thumb ? (
          // eslint-disable-next-line @next/next/no-img-element -- a private attachment URL, not an optimisable asset
          <img src={thumb} alt="" data-testid="attachment-thumb" className="size-9 rounded-lg object-cover" />
        ) : isImage ? (
          <ImageIcon className="size-4" />
        ) : (
          <FileText className="size-4" />
        )}
      </span>
      <span className="min-w-0 flex flex-col">
        <span className="truncate text-xs font-medium text-foreground max-w-[11rem]">{attachment.name}</span>
        <span className={`truncate text-[11px] max-w-[11rem] ${status === "error" ? "text-red-400" : "text-muted-foreground"}`}>
          {status === "error" ? error ?? "Upload failed" : status === "uploading" ? "Uploading…" : `${ext}${attachment.size ? ` · ${formatBytes(attachment.size)}` : ""}`}
        </span>
      </span>
    </>
  );
  return (
    <div
      data-testid="attachment-chip"
      title={error ?? attachment.name}
      className={`group relative flex items-center gap-2.5 rounded-xl border bg-background/60 py-1.5 pl-1.5 pr-3 ${
        status === "error" ? "border-red-500/40" : "border-border"
      }`}
    >
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2.5 min-w-0">
          {body}
        </a>
      ) : (
        body
      )}
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${attachment.name}`}
          className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground opacity-100 sm:opacity-0 group-hover:opacity-100 hover:text-foreground transition-opacity"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

function prettyJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** One tool call: a collapsible row ("Searched tasks ›") with its input and outcome. */
export function ToolCallRow({ call }: { call: ChatToolCall }) {
  const [open, setOpen] = useState(false);
  const label = toolCallLabel(call);
  return (
    <div data-testid="tool-call" data-tool={call.name} data-status={call.status} className="my-1.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="group inline-flex max-w-full items-center gap-2 rounded-lg px-2 py-1 -ml-2 text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground transition-colors"
      >
        <span className="shrink-0">
          {call.status === "running" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : call.status === "error" ? (
            <AlertCircle className="size-3.5 text-red-400" />
          ) : call.result?.awaitingActionId ? (
            <Wrench className="size-3.5 text-status-needs" />
          ) : (
            <Check className="size-3.5 text-emerald-400" />
          )}
        </span>
        <span className="truncate">{label}</span>
        <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div className="mt-1.5 ml-1 rounded-lg border border-border bg-muted/30 p-3 text-xs">
          <p className="mb-1 font-medium text-muted-foreground">
            Tool <code className="font-mono text-foreground">{call.name}</code>
          </p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">{prettyJson(call.input)}</pre>
          {call.result?.error && <p className="mt-2 whitespace-pre-wrap text-red-400">{call.result.error}</p>}
        </div>
      )}
      {call.status === "error" && call.result?.error && !open && (
        <p className="ml-6 text-xs text-red-400/90 line-clamp-2">{call.result.error}</p>
      )}
      {call.result && call.result.tasks.length > 0 && !call.result.awaitingActionId && (
        <div className="mt-2">
          <TaskLinks tasks={call.result.tasks} />
          {call.result.failed ? <p className="mt-1 text-xs text-red-400">{call.result.failed} task(s) couldn&apos;t be created.</p> : null}
        </div>
      )}
    </div>
  );
}

/**
 * Keeps running text (paragraphs, lists, quotes, headings) at a readable line
 * length now that the chat column is wider. Code blocks, tables, tool rows and
 * confirmation cards aren't matched, so they still use the full column width.
 */
const PROSE_MEASURE_CLASS =
  "[&_p]:max-w-[75ch] [&_ul]:max-w-[75ch] [&_ol]:max-w-[75ch] [&_blockquote]:max-w-[75ch] [&_h1]:max-w-[75ch] [&_h2]:max-w-[75ch] [&_h3]:max-w-[75ch] [&_h4]:max-w-[75ch]";

function UserMessage({ message, conversationId }: { message: ChatMessageView; conversationId: string | null }) {
  return (
    <div data-testid="message-user" className="flex flex-col items-end gap-2">
      {message.attachments && message.attachments.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2 max-w-[min(85%,48rem)]">
          {message.attachments.map((a) => (
            <AttachmentChip key={a.id} attachment={a} href={conversationId ? attachmentUrl(conversationId, a.id) : undefined} />
          ))}
        </div>
      )}
      {message.text && (
        <div className="max-w-[min(85%,48rem)] rounded-2xl bg-muted px-4 py-2.5 text-[15px] leading-relaxed text-foreground whitespace-pre-wrap break-words">
          {message.text}
        </div>
      )}
    </div>
  );
}

type DecideAll = (actions: ChatAction[], decision: "approve" | "reject") => void;

/** The approval cards for one turn's actions: one card, or one grouped card for several. */
export function TurnApprovals({
  actions,
  onDecide,
  onDecideAll,
  decidingIds = [],
  busy,
  highlightedId,
  now,
}: {
  actions: ChatAction[];
  onDecide?: (action: ChatAction, decision: "approve" | "reject") => void;
  onDecideAll?: DecideAll;
  decidingIds?: readonly string[];
  busy?: boolean;
  highlightedId?: string | null;
  now?: Date;
}) {
  if (!actions.length) return null;
  if (actions.length === 1) {
    const a = actions[0];
    const deciding = decidingIds.includes(a.id);
    return <ConfirmationCard action={a} onDecide={onDecide} deciding={deciding} disabled={busy && !deciding} highlighted={highlightedId === a.id} now={now} />;
  }
  return (
    <ConfirmationGroup
      actions={actions}
      onDecide={onDecide}
      onDecideAll={onDecideAll}
      decidingIds={decidingIds}
      disabled={busy && decidingIds.length === 0}
      highlightedId={highlightedId}
      now={now}
    />
  );
}

function AssistantMessage({
  message,
  actions,
  onDecide,
  onDecideAll,
  decidingIds,
  busy,
  isLast,
  highlightedId,
  onRetry,
}: {
  message: ChatMessageView;
  actions: ChatAction[];
  onDecide?: (action: ChatAction, decision: "approve" | "reject") => void;
  onDecideAll?: DecideAll;
  decidingIds?: readonly string[];
  busy?: boolean;
  isLast?: boolean;
  highlightedId?: string | null;
  onRetry?: () => void;
}) {
  const plainText = message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n\n");
  const empty = message.parts.length === 0;
  // This turn's prepared actions, shown together after its text.
  const turnActions = actionsForTurn(message.parts.map((p) => (p.type === "tool" ? p.call.result?.awaitingActionId : null)), actions);
  return (
    <div data-testid="message-assistant" className="group/msg">
      {message.parts.map((part, i) => {
        if (part.type === "text") {
          return (
            <div key={i} className={`text-[15px] leading-relaxed text-foreground ${PROSE_MEASURE_CLASS}`}>
              <MarkdownContent content={part.text} />
            </div>
          );
        }
        return (
          <div key={part.call.id}>
            <ToolCallRow call={part.call} />
          </div>
        );
      })}
      <TurnApprovals actions={turnActions} onDecide={onDecide} onDecideAll={onDecideAll} decidingIds={decidingIds} busy={busy} highlightedId={highlightedId} />
      {message.streaming && (
        <div className="mt-2 flex items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
          <ClaudeSpark className="size-5 animate-pulse" />
          {empty && <span>Thinking…</span>}
        </div>
      )}
      {message.error && (
        <div className="mt-2 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300" role="alert">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap">{message.error}</span>
          {message.retryable && isLast && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={busy}
              data-testid="retry-turn"
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-red-500/40 px-2 py-0.5 text-xs font-medium hover:bg-red-500/15 disabled:opacity-50"
            >
              <RotateCcw className="size-3" />
              Retry
            </button>
          )}
        </div>
      )}
      {!message.streaming && plainText && (
        <div className={`mt-1 flex items-center gap-1 ${isLast ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100"} transition-opacity`}>
          <CopyButton text={plainText} />
        </div>
      )}
    </div>
  );
}

export function ChatMessageList({
  messages,
  actions,
  conversationId,
  onDecide,
  onDecideAll,
  decidingId,
  decidingIds,
  busy,
  highlightedId,
  onRetry,
}: {
  messages: ChatMessageView[];
  actions: ChatAction[];
  conversationId: string | null;
  onDecide?: (action: ChatAction, decision: "approve" | "reject") => void;
  /** A grouped card's Approve all / Reject all. */
  onDecideAll?: DecideAll;
  /** Actions whose decision is being sent (decidingId: one). */
  decidingId?: string | null;
  decidingIds?: readonly string[];
  busy?: boolean;
  /** The card the pending bar's Review just scrolled to (briefly highlighted). */
  highlightedId?: string | null;
  /** Retry after the last reply failed or was interrupted (its error shows the button). */
  onRetry?: () => void;
}) {
  // Pending actions no tool row shows (e.g. the transcript was cut short) still get a card.
  const shown = new Set(
    messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool" && p.call.result?.awaitingActionId ? [p.call.result.awaitingActionId] : []))),
  );
  const orphans = actions.filter((a) => a.status === "pending" && !shown.has(a.id));
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const deciding = decidingIds ?? (decidingId ? [decidingId] : []);
  return (
    <div className="flex flex-col gap-6">
      {messages.map((m) =>
        m.role === "user" ? (
          <UserMessage key={m.key} message={m} conversationId={conversationId} />
        ) : m.role === "system" ? (
          <div key={m.key} data-testid="message-system" className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" />
            <span className="max-w-[80%] truncate">{m.text}</span>
            <span className="h-px flex-1 bg-border" />
          </div>
        ) : (
          <AssistantMessage
            key={m.key}
            message={m}
            actions={actions}
            onDecide={onDecide}
            onDecideAll={onDecideAll}
            decidingIds={deciding}
            busy={busy}
            isLast={m === lastAssistant}
            highlightedId={highlightedId}
            onRetry={onRetry}
          />
        ),
      )}
      <TurnApprovals actions={orphans} onDecide={onDecide} onDecideAll={onDecideAll} decidingIds={deciding} busy={busy} highlightedId={highlightedId} />
    </div>
  );
}

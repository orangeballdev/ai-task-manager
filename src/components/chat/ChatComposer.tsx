"use client";
// The message box: a growing textarea in a rounded card, attached files above it, an
// attach button (also drag-and-drop and paste — screenshots straight from the clipboard,
// see composerFiles()) and send / stop. Enter sends, Shift+Enter
// adds a line. While a reply streams, sending still works: the parent queues the message.
import { useEffect, useRef, useState } from "react";
import { ArrowUp, ListPlus, Paperclip, Square } from "lucide-react";
import { ACCEPTED_ATTACHMENT_EXTENSIONS, MAX_ATTACHMENTS_PER_MESSAGE } from "@/lib/assistant-attachments";
import { chatTransferFiles, type DataTransferLike } from "@/lib/pasted-images";
import { AttachmentChip } from "./ChatMessages";

/** A file in the composer: uploading, uploaded (has `attachmentId`) or failed. */
export interface ComposerAttachment {
  localId: string;
  name: string;
  size: number;
  mimeType: string;
  status: "uploading" | "ready" | "error";
  attachmentId?: string;
  error?: string;
  /** Thumbnail source for an uploaded image (its attachment URL). */
  previewUrl?: string;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  attachments: ComposerAttachment[];
  onAttachFiles: (files: File[]) => void;
  onRemoveAttachment: (localId: string) => void;
  onSend: () => void;
  onStop?: () => void;
  /** A reply is streaming: stop shows, and send (if there's a draft) queues the message. */
  busy?: boolean;
  disabled?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Shown beside the attach button (the provider / model / effort pickers). */
  footer?: React.ReactNode;
}

const MAX_TEXTAREA_PX = 320;

/** Whether the composer has something sendable and nothing still uploading. */
export function canSend(value: string, attachments: ComposerAttachment[]): boolean {
  if (attachments.some((a) => a.status === "uploading")) return false;
  return value.trim().length > 0 || attachments.some((a) => a.status === "ready");
}

/**
 * The files a paste or drop hands the composer, renamed where the clipboard gave a generic
 * or missing name (a screenshot arrives as "image.png", or nameless through `items`).
 * Empty when the payload is text (or has no files), so the browser handles it as before.
 * A paste that carries text as well as an image (a word-processor copy) stays a text paste;
 * a drop always takes its files.
 */
export function composerFiles(data: DataTransferLike | null | undefined, mode: "paste" | "drop", now: Date = new Date()): File[] {
  return chatTransferFiles<File>(data, { ignoreWhenText: mode === "paste", now }).map(({ file, name }) =>
    name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified }),
  );
}

export function ChatComposer({
  value,
  onChange,
  attachments,
  onAttachFiles,
  onRemoveAttachment,
  onSend,
  onStop,
  busy,
  disabled,
  placeholder = "How can I help you today?",
  autoFocus,
  footer,
}: Props) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  // Grow with the content up to a cap, then scroll.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_PX)}px`;
  }, [value]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const sendable = canSend(value, attachments) && !disabled;
  const full = attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE;

  function submit() {
    if (!sendable) return;
    onSend();
  }

  function addFiles(list: FileList | File[] | null | undefined) {
    const files = Array.from(list ?? []);
    if (files.length) onAttachFiles(files);
  }

  return (
    <div
      data-testid="chat-composer"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={(e) => {
        setDragging(false);
        const files = composerFiles(e.dataTransfer, "drop");
        if (!files.length) return;
        e.preventDefault();
        if (!disabled) addFiles(files);
      }}
      className={`relative rounded-2xl border bg-card shadow-[0_0.25rem_1.25rem_rgba(0,0,0,0.25)] transition-colors focus-within:border-foreground/25 ${
        dragging ? "border-brand border-dashed" : "border-border"
      }`}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-background/80 text-sm text-muted-foreground">
          Drop files to attach them
        </div>
      )}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3">
          {attachments.map((a) => (
            <AttachmentChip
              key={a.localId}
              attachment={a}
              status={a.status}
              error={a.error}
              previewUrl={a.previewUrl}
              onRemove={() => onRemoveAttachment(a.localId)}
            />
          ))}
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={value}
        rows={1}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="Message"
        onChange={(e) => onChange(e.target.value)}
        onPaste={(e) => {
          const files = composerFiles(e.clipboardData, "paste");
          if (!files.length) return; // plain text: the browser pastes it as usual
          e.preventDefault();
          addFiles(files);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        className="block w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[15px] leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-60"
      />
      <div className="flex items-center gap-2 px-2.5 pb-2.5 pt-1 max-sm:flex-wrap">
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          accept={ACCEPTED_ATTACHMENT_EXTENSIONS.join(",")}
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={disabled || full}
          aria-label="Attach files"
          title={full ? `At most ${MAX_ATTACHMENTS_PER_MESSAGE} files per message` : "Attach files (text, code, images, PDFs)"}
          className="flex size-8 touch:size-11 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40 transition-colors max-sm:mr-auto"
        >
          <Paperclip className="size-4" />
        </button>
        {/* On a phone the pickers get a row of their own above the buttons. */}
        <div className="flex min-w-0 flex-1 items-center text-xs text-muted-foreground max-sm:order-first max-sm:basis-full">{footer}</div>
        {busy && sendable && (
          <button
            type="button"
            onClick={submit}
            aria-label="Queue message"
            title="Queue this message: it's sent when the assistant finishes"
            className="flex size-8 touch:size-11 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <ListPlus className="size-4" />
          </button>
        )}
        {busy ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop"
            title="Stop waiting for the reply (it still finishes and is saved)"
            className="flex size-8 touch:size-11 shrink-0 items-center justify-center rounded-lg bg-foreground text-background hover:opacity-90 transition-opacity"
          >
            <Square className="size-3.5" fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={!sendable}
            aria-label="Send message"
            className="flex size-8 touch:size-11 shrink-0 items-center justify-center rounded-lg bg-brand text-primary-foreground hover:bg-brand/90 disabled:pointer-events-none disabled:opacity-40 transition-colors"
          >
            <ArrowUp className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
}

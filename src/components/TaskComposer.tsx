"use client";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowUp, Loader2, MessageSquareText, Mic, Settings2 } from "lucide-react";
import { useSpeechDictation } from "@/hooks/useSpeechDictation";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { taskMessageMode, type TaskMessageMode } from "@/lib/task-message-mode";
import { getAnalytics } from "@/components/WebAnalytics";
import { TaskFilesField, type TaskFilesHandle } from "@/components/TaskFilesField";
import { extractTransferFiles } from "@/lib/pasted-images";
import type { LocalInputFile } from "@/lib/storage";
import type { TaskAttachment } from "@/lib/types";
import { AdvancedOptions, type AdvancedOptionField, type AdvancedOptionsValues } from "@/components/AdvancedOptions";
import { changedFollowUpSettings, type FollowUpSettingsData } from "@/lib/follow-up-settings";

/** The run settings a follow-up can change from the composer's cog (see src/lib/follow-up-settings.ts). */
export interface ComposerRunSettings {
  aiProviderId: string | null;
  useSmartProvider: boolean;
  model: string | null;
  effort: string | null;
}

const RUN_SETTING_FIELDS: readonly AdvancedOptionField[] = ["aiProviderId", "model", "effort"];

/**
 * Window event fired after a message is accepted by `POST /api/tasks/[id]/message`.
 * `LogViewer` listens for it so it can reconnect its live stream when a finished
 * task is re-queued, without the composer having to live inside the logs card.
 */
export const TASK_MESSAGE_SENT_EVENT = "task-message-sent";

export interface TaskMessageSentDetail {
  taskId: string;
  requeued: boolean;
}

const COPY: Record<TaskMessageMode, { title: string; hint: string; placeholder: string; cta: string }> = {
  live: {
    title: "Guide the agent",
    hint: "Delivered to the running agent at the next opportunity.",
    placeholder: "Send guidance to the running agent…",
    cta: "Send",
  },
  held: {
    title: "Add instructions",
    hint: "The task is on hold — these instructions are added to its context and used when it resumes.",
    placeholder: "Add instructions to include when this task resumes…",
    cta: "Add",
  },
  followup: {
    title: "Send a follow-up",
    hint: "Re-queues this task with your message as the new prompt. The previous prompt is kept as context, and the agent continues on the same workspace.",
    placeholder: "Ask for changes or next steps…",
    cta: "Send & re-run",
  },
};

const WHOLE_TEAM = "__team";

/** The hint when the message is addressed to one team member instead of the whole team. */
function memberHint(mode: TaskMessageMode, name: string): string {
  if (mode === "live") return `Handed to ${name} when their stage runs — right away if they're working now.`;
  if (mode === "held") return `Added to the task's context for ${name}, used when it resumes.`;
  return `Re-runs the team from ${name} onward, in the same workspace. Earlier members' work is kept, not re-run.`;
}

export function TaskComposer({
  taskId,
  status,
  teamMembers = [],
  runSettings,
}: {
  taskId: string;
  status: string;
  /** Team tasks: the roster, in order, so a message can be addressed to one member. */
  teamMembers?: { id: string; name: string }[];
  /** The task's current provider / model / effort — the starting point of the follow-up settings. */
  runSettings?: ComposerRunSettings;
}) {
  const [message, setMessage] = useState("");
  const [recipient, setRecipient] = useState<string>(WHOLE_TEAM);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Files sent with the message: uploaded as task attachments right away (same chunked
  // upload as the new-task form), then handed to the message API, which adds them to the task.
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const attachmentsRef = useRef<TaskAttachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const filesRef = useRef<TaskFilesHandle>(null);
  const updateAttachments = (next: TaskAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  };
  const onBusyChange = useCallback((busy: boolean) => setUploading(busy), []);
  const { isRecording, isSupported: isSpeechSupported, toggleRecording } = useSpeechDictation((transcript) => {
    setMessage((prev) => (prev ? `${prev} ${transcript}` : transcript));
  });

  // Follow-up run settings (the cog): edited here, sent with the message, and only the
  // values that differ from the task's current ones are changed.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [baseSettings, setBaseSettings] = useState<ComposerRunSettings | undefined>(runSettings);
  const [settings, setSettings] = useState<ComposerRunSettings | undefined>(runSettings);
  const [syncedRunSettings, setSyncedRunSettings] = useState(runSettings);
  if (runSettings !== syncedRunSettings && JSON.stringify(runSettings) !== JSON.stringify(syncedRunSettings)) {
    // The page re-rendered with fresh task values (e.g. after a refresh): adopt them unless
    // the user is mid-edit.
    setSyncedRunSettings(runSettings);
    setBaseSettings(runSettings);
    if (JSON.stringify(settings) === JSON.stringify(baseSettings)) setSettings(runSettings);
  }

  const mode = taskMessageMode(status);
  if (!mode) return null;
  const copy = COPY[mode];
  const member = teamMembers.find((m) => m.id === recipient) ?? null;
  const hint = member
    ? memberHint(mode, member.name)
    : teamMembers.length > 0 && mode === "followup"
      ? "Re-runs the whole team from the first member with your message as the new prompt, in the same workspace."
      : copy.hint;

  const attachUploads = async (uploads: LocalInputFile[]) => {
    if (uploads.length === 0) return;
    setAttaching(true);
    try {
      const res = await fetch("/api/tasks/attachments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadIds: uploads.map((u) => u.id) }),
      });
      const data = (await res.json().catch(() => ({}))) as { attachments?: TaskAttachment[]; error?: string };
      if (!res.ok || !data.attachments) throw new Error(data.error || "Upload failed");
      updateAttachments([...attachmentsRef.current, ...data.attachments]);
      return data.attachments;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setAttaching(false);
    }
  };

  const removeAttachment = (att: { id: string; path: string }) => {
    // Not on the task yet, so the stored file can go straight away.
    void fetch("/api/tasks/attachments", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: att.path }),
    }).catch(() => {});
    updateAttachments(attachmentsRef.current.filter((a) => a.id !== att.id));
  };

  const canChangeSettings = mode === "followup" && !!settings && !!baseSettings;
  const changedSettings: FollowUpSettingsData =
    canChangeSettings ? changedFollowUpSettings(baseSettings!, settings!) : {};
  const settingsChanged = Object.keys(changedSettings).length > 0;
  const settingsValues: AdvancedOptionsValues = settings ?? {};
  const onSettingsChange = (patch: Partial<AdvancedOptionsValues>) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const next = { ...prev };
      if ("aiProviderId" in patch) next.aiProviderId = patch.aiProviderId ?? null;
      if ("useSmartProvider" in patch) next.useSmartProvider = !!patch.useSmartProvider;
      if ("model" in patch) next.model = patch.model ?? null;
      if ("effort" in patch) next.effort = patch.effort ?? null;
      return next;
    });
  };

  const filesBusy = uploading || attaching;
  const canSend = (message.trim().length > 0 || attachments.length > 0) && !sending && !filesBusy;

  const send = async () => {
    const content = message.trim();
    if (!canSend) return;
    setSending(true);
    try {
      const res = await fetch(`/api/tasks/${taskId}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content,
          memberId: member?.id ?? null,
          attachments: attachmentsRef.current,
          ...(settingsChanged && { settings: changedSettings }),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { requeued?: boolean; queued?: boolean; error?: string };
      if (!res.ok) {
        toast.error(data.error ?? "Couldn't send message");
        return;
      }
      const fileCount = attachmentsRef.current.length;
      setMessage("");
      updateAttachments([]);
      // The task now runs on the settings just sent — they're the new baseline.
      if (settingsChanged && settings) setBaseSettings(settings);
      setSettingsOpen(false);
      getAnalytics()?.capture("task_message_sent", { task_status: status, mode, requeued: !!data.requeued, to_member: !!member, files: fileCount, settings_changed: settingsChanged });
      window.dispatchEvent(
        new CustomEvent<TaskMessageSentDetail>(TASK_MESSAGE_SENT_EVENT, {
          detail: { taskId, requeued: !!data.requeued },
        }),
      );
      if (data.requeued) toast.success("Follow-up sent — task re-queued");
      else if (data.queued) toast.success("Instructions saved for when the task resumes");
    } catch {
      toast.error("Couldn't send message");
    } finally {
      setSending(false);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card/95 text-card-foreground shadow-lg max-md:max-h-[75dvh] max-md:overflow-y-auto backdrop-blur supports-[backdrop-filter]:bg-card/80">
      <div className="flex items-start gap-2 px-4 pt-3 max-sm:flex-wrap">
        <MessageSquareText className="size-4 mt-0.5 shrink-0 text-primary" />
        <div className="min-w-0 max-sm:flex-1">
          <p className="text-sm font-semibold leading-tight flex items-center gap-2">
            {copy.title}
            {mode === "live" && (
              <span className="inline-flex items-center gap-1 text-[11px] font-normal text-sky-400">
                <span className="size-1.5 rounded-full bg-sky-400 animate-pulse" />
                Agent is running
              </span>
            )}
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">{hint}</p>
        </div>
        {teamMembers.length > 0 && (
          <div className="ml-auto flex shrink-0 items-center gap-1.5 max-sm:w-full">
            <span className="text-xs text-muted-foreground">Send to</span>
            <Select value={recipient} onValueChange={(v) => setRecipient((v as string | null) ?? WHOLE_TEAM)}>
              <SelectTrigger className="h-7 w-40 max-sm:flex-1 text-xs" aria-label="Send to">
                <SelectValue>{member?.name ?? "Whole team"}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={WHOLE_TEAM}>Whole team</SelectItem>
                {teamMembers.map((m, i) => (
                  <SelectItem key={m.id} value={m.id}>{i + 1}. {m.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
      <div className="p-3 pt-2">
        <div className={`flex items-end gap-2 max-sm:flex-wrap max-sm:justify-end rounded-lg border border-input bg-background/60 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30 transition-colors pr-1.5 pb-1.5 ${dragOver ? "ring-2 ring-primary border-primary" : ""}`}>
          <Textarea
            ref={inputRef}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            onPaste={(e) => {
              const files = extractTransferFiles<File>(e.clipboardData);
              if (files.length === 0) return;
              e.preventDefault();
              filesRef.current?.addFiles(files);
            }}
            onDragOver={(e) => {
              if (!Array.from(e.dataTransfer.types).includes("Files")) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              if (!dragOver) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              setDragOver(false);
              const files = extractTransferFiles<File>(e.dataTransfer, { ignoreWhenText: false });
              if (files.length === 0) return;
              e.preventDefault();
              filesRef.current?.addFiles(files);
            }}
            placeholder={copy.placeholder}
            aria-label={copy.title}
            disabled={sending}
            rows={1}
            className="min-h-10 max-h-48 flex-1 max-sm:basis-full max-sm:max-h-32 border-0 bg-transparent dark:bg-transparent focus-visible:ring-0 resize-none shadow-none"
          />
          {canChangeSettings && (
            <button
              type="button"
              onClick={() => setSettingsOpen((v) => !v)}
              aria-label="Follow-up settings"
              aria-expanded={settingsOpen}
              title={settingsChanged ? "Follow-up settings (changed)" : "Follow-up settings: provider, model, effort"}
              className={`relative shrink-0 inline-flex items-center justify-center size-8 touch:size-10 rounded-md transition-colors ${
                settingsOpen || settingsChanged
                  ? "text-primary bg-primary/10"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted"
              }`}
            >
              <Settings2 className="size-4" />
              {settingsChanged && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />}
            </button>
          )}
          {isSpeechSupported && (
            <button
              type="button"
              onClick={toggleRecording}
              aria-label={isRecording ? "Stop recording" : "Start voice dictation"}
              title={isRecording ? "Stop recording" : "Voice dictation"}
              className={`shrink-0 inline-flex items-center justify-center size-8 touch:size-10 rounded-md transition-colors ${
                isRecording
                  ? "text-red-500 bg-red-500/10 animate-pulse"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted"
              }`}
            >
              <Mic className="size-4" />
            </button>
          )}
          <button
            type="button"
            onClick={send}
            disabled={!canSend}
            title={filesBusy ? "Waiting for files to finish uploading" : undefined}
            className="shrink-0 inline-flex items-center gap-1.5 h-8 touch:h-10 px-3 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {sending ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-3.5" />}
            {sending ? "Sending…" : copy.cta}
          </button>
        </div>
        {canChangeSettings && settingsOpen && (
          <AdvancedOptions
            className="mt-2"
            heading="Follow-up settings"
            fields={RUN_SETTING_FIELDS}
            values={settingsValues}
            onChange={onSettingsChange}
            open
            onOpenChange={setSettingsOpen}
            eager
            hints={{ effort: "How much the model thinks before and while acting. Higher effort is more thorough but slower and costlier." }}
            intro={
              <div className="flex items-start justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                  Changes apply to this follow-up and later runs of the task.
                </p>
                {settingsChanged && (
                  <button
                    type="button"
                    onClick={() => setSettings(baseSettings)}
                    className="shrink-0 text-xs touch:min-h-10 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    Reset
                  </button>
                )}
              </div>
            }
          />
        )}
        {canChangeSettings && !settingsOpen && settingsChanged && (
          <p className="mt-1.5 px-1 text-[11px] text-primary/80">
            Sending with changed {[
              (changedSettings.aiProviderId !== undefined || changedSettings.useSmartProvider !== undefined) && "provider",
              changedSettings.model !== undefined && "model",
              changedSettings.effort !== undefined && "effort",
            ].filter(Boolean).join(", ")}
            {" · "}
            <button type="button" className="underline underline-offset-2 touch:px-1 touch:py-2.5" onClick={() => setSettingsOpen(true)}>Edit</button>
            {" · "}
            <button type="button" className="underline underline-offset-2 touch:px-1 touch:py-2.5" onClick={() => setSettings(baseSettings)}>Reset</button>
          </p>
        )}
        <TaskFilesField
          handleRef={filesRef}
          attachments={attachments}
          onRemoveAttachment={removeAttachment}
          onAttachUploads={attachUploads}
          attachingFiles={attaching}
          onBusyChange={onBusyChange}
          hint={<span className="touch:hidden">Or paste / drop them on the message. Any file is copied into the agent&apos;s workspace.</span>}
        />
        <p className="mt-1.5 px-1 text-[11px] text-muted-foreground/70 touch:hidden">
          <kbd className="font-sans">Enter</kbd> to send · <kbd className="font-sans">Shift+Enter</kbd> for a new line
        </p>
      </div>
    </div>
  );
}

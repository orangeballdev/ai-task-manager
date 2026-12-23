"use client";

// The task form's single "Files" area, under the description: every file the user adds
// from their computer — through the button, or dropped/pasted on the description (the
// parent forwards those via `handleRef.addFiles`) — lands here.
//
// Where a file goes depends on the workload, not on where it was dropped:
//  - workloads with Input Files (`uploads` set): every file, any type or size, is uploaded
//    in chunks to /api/uploads and copied into the workspace's input/ by the worker
//    (src/lib/local-uploads.ts);
//  - other workloads: as task attachments, copied into the workspace root (or the task's
//    attachments folder). Files go up in the same chunks, then `onAttachUploads` turns
//    the finished uploads into attachments (POST /api/tasks/attachments { uploadIds }).
// Attachments already on the task are listed (and removable) either way.
//
// When the workload takes Input Files and at least one enabled storage connection exists
// (`remote`), "Attach files" becomes a menu: "From computer" (the file picker) or "From
// remote storage" (the bucket browser in a dialog). Bucket entries are listed here with
// the uploads. With no connection there's no storage UI at all.
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { ChevronDown, Cloud, File as FileIcon, HardDrive, Paperclip, X } from "lucide-react";
import { contentTypeFor } from "@/lib/storage";
import { StorageBrowser, describeEntry, type StorageBrowserConnection } from "@/components/storage/StorageBrowser";
import { toast } from "sonner";
import { formatBytes, type LocalInputFile, type RemoteInputSpec } from "@/lib/storage";
import { uploadInChunks } from "@/lib/chunked-upload-client";
import { pastedImageName } from "@/lib/pasted-images";

export interface TaskFileAttachment {
  id: string;
  name: string;
  path: string;
}

export interface TaskFilesHandle {
  addFiles: (files: File[]) => void;
}

interface TaskFilesFieldProps {
  handleRef?: Ref<TaskFilesHandle>;
  attachments: TaskFileAttachment[];
  onRemoveAttachment: (att: TaskFileAttachment) => void;
  /** Turns finished uploads into task attachments (the non-Input-Files workloads). */
  onAttachUploads: (uploads: LocalInputFile[]) => Promise<unknown>;
  attachingFiles: boolean;
  /** Uploaded input files; undefined when the workload has no Input Files. */
  uploads?: LocalInputFile[];
  onUploadsChange?: (files: LocalInputFile[]) => void;
  /** Files picked from storage connections; undefined when the workload has no Input Files. */
  remote?: {
    connections: StorageBrowserConnection[];
    value: RemoteInputSpec[];
    onChange: (v: RemoteInputSpec[]) => void;
  };
  /** Replaces the default "Or drop / paste them on the description…" line beside the button. */
  hint?: ReactNode;
  /** Told when an upload starts and when the queue empties, so a parent can hold its submit. */
  onBusyChange?: (busy: boolean) => void;
}

/** "clip.mp4" → "clip (2).mp4" until the name is free. */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function TaskFilesField({
  handleRef, attachments, onRemoveAttachment, onAttachUploads, attachingFiles, uploads, onUploadsChange, remote, hint, onBusyChange,
}: TaskFilesFieldProps) {
  const takesAnyFile = uploads !== undefined && onUploadsChange !== undefined;
  // Remote entries already on the task stay listed (and removable) even if their
  // connection has since been disabled; only picking new ones needs a connection.
  const remoteValue = takesAnyFile ? (remote?.value ?? []) : [];
  const canPickRemote = takesAnyFile && (remote?.connections.length ?? 0) > 0;
  const [remoteOpen, setRemoteOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<{ name: string; sent: number; total: number; queued: number } | null>(null);
  // Latest list, so files that finish one after another all get appended.
  const uploadsRef = useRef(uploads ?? []);
  useEffect(() => { uploadsRef.current = uploads ?? []; }, [uploads]);
  // Uploads run one at a time; files added meanwhile join the queue.
  const queueRef = useRef<File[]>([]);
  const runningRef = useRef(false);

  async function drainQueue() {
    if (runningRef.current) return;
    runningRef.current = true;
    const now = new Date();
    let i = 0;
    // Names attached during this drain, which `attachments` (a render-time value) doesn't have yet.
    const attachedNow: string[] = [];
    while (queueRef.current.length > 0) {
      const file = queueRef.current.shift()!;
      const taken = new Set([...uploadsRef.current, ...attachments].map((f) => f.name).concat(attachedNow));
      const name = uniqueName(pastedImageName(file, now, i++), taken);
      const queued = queueRef.current.length;
      setProgress({ name, sent: 0, total: file.size, queued });
      try {
        const uploaded = await uploadInChunks(file, name, (sent, total) => setProgress({ name, sent, total, queued: queueRef.current.length }));
        if (takesAnyFile && onUploadsChange) {
          const next = [...uploadsRef.current, uploaded];
          uploadsRef.current = next;
          onUploadsChange(next);
        } else {
          await onAttachUploads([uploaded]);
          attachedNow.push(name);
        }
      } catch (err) {
        toast.error(`Couldn't upload ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setProgress(null);
    runningRef.current = false;
  }

  function addFiles(files: File[]) {
    if (files.length === 0) return;
    queueRef.current.push(...files);
    void drainQueue();
  }

  useImperativeHandle(handleRef, () => ({ addFiles }));

  function removeUpload(file: LocalInputFile) {
    // Only drops it from the task: the saved task may still reference the file (an edit
    // can be cancelled), so it's left for the server's cleanup sweep.
    const next = uploadsRef.current.filter((f) => f.id !== file.id);
    uploadsRef.current = next;
    onUploadsChange?.(next);
  }

  const busy = progress !== null || attachingFiles;
  const uploading = progress !== null;
  useEffect(() => { onBusyChange?.(uploading); }, [uploading, onBusyChange]);
  const pct = progress && progress.total > 0 ? Math.round((progress.sent / progress.total) * 100) : 0;
  const hasFiles = attachments.length > 0 || (uploads?.length ?? 0) > 0 || remoteValue.length > 0;

  return (
    <div className="mt-1.5 flex flex-col gap-2">
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (inputRef.current) inputRef.current.value = "";
          addFiles(files);
        }}
      />
      {hasFiles && (
        <ul className="flex flex-col gap-1">
          {attachments.map((att) => (
            <li key={att.id} className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm">
              {contentTypeFor(att.name).startsWith("image/") ? (
                // eslint-disable-next-line @next/next/no-img-element -- tiny thumbnail of an uploaded attachment served by our own API
                <img src={`/api/attachments/${att.id}.${att.name.split(".").pop()}`} alt="" className="h-6 w-6 shrink-0 rounded object-cover" />
              ) : (
                <FileIcon size={14} className="shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{att.name}</span>
              <button type="button" onClick={() => onRemoveAttachment(att)} className="ml-auto shrink-0 relative text-muted-foreground hover:text-foreground touch:before:absolute touch:before:-inset-3 touch:before:content-['']" aria-label={`Remove ${att.name}`}>
                <X size={14} />
              </button>
            </li>
          ))}
          {(uploads ?? []).map((f) => (
            <li key={f.id} className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm">
              <FileIcon size={14} className="shrink-0 text-muted-foreground" />
              <span className="truncate">{f.name}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatBytes(f.size)}</span>
              <button type="button" onClick={() => removeUpload(f)} className="shrink-0 relative text-muted-foreground hover:text-foreground touch:before:absolute touch:before:-inset-3 touch:before:content-['']" aria-label={`Remove ${f.name}`}>
                <X size={14} />
              </button>
            </li>
          ))}
          {remoteValue.map((entry, i) => (
            <li key={`remote-${i}`} className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm">
              <Cloud size={14} className="shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-xs">{describeEntry(entry, remote?.connections ?? [])}</span>
              <button
                type="button"
                onClick={() => remote?.onChange(remoteValue.filter((_, idx) => idx !== i))}
                className="ml-auto shrink-0 relative text-muted-foreground hover:text-foreground touch:before:absolute touch:before:-inset-3 touch:before:content-['']"
                aria-label="Remove storage input"
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {progress && (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground truncate">
            Uploading {progress.name}… {pct}%{progress.queued > 0 ? ` (${progress.queued} more queued)` : ""}
          </p>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {canPickRemote ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={attachingFiles}
              className={`${buttonVariants({ variant: "outline", size: "sm" })} flex items-center gap-2`}
            >
              <Paperclip size={14} />
              {busy ? "Uploading…" : "Attach files"}
              <ChevronDown size={14} className="text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onClick={() => inputRef.current?.click()}>
                <HardDrive size={14} /> From computer
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setRemoteOpen(true)}>
                <Cloud size={14} /> From remote storage
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()} disabled={attachingFiles} className="flex items-center gap-2">
            <Paperclip size={14} />
            {busy ? "Uploading…" : "Attach files"}
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          {hint !== undefined
            ? hint
            : takesAnyFile
            ? <>Or drop / paste them on the description. Any file — video, audio, images, documents — is copied into <code>input/</code> for the agent.</>
            : "Or drop / paste them on the description. Any file — screenshots, video, documents — is copied into the agent's workspace."}
        </span>
      </div>
      {canPickRemote && remote && (
        <Dialog open={remoteOpen} onOpenChange={setRemoteOpen}>
          <DialogContent className="max-w-2xl max-h-[85dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Add files from remote storage</DialogTitle>
              <DialogDescription>
                Pick files or a whole folder from a bucket. They&apos;re downloaded into <code>input/</code> before the agent runs.
              </DialogDescription>
            </DialogHeader>
            <StorageBrowser connections={remote.connections} value={remote.value} onChange={remote.onChange} hideSelected />
            <DialogFooter>
              <Button type="button" onClick={() => setRemoteOpen(false)}>Done</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

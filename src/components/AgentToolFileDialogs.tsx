"use client";

// Files → Agent tools: uploading reference files and folders for agents (each with a description
// and the workloads it's offered to), and editing those details later. Bytes go up in resumable
// chunks (/api/uploads), then each item is added with POST /api/files/upload?parentId=agent-tools;
// edits are PATCH /api/files/<id>. See src/lib/agent-tool-files.ts.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { File as FileIcon, Folder } from "lucide-react";
import { formatBytes } from "@/lib/storage";
import { uploadErrorOf, uploadInChunks } from "@/lib/chunked-upload-client";
import { AGENT_TOOLS_FOLDER_ID } from "@/lib/file-tree";
import type { PickedFile, UploadItem } from "@/lib/agent-tool-upload";

const DESCRIPTION_MAX = 1000;

interface WorkloadOption {
  id: string;
  label: string;
  enabled: boolean;
}

export interface AgentToolDetails {
  name: string;
  description: string;
  /** null = every workload. */
  workloads: string[] | null;
}

function useWorkloads(): WorkloadOption[] {
  const [workloads, setWorkloads] = useState<WorkloadOption[]>([]);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/workloads")
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { plugins?: WorkloadOption[] } | null) => {
        if (!cancelled && json?.plugins) setWorkloads(json.plugins.map((p) => ({ id: p.id, label: p.label, enabled: p.enabled })));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  return workloads;
}

/** Which workloads an item is offered to: "every workload", or a pick of the enabled ones. */
export function WorkloadPicker({ value, onChange, workloads }: {
  value: string[] | null;
  onChange: (v: string[] | null) => void;
  workloads: WorkloadOption[];
}) {
  const toggle = (id: string) => {
    const cur = value ?? [];
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    onChange(next.length ? next : null);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => onChange(null)}
        className={`rounded-full border px-2.5 py-0.5 text-xs ${value === null ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground"}`}
      >
        Every workload
      </button>
      {workloads.filter((w) => w.enabled || value?.includes(w.id)).map((w) => {
        const on = !!value?.includes(w.id);
        return (
          <button
            key={w.id}
            type="button"
            onClick={() => toggle(w.id)}
            className={`rounded-full border px-2.5 py-0.5 text-xs ${on ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground"}`}
          >
            {w.label}
          </button>
        );
      })}
    </div>
  );
}

function DetailsFields({ idPrefix, value, onChange, workloads, isFolder }: {
  idPrefix: string;
  value: AgentToolDetails;
  onChange: (v: AgentToolDetails) => void;
  workloads: WorkloadOption[];
  isFolder: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium" htmlFor={`${idPrefix}-name`}>{isFolder ? "Folder name" : "File name"}</label>
        <Input id={`${idPrefix}-name`} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} />
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium" htmlFor={`${idPrefix}-desc`}>What it is and when to use it</label>
        <Textarea
          id={`${idPrefix}-desc`}
          value={value.description}
          maxLength={DESCRIPTION_MAX}
          rows={3}
          placeholder={isFolder
            ? "e.g. Blaise & Joe editing kit: scripts/reels/reel_link_av.py links audio and video for reels. Run it with python3."
            : "e.g. Whisper small.en model in GGML format, for whisper.cpp. Use it to transcribe English speech."}
          onChange={(e) => onChange({ ...value, description: e.target.value })}
        />
        <span className="text-xs text-muted-foreground">Agents read this to decide whether it&apos;s relevant to their task.</span>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium">Offer it to</span>
        <WorkloadPicker value={value.workloads} onChange={(w) => onChange({ ...value, workloads: w })} workloads={workloads} />
      </div>
    </div>
  );
}

/**
 * Describe-then-upload: one form per item (a loose file, or a folder with its whole tree), then
 * the bytes go up and each item is added to Agent tools.
 */
export function AgentToolUploadDialog({ items, onClose, onUploaded }: {
  /** Null = closed. */
  items: UploadItem<File>[] | null;
  onClose: () => void;
  /** Called after at least one item was added. */
  onUploaded: () => void;
}) {
  const workloads = useWorkloads();
  const [details, setDetails] = useState<AgentToolDetails[]>([]);
  const [forItems, setForItems] = useState<UploadItem<File>[] | null>(null);
  const [progress, setProgress] = useState<{ label: string; pct: number } | null>(null);
  // Reset the forms whenever a new set of items opens the dialog (adjusted during render).
  if (items !== forItems) {
    setForItems(items);
    setDetails((items ?? []).map((i) => ({ name: i.name, description: "", workloads: null })));
    setProgress(null);
  }
  const busy = progress !== null;

  const sizeOf = (i: UploadItem<File>) => i.files.reduce((n, f) => n + f.file.size, 0);

  async function uploadAll() {
    if (!items) return;
    const total = items.reduce((n, i) => n + sizeOf(i), 0);
    let done = 0;
    let added = 0;
    const failed: UploadItem<File>[] = [];
    const failedDetails: AgentToolDetails[] = [];
    for (const [idx, item] of items.entries()) {
      const d = details[idx]!;
      try {
        const files: { uploadId: string; path: string }[] = [];
        for (const f of item.files) {
          const up = await uploadInChunks(f.file, f.path.split("/").pop()!, (sent) =>
            setProgress({ label: `Uploading ${f.path}`, pct: total > 0 ? Math.round(((done + sent) / total) * 100) : 100 }));
          files.push({ uploadId: up.id, path: f.path });
          done += f.file.size;
        }
        setProgress({ label: `Adding ${d.name}`, pct: total > 0 ? Math.round((done / total) * 100) : 100 });
        const res = await fetch(`/api/files/upload?parentId=${AGENT_TOOLS_FOLDER_ID}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files, name: d.name.trim(), description: d.description, workloads: d.workloads }),
        });
        if (!res.ok) {
          // Don't leave the uploaded bytes lying around.
          for (const f of files) void fetch(`/api/uploads/${f.uploadId}`, { method: "DELETE" });
          throw new Error(await uploadErrorOf(res));
        }
        added++;
      } catch (err) {
        toast.error(`Couldn't add ${d.name}: ${err instanceof Error ? err.message : String(err)}`);
        failed.push(item);
        failedDetails.push(d);
      }
    }
    setProgress(null);
    if (added) {
      toast.success(`Added ${added} item${added === 1 ? "" : "s"} to Agent tools`);
      onUploaded();
    }
    if (failed.length) {
      // Keep the failed ones open (with what was typed) so they can be fixed and retried.
      setForItems(failed);
      setDetails(failedDetails);
    } else {
      onClose();
    }
  }

  const shown = forItems ?? [];
  return (
    <Dialog open={items !== null} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add to Agent tools</DialogTitle>
          <DialogDescription>
            Agents can use these on any task their workload is offered: each agent is told where they are and what you write here.
            Nothing is copied into the task, so large files cost nothing per run.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          {shown.map((item, idx) => (
            <div key={`${item.isFolder ? "d" : "f"}:${item.name}`} className="flex flex-col gap-3 rounded-md border border-border p-3">
              <div className="flex items-center gap-2 text-sm">
                {item.isFolder ? <Folder className="size-4 text-muted-foreground" /> : <FileIcon className="size-4 text-muted-foreground" />}
                <span className="font-medium break-all">{item.name}</span>
                <span className="text-xs text-muted-foreground">
                  {item.isFolder ? `${item.files.length} file${item.files.length === 1 ? "" : "s"}, ` : ""}{formatBytes(sizeOf(item))}
                </span>
              </div>
              {details[idx] && (
                <DetailsFields
                  idPrefix={`upl-${idx}`}
                  value={details[idx]}
                  isFolder={item.isFolder}
                  workloads={workloads}
                  onChange={(v) => setDetails((cur) => cur.map((x, i) => (i === idx ? v : x)))}
                />
              )}
            </div>
          ))}
          {progress && (
            <div className="flex flex-col gap-1">
              <p className="truncate text-xs text-muted-foreground">{progress.label}… {progress.pct}%</p>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full bg-primary transition-[width]" style={{ width: `${progress.pct}%` }} />
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy || details.some((d) => !d.name.trim())} onClick={() => void uploadAll()}>
            {busy ? "Uploading…" : `Upload ${shown.length === 1 ? "" : `${shown.length} items`}`.trim()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "Edit details" for an uploaded or agent-saved Agent tools item. */
export function AgentToolEditDialog({ target, onClose, onSaved }: {
  /** Null = closed. */
  target: { id: string; isFolder: boolean; details: AgentToolDetails; savedByTask?: boolean } | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const workloads = useWorkloads();
  const [value, setValue] = useState<AgentToolDetails | null>(null);
  const [forId, setForId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if ((target?.id ?? null) !== forId) {
    setForId(target?.id ?? null);
    setValue(target ? target.details : null);
  }

  async function save() {
    if (!target || !value) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(target.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: value.name.trim(), description: value.description, workloads: value.workloads }),
      });
      if (!res.ok) throw new Error(await uploadErrorOf(res));
      toast.success("Saved");
      onSaved();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Edit details</DialogTitle>
          <DialogDescription>
            {target?.savedByTask
              ? "An agent saved this. A later agent may replace it by saving a file with the same name."
              : "Agents are told what you write here and only see it on the workloads you pick."}
          </DialogDescription>
        </DialogHeader>
        {value && target && (
          <DetailsFields idPrefix="edit" value={value} onChange={setValue} workloads={workloads} isFolder={target.isFolder} />
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button disabled={saving || !value?.name.trim()} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Reading what the user dropped or picked ───────────────────────────────────────────────

/** Files from an `<input type="file">` (with or without `webkitdirectory`), keeping folder paths. */
export function pickedFromInput(list: FileList): PickedFile<File>[] {
  return Array.from(list).map((file) => ({ file, path: file.webkitRelativePath || file.name }));
}

type FsEntry = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (ok: (f: File) => void, err: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: FsEntry[]) => void, err: (e: unknown) => void) => void };
};

async function walkEntry(entry: FsEntry, prefix: string, out: PickedFile<File>[]): Promise<void> {
  const p = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((ok, err) => entry.file!(ok, err));
    out.push({ file, path: p });
  } else if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    // readEntries() returns at most ~100 entries per call; keep reading until it's empty.
    for (;;) {
      const batch = await new Promise<FsEntry[]>((ok, err) => reader.readEntries(ok, err));
      if (!batch.length) break;
      for (const child of batch) await walkEntry(child, p, out);
    }
  }
}

/** Files from a drop, walking dropped folders (webkitGetAsEntry) so their structure is kept. */
export async function pickedFromDrop(dt: DataTransfer): Promise<PickedFile<File>[]> {
  const entries = Array.from(dt.items ?? [])
    .filter((i) => i.kind === "file")
    .map((i) => (i as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry?.() ?? null);
  if (!entries.length || entries.some((e) => !e)) {
    return Array.from(dt.files).map((file) => ({ file, path: file.name }));
  }
  const out: PickedFile<File>[] = [];
  for (const e of entries) await walkEntry(e!, "", out);
  return out;
}

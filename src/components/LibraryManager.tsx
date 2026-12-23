"use client";

// The Library manager, shown in Files → Agent tools ("Library" button): files agents can use on
// any task (models, LUTs, fonts, brand assets, reference documents). Uploaded in chunks to
// /api/uploads, then added with POST /api/library. The worker lists the ones a task's workload
// gets in its prompt, by path. See src/lib/library.ts. (It used to be Settings → Library.)
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/components/ui/confirm-dialog";
import { CopyButton } from "@/components/CopyButton";
import { formatBytes } from "@/lib/storage";
import { uploadErrorOf, uploadInChunks } from "@/lib/chunked-upload-client";
import { FileBox, Library, Pencil, Trash2, Upload } from "lucide-react";

interface LibraryRow {
  id: string;
  name: string;
  description: string;
  workloads: string[] | null;
  size: number;
  path: string;
  createdAt: string;
}

interface WorkloadOption {
  id: string;
  label: string;
  enabled: boolean;
}

const DESCRIPTION_MAX = 1000;

/** Which workloads a file is offered to: "every workload", or a pick of the enabled ones. */
function WorkloadPicker({ value, onChange, workloads }: {
  value: string[] | null;
  onChange: (v: string[] | null) => void;
  workloads: WorkloadOption[];
}) {
  const all = value === null;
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
        className={`rounded-full border px-2.5 py-0.5 touch:px-3.5 touch:py-2.5 text-xs ${all ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground"}`}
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
            className={`rounded-full border px-2.5 py-0.5 touch:px-3.5 touch:py-2.5 text-xs ${on ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground"}`}
          >
            {w.label}
          </button>
        );
      })}
    </div>
  );
}

function FileEditor({ initial, workloads, saving, onSave, onCancel }: {
  initial: { name: string; description: string; workloads: string[] | null };
  workloads: WorkloadOption[];
  saving: boolean;
  onSave: (v: { name: string; description: string; workloads: string[] | null }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [scope, setScope] = useState<string[] | null>(initial.workloads);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium" htmlFor="lib-name">File name</label>
        <Input id="lib-name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium" htmlFor="lib-desc">What it is and when to use it</label>
        <Textarea
          id="lib-desc"
          value={description}
          maxLength={DESCRIPTION_MAX}
          rows={3}
          placeholder="e.g. Whisper small.en model in GGML format, for whisper.cpp. Use it to transcribe English speech."
          onChange={(e) => setDescription(e.target.value)}
        />
        <span className="text-xs text-muted-foreground">Agents read this to decide whether the file is relevant to their task.</span>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium">Offer it to</span>
        <WorkloadPicker value={scope} onChange={setScope} workloads={workloads} />
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={saving || !name.trim()} onClick={() => onSave({ name: name.trim(), description, workloads: scope })}>
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

export function LibraryManager({ onChanged }: { /** Called after a file is added, edited or deleted. */ onChanged?: () => void }) {
  const [files, setFiles] = useState<LibraryRow[] | null>(null);
  const [workloads, setWorkloads] = useState<WorkloadOption[]>([]);
  const [progress, setProgress] = useState<{ name: string; sent: number; total: number } | null>(null);
  /** A finished upload waiting for its description before it's added. */
  const [pending, setPending] = useState<{ uploadId: string; name: string; size: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const load = useCallback(async () => {
    try {
      const [lib, wl] = await Promise.all([fetch("/api/library"), fetch("/api/workloads")]);
      if (!lib.ok) throw new Error(await uploadErrorOf(lib));
      setFiles(((await lib.json()) as { files: LibraryRow[] }).files);
      if (wl.ok) {
        const json = (await wl.json()) as { plugins: WorkloadOption[] };
        setWorkloads(json.plugins.map((p) => ({ id: p.id, label: p.label, enabled: p.enabled })));
      }
    } catch (err) {
      toast.error(`Couldn't load the library: ${err instanceof Error ? err.message : String(err)}`);
      setFiles([]);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; setState happens after the fetch
    void load();
  }, [load]);

  async function upload(file: File) {
    setProgress({ name: file.name, sent: 0, total: file.size });
    try {
      const up = await uploadInChunks(file, file.name, (sent, total) => setProgress({ name: file.name, sent, total }));
      setPending({ uploadId: up.id, name: up.name, size: up.size });
    } catch (err) {
      toast.error(`Couldn't upload ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProgress(null);
    }
  }

  async function addPending(v: { name: string; description: string; workloads: string[] | null }) {
    if (!pending) return;
    setSaving(true);
    try {
      const res = await fetch("/api/library", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId: pending.uploadId, ...v }),
      });
      if (!res.ok) throw new Error(await uploadErrorOf(res));
      toast.success(`${v.name} added to the library`);
      setPending(null);
      await load();
      onChangedRef.current?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the file");
    } finally {
      setSaving(false);
    }
  }

  async function discardPending() {
    if (pending) void fetch(`/api/uploads/${pending.uploadId}`, { method: "DELETE" });
    setPending(null);
  }

  async function save(id: string, v: { name: string; description: string; workloads: string[] | null }) {
    setSaving(true);
    try {
      const res = await fetch(`/api/library/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(v),
      });
      if (!res.ok) throw new Error(await uploadErrorOf(res));
      setEditing(null);
      await load();
      onChangedRef.current?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setSaving(false);
    }
  }

  async function remove(f: LibraryRow) {
    const ok = await confirm({
      title: `Delete ${f.name}?`,
      description: "Agents won't be offered it any more. Tasks that already ran keep their results.",
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    const res = await fetch(`/api/library/${f.id}`, { method: "DELETE" });
    if (!res.ok) toast.error(await uploadErrorOf(res));
    await load();
    onChangedRef.current?.();
  }

  const labelOf = (id: string) => workloads.find((w) => w.id === id)?.label ?? id;
  const pct = progress && progress.total > 0 ? Math.round((progress.sent / progress.total) * 100) : 0;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2 text-base font-semibold">
        <Library className="size-4 text-muted-foreground" /> Library
        {files && <Badge variant="secondary">{files.length}</Badge>}
      </div>
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Files you upload here are available to agents on every task: models (such as a Whisper <code className="bg-muted rounded px-1">.bin</code>),
            LUTs, fonts, logos and brand kits, reference documents. Each agent is told the files its workload is offered, where
            they are and what you wrote about them. Nothing is copied into the task, so large files cost nothing per run.
          </p>

          <input
            ref={inputRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (inputRef.current) inputRef.current.value = "";
              if (file) void upload(file);
            }}
          />

          {pending ? (
            <div className="flex flex-col gap-3 rounded-md border border-border p-3">
              <p className="text-sm">
                Uploaded <span className="font-medium">{pending.name}</span> ({formatBytes(pending.size)}). Describe it, then add it.
              </p>
              <FileEditor
                initial={{ name: pending.name, description: "", workloads: null }}
                workloads={workloads}
                saving={saving}
                onSave={(v) => void addPending(v)}
                onCancel={() => void discardPending()}
              />
            </div>
          ) : progress ? (
            <div className="flex flex-col gap-1">
              <p className="truncate text-xs text-muted-foreground">Uploading {progress.name}… {pct}%</p>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
              </div>
            </div>
          ) : (
            <div>
              <Button size="sm" onClick={() => inputRef.current?.click()}>
                <Upload className="size-3.5" /> Upload a file
              </Button>
            </div>
          )}

          {files === null ? (
            <div className="h-20 animate-pulse rounded bg-muted" />
          ) : files.length === 0 ? (
            <p className="text-sm text-muted-foreground">The library is empty.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
              {files.map((f) => (
                <li key={f.id} className="flex flex-col gap-2 px-3 py-3">
                  {editing === f.id ? (
                    <FileEditor
                      initial={{ name: f.name, description: f.description, workloads: f.workloads }}
                      workloads={workloads}
                      saving={saving}
                      onSave={(v) => void save(f.id, v)}
                      onCancel={() => setEditing(null)}
                    />
                  ) : (
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <FileBox className="size-4 shrink-0 text-muted-foreground" />
                          <span className="break-all text-sm font-medium">{f.name}</span>
                          <span className="text-xs text-muted-foreground">{formatBytes(f.size)}</span>
                          {f.workloads
                            ? f.workloads.map((w) => <Badge key={w} variant="outline">{labelOf(w)}</Badge>)
                            : <Badge variant="outline">Every workload</Badge>}
                        </div>
                        {f.description
                          ? <p className="text-xs text-muted-foreground whitespace-pre-wrap">{f.description}</p>
                          : <p className="text-xs text-amber-600">No description: agents won&apos;t know when to use it.</p>}
                        <div className="flex min-w-0 items-center gap-1">
                          <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{f.path}</code>
                          <CopyButton text={f.path} label="Copy path" successMessage="Path copied" />
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <Button size="sm" variant="ghost" onClick={() => setEditing(f.id)} aria-label={`Edit ${f.name}`}>
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void remove(f)} aria-label={`Delete ${f.name}`}>
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
    </div>
  );
}

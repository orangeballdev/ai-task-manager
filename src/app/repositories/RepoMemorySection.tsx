"use client";
// "Memory" section of a saved repo's panel on the Repositories page: the repo's lessons
// learned from reviews (src/lib/repo-memory.ts). Changes save immediately, independent of
// the panel's "Save changes" button.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Archive, ArchiveRestore, Brain, Check, Pencil, Pin, PinOff, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { confirm } from "@/components/ui/confirm-dialog";
import { MAX_LESSON_CHARS, MEMORY_CATEGORIES, type MemoryCategory } from "@/lib/repo-memory";

interface Lesson {
  id: string;
  text: string;
  category: string;
  source: string;
  sourceTaskIds: string[];
  confidence: number;
  pinned: boolean;
  status: string;
  useCount: number;
  lastUsedAt: string | null;
}

interface MemoryList {
  repo: { url: string; alias: string; memoryEnabled: boolean };
  tokenBudget: number;
  maxActive: number;
  lessons: Lesson[];
}

const selectClass = "h-9 sm:h-8 touch:h-10 max-w-full rounded-md border border-input bg-transparent px-2 text-sm";

export function RepoMemorySection({ repoUrl, onToggled }: { repoUrl: string; onToggled?: () => void }) {
  const [data, setData] = useState<MemoryList | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [newText, setNewText] = useState("");
  const [newCategory, setNewCategory] = useState<MemoryCategory>("gotcha");
  const [editing, setEditing] = useState<{ id: string; text: string; category: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`/api/repos/memory?url=${encodeURIComponent(repoUrl)}&includeArchived=1`);
    if (res.ok) setData(await res.json());
  }, [repoUrl]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
  useEffect(() => { void load(); }, [load]);

  async function call(url: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(true);
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: string } | null;
        toast.error(err?.error || "Failed to save");
        return false;
      }
      await load();
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled() {
    if (!data) return;
    const ok = await call("/api/repos", "PATCH", { url: repoUrl, memoryEnabled: !data.repo.memoryEnabled });
    if (ok) onToggled?.();
  }

  async function add() {
    const text = newText.trim();
    if (!text) return;
    if (await call("/api/repos/memory", "POST", { url: repoUrl, text, category: newCategory })) {
      setNewText("");
      toast.success("Lesson added");
    }
  }

  async function remove(l: Lesson) {
    const ok = await confirm({
      title: "Delete lesson",
      description: `Delete "${l.text}"? Archive it instead to keep it without using it.`,
      confirmLabel: "Delete",
    });
    if (ok) await call(`/api/repos/memory/${l.id}`, "DELETE");
  }

  if (!data) return <div className="h-16 bg-muted rounded animate-pulse" />;

  const active = data.lessons.filter((l) => l.status === "active");
  const archived = data.lessons.filter((l) => l.status !== "active");
  const shown = showArchived ? [...active, ...archived] : active;
  const enabled = data.repo.memoryEnabled;

  return (
    <div className="flex flex-col gap-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Brain className="size-4 text-muted-foreground" />
          <Label className="text-xs">Memory</Label>
          <Badge variant="secondary" className="text-[10px]">{active.length}/{data.maxActive}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Learn and use lessons for this repo"
            disabled={busy}
            onClick={() => void toggleEnabled()}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-4" : "translate-x-0.5"}`} />
          </button>
          <span className="text-xs text-muted-foreground">{enabled ? "On" : "Off"}</span>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Short lessons learned when a review requests changes, when work is approved after changes, or when a failed task
        is fixed. The most relevant are added to each new task as a &quot;Repo lessons&quot; list, within{" "}
        <Link href="/settings/ai#repo-memory" className="underline underline-offset-2">
          {data.tokenBudget} tokens
        </Link>
        . Pinned lessons are always included (and count toward the budget).
        {!enabled && " Memory is off: nothing is learned or injected for this repo."}
      </p>

      {shown.length === 0 ? (
        <p className="text-xs text-muted-foreground italic">No lessons yet.</p>
      ) : (
        <ul className="flex flex-col divide-y">
          {shown.map((l) => (
            <li key={l.id} className={`flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-2 ${l.status !== "active" ? "opacity-60" : ""}`}>
              {editing?.id === l.id ? (
                <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    value={editing.text}
                    maxLength={MAX_LESSON_CHARS}
                    onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                    className="h-9 flex-1 sm:h-8"
                    aria-label="Lesson text"
                  />
                  <select
                    value={editing.category}
                    onChange={(e) => setEditing({ ...editing, category: e.target.value })}
                    className={selectClass}
                    aria-label="Category"
                  >
                    {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" disabled={busy} aria-label="Save lesson" onClick={async () => {
                      if (await call(`/api/repos/memory/${l.id}`, "PATCH", { text: editing.text, category: editing.category })) setEditing(null);
                    }}>
                      <Check className="size-3.5" />
                    </Button>
                    <Button size="sm" variant="ghost" aria-label="Cancel" onClick={() => setEditing(null)}>
                      <X className="size-3.5" />
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm break-words">{l.text}</span>
                    <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Badge variant="outline" className="text-[10px]">{l.category}</Badge>
                      {l.pinned && <Badge className="text-[10px]">pinned</Badge>}
                      {l.status !== "active" && <Badge variant="secondary" className="text-[10px]">archived</Badge>}
                      <span>{l.source === "user" ? "added by you" : "learned"}</span>
                      <span>· confidence {Math.round(l.confidence * 100)}%</span>
                      <span>· used {l.useCount}×</span>
                      {l.sourceTaskIds[0] && (
                        <Link href={`/tasks/${l.sourceTaskIds[l.sourceTaskIds.length - 1]}`} className="underline underline-offset-2">source task</Link>
                      )}
                    </span>
                  </div>
                  <div className="flex shrink-0 gap-0.5">
                    <Button size="sm" variant="ghost" disabled={busy} aria-label={l.pinned ? "Unpin" : "Pin"} title={l.pinned ? "Unpin" : "Pin (always include)"}
                      onClick={() => void call(`/api/repos/memory/${l.id}`, "PATCH", { pinned: !l.pinned })}>
                      {l.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} aria-label="Edit" title="Edit"
                      onClick={() => setEditing({ id: l.id, text: l.text, category: l.category })}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy}
                      aria-label={l.status === "active" ? "Archive" : "Restore"} title={l.status === "active" ? "Archive" : "Restore"}
                      onClick={() => void call(`/api/repos/memory/${l.id}`, "PATCH", { status: l.status === "active" ? "archived" : "active" })}>
                      {l.status === "active" ? <Archive className="size-3.5" /> : <ArchiveRestore className="size-3.5" />}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} aria-label="Delete" title="Delete" onClick={() => void remove(l)}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {archived.length > 0 && (
        <button type="button" className="self-start text-xs touch:min-h-10 text-muted-foreground underline underline-offset-2" onClick={() => setShowArchived((v) => !v)}>
          {showArchived ? "Hide archived" : `Show ${archived.length} archived`}
        </button>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          value={newText}
          maxLength={MAX_LESSON_CHARS}
          onChange={(e) => setNewText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void add(); }}
          placeholder="Add a lesson, e.g. Run pnpm lint before committing."
          className="h-9 flex-1 sm:h-8"
          aria-label="New lesson"
        />
        <select value={newCategory} onChange={(e) => setNewCategory(e.target.value as MemoryCategory)} className={selectClass} aria-label="New lesson category">
          {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <Button size="sm" className="h-9 sm:h-8" disabled={busy || !newText.trim()} onClick={() => void add()}>
          <Plus className="size-3.5" />
          Add
        </Button>
      </div>
    </div>
  );
}

"use client";
// The agent page's Memory tab: pinned facts (the user's), learned notes (the agent's, capped and
// forgotten after a number of unused days; saved by the agent itself unless requireMemoryApproval is
// on), notes waiting for approval, and a size meter against the cap. Every change here goes through PATCH /api/agents/{id}/memory (updateAgentMemory, all-or-nothing).
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Check, Pencil, Pin, Plus, Trash2, X } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  MAX_MEMORY_CAP_TOKENS,
  MAX_MEMORY_EXPIRY_DAYS,
  MAX_NOTE_CHARS,
  MAX_PINNED_CHARS,
  MIN_MEMORY_CAP_TOKENS,
  MIN_MEMORY_EXPIRY_DAYS,
  estimateTokens,
  type PublicAgentMemory,
  type PublicMemoryNote,
} from "@/lib/agent-memory";
import { SHELL_REFRESH_EVENT } from "@/lib/shell";

type Update = {
  capTokens?: number;
  expiryDays?: number;
  addPinned?: string[];
  edit?: { id: string; text: string }[];
  delete?: string[];
  approve?: (string | { id: string; text: string })[];
};

function SizeMeter({ memory }: { memory: PublicAgentMemory }) {
  const { learnedTokens, pinnedTokens, capTokens } = memory.usage;
  const pct = Math.min(100, Math.round((learnedTokens / Math.max(1, capTokens)) * 100));
  const tone = learnedTokens > capTokens ? "bg-status-bad" : pct >= 85 ? "bg-status-needs" : "bg-status-ok";
  return (
    <div className="flex flex-col gap-1.5" data-testid="memory-meter">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span>
          <span className="font-medium tabular-nums">≈{learnedTokens.toLocaleString()}</span>
          <span className="text-muted-foreground"> / {capTokens.toLocaleString()} tokens of learned notes</span>
        </span>
        <span className="text-muted-foreground">+ ≈{pinnedTokens.toLocaleString()} tokens of pinned facts</span>
      </div>
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-soft"
        role="meter"
        aria-label="Learned notes against the memory cap"
        aria-valuemin={0}
        aria-valuemax={capTokens}
        aria-valuenow={learnedTokens}
      >
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function NoteRow({
  note,
  maxChars,
  busy,
  onSave,
  onDelete,
  extra,
  meta,
}: {
  note: PublicMemoryNote;
  maxChars: number;
  busy: boolean;
  onSave: (text: string) => Promise<boolean>;
  onDelete: () => void;
  extra?: React.ReactNode;
  meta?: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.text);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- keep the draft in step with the saved text while not editing
  useEffect(() => { if (!editing) setText(note.text); }, [note.text, editing]);
  return (
    <li className="flex flex-col gap-2 rounded-lg border border-line2 p-3 text-sm">
      {editing ? (
        <>
          <Textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={maxChars} aria-label="Note text" />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy || !text.trim()} onClick={async () => { if (await onSave(text)) setEditing(false); }}><Check className="size-4" /> Save</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(false)}>Cancel</Button>
            <span className="text-xs text-muted-foreground">≈{estimateTokens(text)} tokens · {text.trim().length}/{maxChars}</span>
          </div>
        </>
      ) : (
        <>
          <p className="whitespace-pre-wrap">{note.text}</p>
          {note.reason && <p className="text-muted-foreground">Why: {note.reason}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {extra}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)} aria-label="Edit"><Pencil className="size-4" /> Edit</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete} aria-label="Delete"><Trash2 className="size-4" /> {note.status === "pending" ? "Discard" : "Delete"}</Button>
            <span className="ml-auto text-xs text-muted-foreground">≈{note.tokens} tokens{meta ? ` · ${meta}` : ""}</span>
          </div>
        </>
      )}
    </li>
  );
}

function expiryText(n: PublicMemoryNote): string | null {
  if (n.lastUsedDaysAgo === null || n.expiresInDays === null) return null;
  const used = n.lastUsedDaysAgo === 0 ? "used today" : `last used ${n.lastUsedDaysAgo} day${n.lastUsedDaysAgo === 1 ? "" : "s"} ago`;
  const left = n.expiresInDays === 0 ? "forgotten at the next cycle unless used" : `kept ${n.expiresInDays} more day${n.expiresInDays === 1 ? "" : "s"} if unused`;
  return `${used} · ${left}`;
}

export function MemoryTab({ agentId, onChanged }: { agentId: string; onChanged?: () => void }) {
  const [memory, setMemory] = useState<PublicAgentMemory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newFact, setNewFact] = useState("");
  const [cap, setCap] = useState("");
  const [expiry, setExpiry] = useState("");

  const load = useCallback(async () => {
    try {
      const m = await fetchJson<PublicAgentMemory>(`/api/agents/${agentId}/memory`);
      setMemory(m);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the memory.");
    }
  }, [agentId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
    const t = setInterval(() => void load(), 15_000); // cycles propose notes and expire them
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!memory) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refill the inputs when the saved settings change
    setCap(String(memory.capTokens));
    setExpiry(String(memory.expiryDays));
  }, [memory?.capTokens, memory?.expiryDays]); // eslint-disable-line react-hooks/exhaustive-deps

  async function update(body: Update, ok: string): Promise<boolean> {
    setBusy(true);
    try {
      const res = await fetch(`/api/agents/${agentId}/memory`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(out.error ?? "That didn't work");
        return false;
      }
      setMemory(out as PublicAgentMemory);
      toast.success(ok);
      onChanged?.();
      window.dispatchEvent(new Event(SHELL_REFRESH_EVENT)); // the Agents badge counts waiting notes
      return true;
    } finally {
      setBusy(false);
    }
  }

  if (error && !memory) return <p className="text-sm text-status-bad">{error}</p>;
  if (!memory) return <p className="text-sm text-muted-foreground">Loading…</p>;

  const capNum = Number(cap);
  const expiryNum = Number(expiry);
  const settingsChanged = capNum !== memory.capTokens || expiryNum !== memory.expiryDays;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader><CardTitle>Memory size</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          <SizeMeter memory={memory} />
          <p className="text-muted-foreground">
            Every cycle starts with the pinned facts and learned notes below, nothing else. Task history and logs
            aren&apos;t memory; the agent looks them up when it needs them. Learned notes have a hard size cap, and a note no
            cycle uses for {memory.expiryDays} days is forgotten (long enough for work that comes round monthly).{" "}
            {memory.requireApproval
              ? "New notes wait for your approval here first."
              : "The agent saves and corrects its learned notes itself, listed in each cycle's actions; to approve them first, turn on “Ask me before saving memory notes” in the agent's settings."}
          </p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void update({ capTokens: capNum, expiryDays: expiryNum }, "Memory settings saved");
            }}
          >
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">Cap (tokens)</span>
              <Input type="number" className="w-32" min={MIN_MEMORY_CAP_TOKENS} max={MAX_MEMORY_CAP_TOKENS} step={100} value={cap} onChange={(e) => setCap(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">Forget after (days unused)</span>
              <Input type="number" className="w-32" min={MIN_MEMORY_EXPIRY_DAYS} max={MAX_MEMORY_EXPIRY_DAYS} value={expiry} onChange={(e) => setExpiry(e.target.value)} />
            </label>
            <Button type="submit" variant="outline" disabled={busy || !settingsChanged || !Number.isInteger(capNum) || !Number.isInteger(expiryNum)}>Save</Button>
          </form>
        </CardContent>
      </Card>

      {memory.pending.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Waiting for approval ({memory.pending.length})</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p className="text-muted-foreground">The agent wants to remember these, and uses them once you approve them. Approved notes count toward the cap.</p>
            <ul className="flex flex-col gap-2">
              {memory.pending.map((n) => {
                const fits = memory.usage.learnedTokens + n.tokens <= memory.capTokens;
                return (
                  <NoteRow
                    key={n.id}
                    note={n}
                    maxChars={MAX_NOTE_CHARS}
                    busy={busy}
                    onSave={(text) => update({ approve: [{ id: n.id, text }] }, "Edited and saved to memory")}
                    onDelete={() => void update({ delete: [n.id] }, "Discarded")}
                    meta={fits ? null : "over the cap: delete or shorten notes first"}
                    extra={<Button size="sm" disabled={busy || !fits} onClick={() => void update({ approve: [n.id] }, "Saved to memory")}><Check className="size-4" /> Approve</Button>}
                  />
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><Pin className="size-4" /> Pinned facts ({memory.pinned.length})</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          <p className="text-muted-foreground">Yours: always loaded, never expire, and the agent can’t change them. E.g. “Use the Stripe connector for anything about payments” or “Brand colours are #0B3D91 and #F2A900”.</p>
          {memory.pinned.length > 0 && (
            <ul className="flex flex-col gap-2">
              {memory.pinned.map((n) => (
                <NoteRow
                  key={n.id}
                  note={n}
                  maxChars={MAX_PINNED_CHARS}
                  busy={busy}
                  onSave={(text) => update({ edit: [{ id: n.id, text }] }, "Saved")}
                  onDelete={() => { if (window.confirm("Delete this pinned fact?")) void update({ delete: [n.id] }, "Deleted"); }}
                />
              ))}
            </ul>
          )}
          <form
            className="flex flex-col gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await update({ addPinned: [newFact] }, "Pinned")) setNewFact("");
            }}
          >
            <Textarea placeholder="Add a pinned fact…" value={newFact} onChange={(e) => setNewFact(e.target.value)} maxLength={MAX_PINNED_CHARS} aria-label="New pinned fact" />
            <div><Button type="submit" size="sm" disabled={busy || !newFact.trim()}><Plus className="size-4" /> Pin fact</Button></div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Learned notes ({memory.notes.length})</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          {memory.notes.length === 0 ? (
            <p className="text-muted-foreground">
              None yet. {memory.requireApproval ? "The agent proposes a note when it learns something worth keeping; you approve it here." : "The agent saves a note when it learns something worth keeping. You can edit or delete it here."}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {memory.notes.map((n) => (
                <NoteRow
                  key={n.id}
                  note={n}
                  maxChars={MAX_NOTE_CHARS}
                  busy={busy}
                  onSave={(text) => update({ edit: [{ id: n.id, text }] }, "Saved")}
                  onDelete={() => void update({ delete: [n.id] }, "Forgotten")}
                  meta={expiryText(n)}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <details className="rounded-lg border border-line2 p-3 text-sm">
        <summary className="cursor-pointer text-muted-foreground">What the next cycle sees</summary>
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-soft p-2 text-xs">{memory.block}</pre>
      </details>
      {error && <p className="flex items-center gap-1 text-xs text-status-bad"><X className="size-3" /> {error}</p>}
    </div>
  );
}

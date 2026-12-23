"use client";
// Settings → Preferences: the user's output style profile (src/lib/user-preferences.ts) — how
// they like commit messages, PR titles/bodies, final summaries and tone written. View, edit,
// add and delete preferences, switch learning/injection off, and set the token budget.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { confirm } from "@/components/ui/confirm-dialog";
import {
  MAX_PREFERENCE_CHARS,
  MAX_PREFERENCE_TOKEN_BUDGET,
  PREFERENCE_CATEGORIES,
  PREFERENCE_CATEGORY_LABELS,
  type PreferenceCategory,
} from "@/lib/user-preferences";

interface Preference {
  id: string;
  text: string;
  category: string;
  source: string;
  sourceTaskIds: string[];
  timesConfirmed: number;
  updatedAt: string;
}

interface Profile {
  user: string;
  enabled: boolean;
  tokenBudget: number;
  maxPreferences: number;
  preferences: Preference[];
}

const selectClass = "h-9 touch:h-10 max-w-full rounded-md border border-input bg-transparent px-2 text-sm";
const label = (c: string) => PREFERENCE_CATEGORY_LABELS[c as PreferenceCategory] ?? c;

export default function PreferencesPage() {
  const [data, setData] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [newText, setNewText] = useState("");
  const [newCategory, setNewCategory] = useState<PreferenceCategory>("summary");
  const [editing, setEditing] = useState<{ id: string; text: string; category: string } | null>(null);
  const [budget, setBudget] = useState("");

  const load = useCallback(async () => {
    const res = await fetch("/api/preferences");
    if (!res.ok) return;
    const p = (await res.json()) as Profile;
    setData(p);
    setBudget(String(p.tokenBudget));
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
  useEffect(() => { void load(); }, [load]);

  async function call(url: string, method: string, body?: unknown): Promise<unknown | null> {
    setBusy(true);
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error((json as { error?: string } | null)?.error || "Failed to save");
        return null;
      }
      await load();
      return json ?? {};
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    const text = newText.trim();
    if (!text) return;
    const res = (await call("/api/preferences", "POST", { text, category: newCategory })) as { replaced?: string[] } | null;
    if (res) {
      setNewText("");
      toast.success(res.replaced?.length ? `Preference saved (replaced ${res.replaced.length} older one${res.replaced.length > 1 ? "s" : ""})` : "Preference saved");
    }
  }

  async function remove(p: Preference) {
    const ok = await confirm({ title: "Delete preference", description: `Delete "${p.text}"?`, confirmLabel: "Delete" });
    if (ok) await call(`/api/preferences/${p.id}`, "DELETE");
  }

  if (!data) return <div className="h-32 bg-muted rounded animate-pulse" />;

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle id="preferences-toggle" className="text-base scroll-mt-24">Learn and use my preferences</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Switch
              id="preferences-enabled"
              checked={data.enabled}
              disabled={busy}
              onCheckedChange={(on) => void call("/api/preferences", "PATCH", { enabled: on })}
            />
            <Label htmlFor="preferences-enabled">{data.enabled ? "On" : "Off"}</Label>
          </div>
          <p className="text-sm text-muted-foreground">
            How you like commit messages, pull requests, final summaries and tone written. Learned in the background when
            your review feedback or a message is about style, or when you edit a PR title or description the agent wrote.
            Only the relevant ones are added to each task (commit and PR preferences only when the task pushes code), in at
            most {data.tokenBudget} tokens. At most {data.maxPreferences} are kept; a newer preference replaces an older one
            it conflicts with. {!data.enabled && "Preferences are off: nothing is learned or added to tasks."}
          </p>
          {data.user === "local" && (
            <p className="text-xs text-muted-foreground">Sign-in is off, so this is the shared profile every task uses.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="preferences-list" className="text-base scroll-mt-24 flex items-center gap-2">
            Preferences <Badge variant="secondary">{data.preferences.length}/{data.maxPreferences}</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {data.preferences.length === 0 ? (
            <p className="text-sm text-muted-foreground italic">No preferences yet. Add one below, or tell the assistant (&quot;always keep summaries short&quot;).</p>
          ) : (
            <ul className="flex flex-col divide-y">
              {data.preferences.map((p) => (
                <li key={p.id} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-2">
                  {editing?.id === p.id ? (
                    <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center">
                      <Input value={editing.text} maxLength={MAX_PREFERENCE_CHARS} onChange={(e) => setEditing({ ...editing, text: e.target.value })} className="h-9 flex-1" aria-label="Preference text" />
                      <select value={editing.category} onChange={(e) => setEditing({ ...editing, category: e.target.value })} className={selectClass} aria-label="Category">
                        {PREFERENCE_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}
                      </select>
                      <div className="flex gap-1">
                        <Button size="sm" variant="ghost" disabled={busy} aria-label="Save preference" onClick={async () => {
                          if (await call(`/api/preferences/${p.id}`, "PATCH", { text: editing.text, category: editing.category })) setEditing(null);
                        }}>
                          <Check className="size-3.5" />
                        </Button>
                        <Button size="sm" variant="ghost" aria-label="Cancel" onClick={() => setEditing(null)}><X className="size-3.5" /></Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-sm break-words">{p.text}</span>
                        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Badge variant="outline" className="text-[10px]">{label(p.category)}</Badge>
                          <span>{p.source === "user" ? "added by you" : "learned"}</span>
                          {p.timesConfirmed > 0 && <span>· confirmed {p.timesConfirmed}×</span>}
                          {p.sourceTaskIds.length > 0 && (
                            <Link href={`/tasks/${p.sourceTaskIds[p.sourceTaskIds.length - 1]}`} className="underline underline-offset-2">source task</Link>
                          )}
                        </span>
                      </div>
                      <div className="flex shrink-0 gap-0.5">
                        <Button size="sm" variant="ghost" disabled={busy} aria-label="Edit" title="Edit" onClick={() => setEditing({ id: p.id, text: p.text, category: p.category })}>
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} aria-label="Delete" title="Delete" onClick={() => void remove(p)}>
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              value={newText}
              maxLength={MAX_PREFERENCE_CHARS}
              placeholder="e.g. Use Conventional Commits (feat:, fix:) in the imperative."
              onChange={(e) => setNewText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void add(); }}
              className="h-9 flex-1"
              aria-label="New preference"
            />
            <select value={newCategory} onChange={(e) => setNewCategory(e.target.value as PreferenceCategory)} className={selectClass} aria-label="New preference category">
              {PREFERENCE_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}
            </select>
            <Button size="sm" disabled={busy || !newText.trim()} onClick={() => void add()}>
              <Plus className="size-3.5" /> Add
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="preferences-budget" className="text-base scroll-mt-24">Preference budget</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">
            The most tokens the preference section may add to one task&apos;s prompt (0 adds nothing). Applies to every user.
          </p>
          <div className="flex items-center gap-2">
            <Label htmlFor="preferences-budget-input">Tokens per task</Label>
            <Input
              id="preferences-budget-input"
              type="number"
              min={0}
              max={MAX_PREFERENCE_TOKEN_BUDGET}
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              className="h-9 w-28"
            />
            <Button size="sm" variant="outline" disabled={busy || budget === String(data.tokenBudget)}
              onClick={async () => { if (await call("/api/preferences", "PATCH", { tokenBudget: Number(budget) })) toast.success("Budget saved"); }}>
              Save
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

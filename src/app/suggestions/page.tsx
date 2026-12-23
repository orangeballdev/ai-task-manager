"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Check, Clock, X, Lightbulb } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import type { PublicSuggestion, SuggestionSettings } from "@/lib/rule-suggestions-store";

// Suggestions: repeated request-changes feedback turned into a suggested permanent rule
// (src/lib/rule-suggestions.ts). Same service layer as /api/v1/suggestions and the MCP tools.

type View = "pending" | "snoozed" | "accepted" | "dismissed";
type Destination = "repo_context" | "skill" | "preference";

const VIEWS: { id: View; label: string }[] = [
  { id: "pending", label: "Pending" },
  { id: "snoozed", label: "Snoozed" },
  { id: "accepted", label: "Accepted" },
  { id: "dismissed", label: "Dismissed" },
];

const DESTINATION_LABELS: Record<Destination, string> = {
  repo_context: "Repo default context",
  skill: "Skill",
  preference: "My output preferences",
};

/** Mirrors CONTEXT_WARN_CHARS in src/lib/rule-suggestions.ts. */
const CONTEXT_WARN_CHARS = 2000;

export default function SuggestionsPage() {
  const [view, setView] = useState<View>("pending");
  const [settings, setSettings] = useState<SuggestionSettings | null>(null);
  const [suggestions, setSuggestions] = useState<PublicSuggestion[] | null>(null);

  const load = useCallback(async (v: View) => {
    try {
      const data = await fetchJson<{ settings: SuggestionSettings; suggestions: PublicSuggestion[] }>(`/api/suggestions?status=${v}`);
      setSettings(data.settings);
      setSuggestions(data.suggestions);
    } catch {
      toast.error("Couldn't load suggestions");
      setSuggestions([]);
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
  useEffect(() => { void load(view); }, [view, load]);

  async function saveSettings(patch: Partial<SuggestionSettings>) {
    const res = await fetch("/api/suggestions", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast.error(data.error ?? "Couldn't save"); return; }
    setSettings(data);
    toast.success("Saved");
  }

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-80">
          <h1 className="text-2xl font-bold">Suggested rules</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            When you request the same kind of change on several tasks, it&apos;s suggested here as a permanent rule, so the
            agents follow it without being told again. Accept one to add it to the repo&apos;s default context, a{" "}
            <Link href="/skills" className="underline underline-offset-2">skill</Link> or your{" "}
            <Link href="/settings/preferences" className="underline underline-offset-2">output preferences</Link>.
          </p>
        </div>
        {settings && (
          <div className="flex items-center gap-4 text-sm">
            <label className="flex items-center gap-2">
              <Switch checked={settings.enabled} onCheckedChange={(v) => void saveSettings({ enabled: v })} aria-label="Suggest rules" />
              Suggest rules
            </label>
            <label className="flex items-center gap-2">
              After
              <Input
                type="number"
                min={2}
                max={20}
                defaultValue={settings.threshold}
                key={settings.threshold}
                className="w-16 h-8"
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (n !== settings.threshold) void saveSettings({ threshold: n });
                }}
              />
              tasks
            </label>
          </div>
        )}
      </div>

      <div className="flex gap-2">
        {VIEWS.map((v) => (
          <Button key={v.id} size="sm" variant={view === v.id ? "default" : "outline"} onClick={() => setView(v.id)}>
            {v.label}
          </Button>
        ))}
      </div>

      {suggestions === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : suggestions.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground flex flex-col items-center gap-2">
            <Lightbulb className="size-6" />
            {view === "pending"
              ? `Nothing to suggest yet. A suggestion appears once similar feedback has come up on ${settings?.threshold ?? 3} different tasks.`
              : `No ${view} suggestions.`}
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {suggestions.map((s) => (
            <SuggestionCard key={s.id} s={s} onDone={() => void load(view)} />
          ))}
        </div>
      )}
    </div>
  );
}

function SuggestionCard({ s, onDone }: { s: PublicSuggestion; onDone: () => void }) {
  const actionable = s.status === "pending" || s.status === "snoozed";
  const [rule, setRule] = useState(s.rule ?? "");
  const [destination, setDestination] = useState<Destination>((s.recommended.destination as Destination) ?? "skill");
  const [repoUrl, setRepoUrl] = useState(s.recommended.repoUrl ?? "");
  const [skillName, setSkillName] = useState(s.recommended.skillName ?? "");
  const [busy, setBusy] = useState(false);

  const projected = destination === "repo_context" && s.recommended.currentContextChars != null ? s.recommended.currentContextChars + rule.length + 3 : null;

  async function act(action: "accept" | "dismiss" | "snooze", body: Record<string, unknown> = {}) {
    setBusy(true);
    try {
      const res = await fetch(`/api/suggestions/${s.id}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? "Failed"); return; }
      if (action === "accept") {
        const a = data.applied as { outcome: string; target: string; warning: string | null };
        toast.success(a.outcome === "unchanged" ? `Already in ${a.target}, nothing to add` : `Rule ${a.outcome === "replaced" ? "updated" : "added"} in ${a.target}`);
        if (a.warning) toast.warning(a.warning, { duration: 10_000 });
      } else {
        toast.success(action === "dismiss" ? "Dismissed" : "Snoozed for a week");
      }
      onDone();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{s.title || "Suggested rule"}</CardTitle>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="secondary">{s.taskCount} tasks</Badge>
            {s.repos.length > 0 && <span>{s.repos.join(", ")}</span>}
            {s.status === "snoozed" && s.snoozedUntil && <span>snoozed until {new Date(s.snoozedUntil).toLocaleDateString()}</span>}
            {s.status === "dismissed" && s.resurfacesAtCount != null && <span>comes back at {s.resurfacesAtCount} tasks</span>}
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {actionable ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`rule-${s.id}`}>Rule</Label>
              <Textarea id={`rule-${s.id}`} value={rule} onChange={(e) => setRule(e.target.value)} rows={2} maxLength={200} />
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`dest-${s.id}`}>Add to</Label>
                <select
                  id={`dest-${s.id}`}
                  value={destination}
                  onChange={(e) => setDestination(e.target.value as Destination)}
                  className="h-9 touch:h-10 max-w-full rounded-md border bg-background px-2 text-sm"
                >
                  {(Object.keys(DESTINATION_LABELS) as Destination[]).map((d) => (
                    <option key={d} value={d}>{DESTINATION_LABELS[d]}{d === s.recommended.destination ? " (recommended)" : ""}</option>
                  ))}
                </select>
              </div>
              {destination === "repo_context" && (
                <div className="flex flex-col gap-1.5 grow min-w-60">
                  <Label htmlFor={`repo-${s.id}`}>Saved repository</Label>
                  <Input id={`repo-${s.id}`} value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} placeholder="https://github.com/acme/api.git" />
                </div>
              )}
              {destination === "skill" && (
                <div className="flex flex-col gap-1.5 grow min-w-60">
                  <Label htmlFor={`skill-${s.id}`}>Skill (existing to append to, or a new name)</Label>
                  <Input id={`skill-${s.id}`} value={skillName} onChange={(e) => setSkillName(e.target.value)} />
                </div>
              )}
            </div>
            {s.recommended.reason && <p className="text-xs text-muted-foreground">{s.recommended.reason}</p>}
            {projected != null && projected > CONTEXT_WARN_CHARS && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                This repo&apos;s default context would be about {projected} characters. It is sent with every task on the repo, so consider trimming it.
              </p>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">{s.rule}</p>
            {s.appliedTo && (
              <p className="text-xs text-muted-foreground">
                Added to {DESTINATION_LABELS[(s.appliedTo.destination as Destination) ?? "skill"] ?? String(s.appliedTo.destination)}: {String(s.appliedTo.target)}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">Your comments</p>
          <ul className="flex flex-col gap-1 text-sm">
            {s.comments.map((c) => (
              <li key={c.id} className="flex flex-wrap gap-x-2">
                <span>&ldquo;{c.text}&rdquo;</span>
                <Link href={c.taskPath} className="text-xs text-muted-foreground underline underline-offset-2">{c.taskTitle}</Link>
              </li>
            ))}
          </ul>
        </div>

        {actionable && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || !rule.trim()}
              onClick={() => void act("accept", { rule, destination, ...(destination === "repo_context" && { repoUrl }), ...(destination === "skill" && { skillName }) })}
            >
              <Check className="size-4 mr-1.5" />Accept
            </Button>
            {s.status === "pending" && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void act("snooze", { days: 7 })}>
                <Clock className="size-4 mr-1.5" />Snooze a week
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("dismiss")}>
              <X className="size-4 mr-1.5" />Dismiss
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

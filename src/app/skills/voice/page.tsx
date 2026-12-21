"use client";
// Skills → Voice: the built-in writing-style skill (src/lib/voice.ts). Guide (view/edit with a
// size meter against the ~1 page limit), Set up (onboarding questions + samples → draft),
// Learn (before/after → a proposed rule in the Inbox), Rules (pending proposals) and History
// (changelog with rollback). Data: /api/voice*.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { AlertTriangle, ArrowLeft, History, Lock, PenLine, RotateCcw, Sparkles, Wand2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { confirm } from "@/components/ui/confirm-dialog";
import { MarkdownContent } from "@/components/MarkdownContent";
import { fetchJson } from "@/lib/fetch-json";
import {
  MAX_SAMPLES,
  MIN_SAMPLES,
  VOICE_QUESTIONS,
  lineDiff,
  voiceSize,
  type DiffLine,
} from "@/lib/voice";
import type { PublicVoice, PublicVoiceSuggestion, VoiceDraft, LearnOutcome } from "@/lib/voice-store";

type Tab = "guide" | "setup" | "learn" | "rules" | "history";
const TABS: Tab[] = ["guide", "setup", "learn", "rules", "history"];

async function sendJson<T>(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: T & { error?: string } }> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  return { ok: res.ok, data };
}

const SOURCE_LABELS: Record<string, string> = {
  onboarding: "Onboarding",
  edit: "Edited",
  learned: "Learned",
  rollback: "Rollback",
  agent: "Agent",
};

function SizeMeter({ content }: { content: string }) {
  const size = voiceSize(content);
  const pct = Math.min(100, size.percent);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          {size.chars.toLocaleString()} / {size.limit.toLocaleString()} characters · ≈{size.tokens.toLocaleString()} tokens per task
        </span>
        <span className={size.over ? "text-status-bad font-medium" : ""}>{size.percent}% of a page</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden" aria-hidden="true">
        <div className={`h-full ${size.over ? "bg-status-bad" : size.percent > 80 ? "bg-status-needs" : "bg-status-ok"}`} style={{ width: `${pct}%` }} />
      </div>
      {size.warning && (
        <p className="text-xs text-status-bad flex gap-1.5 items-start">
          <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
          {size.warning}
        </p>
      )}
    </div>
  );
}

function Diff({ lines }: { lines: DiffLine[] }) {
  const changed = lines.some((l) => l.type !== "same");
  if (!changed) return <p className="text-xs text-muted-foreground">No changes.</p>;
  return (
    <pre className="text-xs font-mono whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 max-h-80 overflow-auto">
      {lines.map((l, i) => (
        <div key={i} className={l.type === "add" ? "text-status-ok" : l.type === "del" ? "text-status-bad line-through" : "text-muted-foreground"}>
          {l.type === "add" ? "+ " : l.type === "del" ? "- " : "  "}
          {l.text}
        </div>
      ))}
    </pre>
  );
}

// ---------------------------------------------------------------------------
// Guide
// ---------------------------------------------------------------------------

function GuideTab({ voice, onSaved }: { voice: PublicVoice; onSaved: (v: PublicVoice) => void }) {
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState(voice.skill.content);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      const r = await sendJson<PublicVoice>("/api/voice", "PUT", { content, note: note || "Edited", source: "edit" });
      if (!r.ok) return void toast.error(r.data.error ?? "Couldn't save");
      toast.success(`Saved as v${r.data.version}`);
      onSaved(r.data);
      setEditing(false);
      setNote("");
    } finally {
      setSaving(false);
    }
  }

  if (!voice.configured && !editing) {
    return (
      <Card className="px-4 py-8 items-center text-center gap-3">
        <Sparkles className="size-6 text-muted-foreground" />
        <p className="text-sm text-muted-foreground max-w-lg">
          Your Voice skill is empty. Answer a few questions and paste 3–5 things you&apos;ve written, and a one-page guide to how you
          write is drafted for you.
        </p>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => window.dispatchEvent(new CustomEvent("voice-tab", { detail: "setup" }))}>
            <Wand2 className="size-4 mr-1.5" />Set up my voice
          </Button>
          <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Write it myself</Button>
        </div>
      </Card>
    );
  }

  return (
    <Card className="px-4 py-4 gap-3">
      <SizeMeter content={editing ? content : voice.skill.content} />
      {editing ? (
        <>
          <Textarea rows={18} value={content} onChange={(e) => setContent(e.target.value)} className="text-sm font-mono" aria-label="Voice guide" />
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1 flex-1 min-w-48">
              <Label htmlFor="voice-note" className="text-xs">Changelog note</Label>
              <Input id="voice-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Friendlier sign-offs" />
            </div>
            <Button variant="ghost" onClick={() => { setEditing(false); setContent(voice.skill.content); }} disabled={saving}>Cancel</Button>
            <Button onClick={save} disabled={saving || content === voice.skill.content}>{saving ? "Saving…" : "Save new version"}</Button>
          </div>
        </>
      ) : (
        <>
          <div className="text-sm"><MarkdownContent content={voice.skill.content} /></div>
          <div>
            <Button size="sm" variant="outline" onClick={() => { setContent(voice.skill.content); setEditing(true); }}>
              <PenLine className="size-3.5 mr-1.5" />Edit
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Set up (onboarding)
// ---------------------------------------------------------------------------

function SetupTab({ voice, onSaved }: { voice: PublicVoice; onSaved: (v: PublicVoice) => void }) {
  const [step, setStep] = useState<"questions" | "samples" | "draft">("questions");
  const [answers, setAnswers] = useState<Record<string, string>>(voice.onboarding?.answers ?? {});
  const [samples, setSamples] = useState<string[]>(() => {
    const s = voice.onboarding?.samples ?? [];
    return s.length >= MIN_SAMPLES ? s : [...s, ...Array(MIN_SAMPLES - s.length).fill("")];
  });
  const [draft, setDraft] = useState<VoiceDraft | null>(null);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);

  const filledSamples = samples.filter((s) => s.trim()).length;
  const answered = VOICE_QUESTIONS.filter((q) => answers[q.id]?.trim()).length;

  async function makeDraft() {
    setBusy(true);
    try {
      const r = await sendJson<VoiceDraft>("/api/voice/onboarding", "POST", { answers, samples: samples.filter((s) => s.trim()) });
      if (!r.ok) return void toast.error(r.data.error ?? "Couldn't draft it");
      setDraft(r.data);
      setContent(r.data.content);
      setStep("draft");
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (voice.configured) {
      const ok = await confirm({
        title: "Replace your Voice skill?",
        description: "The draft replaces the current guide. The current version stays in History, so you can roll back.",
        confirmLabel: "Replace",
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const r = await sendJson<PublicVoice>("/api/voice", "PUT", { content, source: "onboarding", note: "Onboarding" });
      if (!r.ok) return void toast.error(r.data.error ?? "Couldn't save");
      toast.success(`Voice saved (v${r.data.version})`);
      onSaved(r.data);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="px-4 py-4 gap-4">
      <div className="flex gap-2 text-xs">
        {(["questions", "samples", "draft"] as const).map((s, i) => (
          <span key={s} className={`rounded-md px-2 py-0.5 ${step === s ? "bg-pill font-medium" : "text-muted-foreground"}`}>
            {i + 1}. {s === "questions" ? `Questions (${answered}/${VOICE_QUESTIONS.length})` : s === "samples" ? `Samples (${filledSamples})` : "Draft"}
          </span>
        ))}
      </div>

      {step === "questions" && (
        <div className="flex flex-col gap-4 max-w-3xl">
          {VOICE_QUESTIONS.map((q) => (
            <div key={q.id} className="flex flex-col gap-1.5">
              <Label htmlFor={`q-${q.id}`}>{q.question}</Label>
              <Textarea id={`q-${q.id}`} rows={2} value={answers[q.id] ?? ""} placeholder={q.hint} className="text-sm"
                onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))} />
            </div>
          ))}
          <div><Button onClick={() => setStep("samples")}>Next: writing samples</Button></div>
        </div>
      )}

      {step === "samples" && (
        <div className="flex flex-col gap-4 max-w-3xl">
          <p className="text-sm text-muted-foreground">
            Paste {MIN_SAMPLES}–{MAX_SAMPLES} things you&apos;ve written and were happy with — emails, posts, support replies. Remove anything private.
          </p>
          {samples.map((s, i) => (
            <div key={i} className="flex flex-col gap-1.5">
              <Label htmlFor={`sample-${i}`}>Sample {i + 1}</Label>
              <Textarea id={`sample-${i}`} rows={5} value={s} className="text-sm"
                onChange={(e) => setSamples((list) => list.map((x, j) => (j === i ? e.target.value : x)))} />
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" onClick={() => setStep("questions")}>Back</Button>
            {samples.length < MAX_SAMPLES && <Button variant="outline" onClick={() => setSamples((l) => [...l, ""])}>Add a sample</Button>}
            <Button onClick={makeDraft} disabled={busy || (answered === 0 && filledSamples === 0)}>
              <Wand2 className="size-4 mr-1.5" />{busy ? "Drafting…" : "Draft my voice"}
            </Button>
          </div>
          {filledSamples < MIN_SAMPLES && <p className="text-xs text-muted-foreground">Fewer than {MIN_SAMPLES} samples works, but the draft will be vaguer.</p>}
        </div>
      )}

      {step === "draft" && draft && (
        <div className="flex flex-col gap-3">
          {draft.warnings.map((w) => (
            <p key={w} className="text-xs text-status-needs flex gap-1.5"><AlertTriangle className="size-3.5 shrink-0 mt-0.5" />{w}</p>
          ))}
          <p className="text-xs text-muted-foreground">{draft.model ? `Drafted by ${draft.model}.` : "Laid out from your answers."} Edit anything, then save.</p>
          <SizeMeter content={content} />
          <Textarea rows={18} value={content} onChange={(e) => setContent(e.target.value)} className="text-sm font-mono" aria-label="Draft voice guide" />
          {voice.configured && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">Compare with the current guide</summary>
              <div className="mt-2"><Diff lines={lineDiff(voice.skill.content, content)} /></div>
            </details>
          )}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => setStep("samples")} disabled={busy}>Back</Button>
            <Button onClick={save} disabled={busy || !content.trim()}>{busy ? "Saving…" : voice.configured ? "Replace my voice" : "Save my voice"}</Button>
          </div>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Learn from an edit
// ---------------------------------------------------------------------------

function LearnTab({ onProposed }: { onProposed: () => void }) {
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LearnOutcome | null>(null);
  const diff = useMemo(() => (before.trim() && after.trim() ? lineDiff(before, after) : null), [before, after]);

  async function propose() {
    setBusy(true);
    setResult(null);
    try {
      const r = await sendJson<LearnOutcome>("/api/voice/suggestions", "POST", { before: before || null, after: after || null, feedback: feedback || null });
      if (!r.ok) return void toast.error(r.data.error ?? "Couldn't learn from it");
      setResult(r.data);
      if (r.data.proposed) onProposed();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="px-4 py-4 gap-3">
      <p className="text-sm text-muted-foreground">
        Paste text an agent wrote for you and your edited version. The change is turned into one short rule, which waits in
        your <Link href="/inbox" className="underline underline-offset-2">Inbox</Link> for approval before it&apos;s added. Request-changes feedback on
        tasks labelled <code>external-comms</code> is learned from the same way.
      </p>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="learn-before">As written</Label>
          <Textarea id="learn-before" rows={10} value={before} onChange={(e) => setBefore(e.target.value)} className="text-sm" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="learn-after">Your version</Label>
          <Textarea id="learn-after" rows={10} value={after} onChange={(e) => setAfter(e.target.value)} className="text-sm" />
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="learn-feedback">Anything to add? (optional)</Label>
        <Input id="learn-feedback" value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="e.g. too stiff — I'd never say 'kindly'" />
      </div>
      {diff && <details className="text-sm"><summary className="cursor-pointer text-muted-foreground">Show the diff</summary><div className="mt-2"><Diff lines={diff} /></div></details>}
      <div>
        <Button onClick={propose} disabled={busy || (!(before.trim() && after.trim()) && !feedback.trim())}>
          <Sparkles className="size-4 mr-1.5" />{busy ? "Thinking…" : "Propose a rule"}
        </Button>
      </div>
      {result && (
        result.proposed ? (
          <div className="rounded-md border border-border p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Proposed: “{result.suggestion.rule}”</span>
            {result.suggestion.reason && <span className="text-muted-foreground">{result.suggestion.reason}</span>}
            <span className="text-xs text-muted-foreground">Waiting for your approval in the Rules tab and the <Link href="/inbox" className="underline">Inbox</Link>.</span>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{result.reason}</p>
        )
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Pending rules
// ---------------------------------------------------------------------------

function RuleCard({ s, onDecided }: { s: PublicVoiceSuggestion; onDecided: () => void }) {
  const [rule, setRule] = useState(s.rule);
  const [busy, setBusy] = useState(false);
  async function decide(action: "approve" | "dismiss") {
    setBusy(true);
    try {
      const r = await sendJson<{ version?: number }>(`/api/voice/suggestions/${s.id}`, "POST", { action, rule: action === "approve" ? rule : undefined });
      if (!r.ok) return void toast.error(r.data.error ?? "Couldn't save");
      toast.success(action === "approve" ? `Added to your voice (v${r.data.version})` : "Dismissed");
      onDecided();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="px-4 py-3 gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="secondary">{s.origin === "feedback" ? "From feedback" : "From an edit"}</Badge>
        {s.taskId && <Link href={`/tasks/${s.taskId}`} className="underline underline-offset-2">Task</Link>}
        <span>{new Date(s.createdAt).toLocaleString()}</span>
      </div>
      <Input value={rule} onChange={(e) => setRule(e.target.value)} aria-label="Rule" />
      {s.reason && <p className="text-xs text-muted-foreground">{s.reason}</p>}
      {s.before && s.after ? (
        <details className="text-sm"><summary className="cursor-pointer text-muted-foreground text-xs">The edit</summary><div className="mt-2"><Diff lines={lineDiff(s.before, s.after)} /></div></details>
      ) : s.feedback ? (
        <p className="text-xs text-muted-foreground whitespace-pre-wrap">Feedback: {s.feedback}</p>
      ) : null}
      <div className="flex gap-2">
        <Button size="sm" onClick={() => decide("approve")} disabled={busy || !rule.trim()}>Save rule</Button>
        <Button size="sm" variant="ghost" onClick={() => decide("dismiss")} disabled={busy}>Dismiss</Button>
      </div>
    </Card>
  );
}

function RulesTab({ suggestions, onDecided }: { suggestions: PublicVoiceSuggestion[]; onDecided: () => void }) {
  if (!suggestions.length) return <Card className="px-4 py-8 text-center text-sm text-muted-foreground">No proposed rules waiting.</Card>;
  return <div className="flex flex-col gap-2">{suggestions.map((s) => <RuleCard key={s.id} s={s} onDecided={onDecided} />)}</div>;
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

function HistoryTab({ voice, onRolledBack }: { voice: PublicVoice; onRolledBack: (v: PublicVoice) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!voice.versions.length) return <Card className="px-4 py-8 text-center text-sm text-muted-foreground">No versions yet — they appear once the skill is saved.</Card>;

  async function rollback(version: number) {
    const ok = await confirm({
      title: `Roll back to v${version}?`,
      description: "The guide goes back to that version's text. The rollback is saved as a new version, so it can be undone.",
      confirmLabel: "Roll back",
    });
    if (!ok) return;
    const r = await sendJson<PublicVoice>("/api/voice/rollback", "POST", { version });
    if (!r.ok) return void toast.error(r.data.error ?? "Couldn't roll back");
    toast.success(`Rolled back to v${version} (saved as v${r.data.version})`);
    onRolledBack(r.data);
  }

  return (
    <Card className="px-4 py-2 gap-0">
      {voice.versions.map((v, i) => {
        const prev = voice.versions[i + 1];
        return (
          <div key={v.version} className="py-3 border-b border-border last:border-b-0 flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono font-medium">v{v.version}</span>
              <Badge variant="secondary">{SOURCE_LABELS[v.source] ?? v.source}</Badge>
              <span className="min-w-0 flex-1 break-words">{v.note}</span>
              <span className="text-xs text-muted-foreground">+{v.added} −{v.removed} · {v.chars.toLocaleString()} chars · {new Date(v.createdAt).toLocaleString()}</span>
              {v.current ? (
                <Badge variant="outline">Current</Badge>
              ) : (
                <Button size="sm" variant="outline" onClick={() => void rollback(v.version)}><RotateCcw className="size-3.5 mr-1" />Roll back</Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setOpen(open === v.version ? null : v.version)}>{open === v.version ? "Hide" : "Changes"}</Button>
            </div>
            {open === v.version && <Diff lines={lineDiff(prev?.content ?? "", v.content)} />}
          </div>
        );
      })}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function VoicePage() {
  const [voice, setVoice] = useState<PublicVoice | null>(null);
  const [suggestions, setSuggestions] = useState<PublicVoiceSuggestion[]>([]);
  // The tab picked on this page view; null = follow the URL hash (#setup, #rules, …).
  const [chosen, setChosen] = useState<Tab | null>(null);
  const [setupKey, setSetupKey] = useState(0);
  const hash = useSyncExternalStore(
    useCallback((onChange: () => void) => {
      window.addEventListener("hashchange", onChange);
      return () => window.removeEventListener("hashchange", onChange);
    }, []),
    () => window.location.hash.slice(1),
    () => "",
  );
  const tab: Tab = chosen ?? (TABS.includes(hash as Tab) ? (hash as Tab) : "guide");
  const setTab = useCallback((t: Tab) => {
    setChosen(t);
    const url = new URL(window.location.href);
    url.hash = t;
    window.history.replaceState(window.history.state, "", url);
  }, []);

  const load = useCallback(async () => {
    const [v, s] = await Promise.all([
      fetchJson<PublicVoice>("/api/voice"),
      fetchJson<{ suggestions: PublicVoiceSuggestion[] }>("/api/voice/suggestions"),
    ]);
    setVoice(v);
    setSuggestions(s.suggestions);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; setState happens after the fetch
    load().catch(() => toast.error("Failed to load your Voice skill"));
    const onTab = (e: Event) => setTab((e as CustomEvent<Tab>).detail);
    window.addEventListener("voice-tab", onTab);
    return () => window.removeEventListener("voice-tab", onTab);
  }, [load, setTab]);

  function saved(v: PublicVoice) {
    setVoice(v);
    setSetupKey((k) => k + 1);
    setTab("guide");
  }

  async function toggleAuto(autoInclude: boolean) {
    const r = await sendJson<PublicVoice>("/api/voice", "PUT", { autoInclude });
    if (!r.ok) return void toast.error(r.data.error ?? "Couldn't save");
    setVoice(r.data);
  }

  const tabs: { id: Tab; label: string }[] = [
    { id: "guide", label: "Guide" },
    { id: "setup", label: voice?.configured ? "Redo onboarding" : "Set up" },
    { id: "learn", label: "Learn from an edit" },
    { id: "rules", label: `Proposed rules${suggestions.length ? ` (${suggestions.length})` : ""}` },
    { id: "history", label: "History" },
  ];

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <Link href="/skills" className="text-xs text-muted-foreground inline-flex items-center gap-1 hover:underline w-fit"><ArrowLeft className="size-3" />Skills Library</Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-bold">Voice</h1>
          <Badge variant="secondary"><Lock />Built-in</Badge>
          {voice && voice.version > 0 && <Badge variant="outline"><History />v{voice.version}</Badge>}
        </div>
        <p className="text-sm text-muted-foreground max-w-4xl">
          A short guide to how you write, kept in the Skills Library. It&apos;s added to tasks that write external communication —
          emails, blog posts, support replies, social captions — so they sound like you. Tasks labelled <code>external-comms</code> get
          it (it&apos;s added automatically when a task looks like one); label a task <code>no-voice</code> to leave it out. Keep it to about a page:
          it rides along on every one of those tasks.
        </p>
      </div>

      {voice && (
        <Card className="px-4 py-3 flex-row flex-wrap items-center gap-3">
          <Switch checked={voice.autoInclude} onCheckedChange={(v) => void toggleAuto(v)} aria-label="Detect external-communication tasks" />
          <div className="text-sm">
            <span className="font-medium">Detect external-communication tasks</span>
            <span className="text-muted-foreground"> — {voice.autoInclude ? "tasks that look like emails, posts, replies or captions get the voice and the external-comms label." : "only tasks you label external-comms get the voice."}</span>
          </div>
        </Card>
      )}

      <div className="flex flex-wrap gap-1 border-b border-border" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
            className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === t.id ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            {t.label}
          </button>
        ))}
      </div>

      {!voice ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div hidden={tab !== "guide"}><GuideTab key={`guide-${voice.version}`} voice={voice} onSaved={saved} /></div>
          <div hidden={tab !== "setup"}><SetupTab key={`setup-${setupKey}`} voice={voice} onSaved={saved} /></div>
          <div hidden={tab !== "learn"}><LearnTab onProposed={() => void load()} /></div>
          <div hidden={tab !== "rules"}><RulesTab suggestions={suggestions} onDecided={() => void load()} /></div>
          <div hidden={tab !== "history"}><HistoryTab voice={voice} onRolledBack={(v) => { setVoice(v); setTab("guide"); }} /></div>
        </>
      )}
    </div>
  );
}

"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Bot, Plus, Zap } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AGENT_TRIGGERS, AGENT_TRIGGER_LABELS, type AgentTrigger } from "@/lib/agents";
import type { AgentDetails } from "@/lib/agents-store";
import { AgentLiveStatusWord, AgentStatusWord, CYCLE_EXPLAINER, InfoTip, formatUsd, formatWhen } from "./agent-ui";

// Agents: long-lived, goal-driven team members that own tasks (src/lib/agents.ts). Same service
// layer (src/lib/agents-store.ts) as /api/v1/agents and the MCP agent tools.

interface Draft {
  name: string;
  goal: string;
  successMetric: string;
  metricTarget: string;
  instructions: string;
  repos: string;
  schedule: string;
  triggers: AgentTrigger[];
  perCycleTokens: string;
  perWeekTokens: string;
  perGoalTokens: string;
  maxNewTasksPerCycle: string;
}

const EMPTY: Draft = {
  name: "", goal: "", successMetric: "", metricTarget: "", instructions: "", repos: "", schedule: "0 9 * * 1-5",
  triggers: ["task_failed"], perCycleTokens: "", perWeekTokens: "", perGoalTokens: "", maxNewTasksPerCycle: "3",
};

const num = (s: string) => (s.trim() === "" ? null : Number(s));

export default function AgentsPage() {
  const router = useRouter();
  const [agents, setAgents] = useState<AgentDetails[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setAgents(await fetchJson<AgentDetails[]>("/api/agents"));
    } catch {
      // A failed background refresh keeps the last list; only the first load reports it.
      setAgents((prev) => {
        if (prev === null) toast.error("Couldn't load agents");
        return prev ?? [];
      });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
    // Live status dots (Working / Idle / Needs you / Blocked) move with the worker and the Inbox.
    const t = setInterval(() => { if (document.visibilityState !== "hidden") void load(); }, 15_000);
    return () => clearInterval(t);
  }, [load]);
  // The sidebar's "New agent" links here with ?new=1.
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the query string is read on the client only
      if (new URLSearchParams(window.location.search).get("new") === "1") setCreating(true);
    } catch { /* ignore */ }
  }, []);

  async function create() {
    setBusy("create");
    try {
      const body = {
        name: draft.name,
        goal: draft.goal,
        successMetric: draft.successMetric,
        metricTarget: num(draft.metricTarget),
        instructions: draft.instructions,
        repos: draft.repos.split(/[\s,]+/).map((r) => r.trim()).filter(Boolean),
        schedule: draft.schedule.trim() || null,
        triggers: draft.triggers,
        budgets: { perCycleTokens: num(draft.perCycleTokens), perWeekTokens: num(draft.perWeekTokens), perGoalTokens: num(draft.perGoalTokens) },
        maxNewTasksPerCycle: num(draft.maxNewTasksPerCycle) ?? 3,
      };
      const res = await fetch("/api/agents", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(out.error ?? "Couldn't create the agent"); return; }
      toast.success(`Created ${out.name}`);
      setDraft(EMPTY);
      setCreating(false);
      void load();
      router.refresh(); // the sidebar's Agents section
    } finally {
      setBusy(null);
    }
  }

  async function wake(a: AgentDetails) {
    setBusy(a.id);
    try {
      const res = await fetch(`/api/agents/${a.id}/wake`, { method: "POST" });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(out.error ?? "Couldn't wake the agent");
      else toast.success(`${a.name} will run a cycle within about 30 seconds`);
      void load();
    } finally {
      setBusy(null);
    }
  }

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Agents</h1>
          <p className="text-sm text-muted-foreground max-w-2xl">
            An agent works toward a goal on a schedule. Each wake is one short cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" />: a cheap
            check for work, then — only if there is some — a planning run that queues up to a few tasks it owns, or proposals for you
            to decide. Optional token limits are hard: when one runs out the agent stops and shows as blocked.
          </p>
        </div>
        <Button onClick={() => setCreating((c) => !c)} variant={creating ? "outline" : "default"}>
          <Plus className="size-4" /> {creating ? "Cancel" : "New agent"}
        </Button>
      </div>

      {creating && (
        <Card>
          <CardHeader><CardTitle>New agent</CardTitle></CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-2">
            <div className="grid gap-1.5"><Label htmlFor="ag-name">Name</Label><Input id="ag-name" value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder="Docs keeper" /></div>
            <div className="grid gap-1.5"><Label htmlFor="ag-schedule">Schedule (cron, empty = triggers / wake only)</Label><Input id="ag-schedule" value={draft.schedule} onChange={(e) => set("schedule", e.target.value)} /></div>
            <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ag-goal">Goal</Label><Textarea id="ag-goal" value={draft.goal} onChange={(e) => set("goal", e.target.value)} placeholder="Every public endpoint of acme/api is documented" /></div>
            <div className="grid gap-1.5"><Label htmlFor="ag-metric">Success metric</Label><Input id="ag-metric" value={draft.successMetric} onChange={(e) => set("successMetric", e.target.value)} placeholder="documented endpoints" /></div>
            <div className="grid gap-1.5"><Label htmlFor="ag-target">Metric target (optional)</Label><Input id="ag-target" type="number" value={draft.metricTarget} onChange={(e) => set("metricTarget", e.target.value)} /></div>
            <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ag-instr">Role & instructions</Label><Textarea id="ag-instr" value={draft.instructions} onChange={(e) => set("instructions", e.target.value)} /></div>
            <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ag-repos">Repositories (URLs, one per line)</Label><Textarea id="ag-repos" value={draft.repos} onChange={(e) => set("repos", e.target.value)} /></div>
            <fieldset className="grid gap-1.5 md:col-span-2">
              <legend className="text-sm font-medium mb-1">Also wake when</legend>
              {AGENT_TRIGGERS.map((t) => (
                <label key={t} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={draft.triggers.includes(t)} onChange={(e) => set("triggers", e.target.checked ? [...draft.triggers, t] : draft.triggers.filter((x) => x !== t))} />
                  {AGENT_TRIGGER_LABELS[t]}
                </label>
              ))}
            </fieldset>
            <div className="grid gap-1.5"><Label htmlFor="ag-cycle">Token limit per cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" /> (optional)</Label><Input id="ag-cycle" type="number" min={1} step={1000} placeholder="no limit" value={draft.perCycleTokens} onChange={(e) => set("perCycleTokens", e.target.value)} /></div>
            <div className="grid gap-1.5"><Label htmlFor="ag-week">Token limit per week (optional)</Label><Input id="ag-week" type="number" min={1} step={1000} placeholder="no limit" value={draft.perWeekTokens} onChange={(e) => set("perWeekTokens", e.target.value)} /></div>
            <div className="grid gap-1.5"><Label htmlFor="ag-goalb">Token limit for the goal (optional)</Label><Input id="ag-goalb" type="number" min={1} step={1000} placeholder="no limit" value={draft.perGoalTokens} onChange={(e) => set("perGoalTokens", e.target.value)} /></div>
            <div className="grid gap-1.5"><Label htmlFor="ag-max">Max new tasks per cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" /></Label><Input id="ag-max" type="number" min={1} max={10} value={draft.maxNewTasksPerCycle} onChange={(e) => set("maxNewTasksPerCycle", e.target.value)} /></div>
            <div className="md:col-span-2">
              <Button onClick={create} disabled={busy === "create" || !draft.name.trim() || !draft.goal.trim()}>Create agent</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {agents === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : agents.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground"><Bot className="mx-auto mb-2 size-6" />No agents yet.</CardContent></Card>
      ) : (
        <div className="grid gap-3">
          {agents.map((a) => (
            <Card key={a.id}>
              <CardContent className="flex flex-wrap items-start justify-between gap-4 py-4">
                <div className="min-w-0 flex-1">
                  <Link href={`/agents/${a.id}`} className="text-base font-semibold hover:underline">{a.name}</Link>
                  <div className="text-sm">{a.liveStatus ? <AgentLiveStatusWord live={a.liveStatus} agentId={a.id} inboxCount={a.inboxCount} /> : <AgentStatusWord status={a.status} reason={a.statusReason} />}</div>
                  <p className="mt-1 text-sm text-muted-foreground line-clamp-2">{a.goal}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {a.openTaskCount} open task{a.openTaskCount === 1 ? "" : "s"} · {formatUsd(a.spend.week.usd)} this week
                    {a.nextWakeAt ? ` · next run ${formatWhen(a.nextWakeAt)}` : ""}
                    {a.lastCycle ? ` · last cycle ${a.lastCycle.status} ${formatWhen(a.lastCycle.createdAt)}` : ""}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => wake(a)} disabled={busy === a.id || a.status === "completed"}>
                  <Zap className="size-4" /> Wake now
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

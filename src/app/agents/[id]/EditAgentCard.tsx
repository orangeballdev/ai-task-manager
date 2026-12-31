"use client";
import { useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AGENT_TRIGGERS, AGENT_TRIGGER_LABELS, MAX_NEW_TASKS_PER_CYCLE_LIMIT, type AgentTrigger } from "@/lib/agents";
import type { AgentDetails } from "@/lib/agents-store";
import { draftsOf, repoEntries } from "@/lib/agent-repo-form";
import type { CatalogRepo } from "@/lib/agent-repos";
import { CYCLE_EXPLAINER, InfoTip } from "../agent-ui";
import { RepoBranchFields, useRepoOptions } from "../RepoBranchFields";

// The edit form on an agent's page. Saves through PATCH /api/agents/{id}, sending only the fields
// that changed: the page polls while the form is open, and a cycle or the API may have changed others.

type Repo = AgentDetails["repos"][number];

const num = (s: string) => (s.trim() === "" ? null : Number(s));
const str = (n: number | null) => (n === null ? "" : String(n));

function draftOf(a: AgentDetails) {
  return {
    name: a.name,
    goal: a.goal,
    instructions: a.instructions ?? "",
    repos: a.repos.map((r) => r.url).join(", "),
    repoSettings: draftsOf(a.repos),
    schedule: a.schedule ?? "",
    triggers: [...a.triggers] as AgentTrigger[],
    perCycleTokens: str(a.budgets.perCycleTokens),
    perWeekTokens: str(a.budgets.perWeekTokens),
    perGoalTokens: str(a.budgets.perGoalTokens),
    maxNewTasksPerCycle: String(a.maxNewTasksPerCycle),
    triageEnabled: a.triageEnabled,
    requireTaskApproval: a.requireTaskApproval,
    requireMemoryApproval: a.requireMemoryApproval,
  };
}
type Draft = ReturnType<typeof draftOf>;

function changesBetween(before: Draft, after: Draft, repos: Repo[], catalog: CatalogRepo[]): Record<string, unknown> {
  const changed = (k: keyof Draft) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
  const body: Record<string, unknown> = {};
  if (changed("name")) body.name = after.name;
  if (changed("goal")) body.goal = after.goal;
  if (changed("instructions")) body.instructions = after.instructions;
  if (changed("schedule")) body.schedule = after.schedule.trim() || null;
  if (changed("triggers")) body.triggers = after.triggers;
  if (changed("triageEnabled")) body.triageEnabled = after.triageEnabled;
  if (changed("requireTaskApproval")) body.requireTaskApproval = after.requireTaskApproval;
  if (changed("requireMemoryApproval")) body.requireMemoryApproval = after.requireMemoryApproval;
  if (changed("maxNewTasksPerCycle")) body.maxNewTasksPerCycle = num(after.maxNewTasksPerCycle) ?? 3;
  const entries = repoEntries({ text: before.repos, drafts: before.repoSettings }, { text: after.repos, drafts: after.repoSettings }, catalog, repos);
  if (entries) body.repos = entries;
  const budgets: Record<string, number | null> = {};
  for (const k of ["perCycleTokens", "perWeekTokens", "perGoalTokens"] as const) if (changed(k)) budgets[k] = num(after[k]);
  if (Object.keys(budgets).length > 0) body.budgets = budgets;
  return body;
}

export function EditAgentCard({ agent, onClose, onSaved }: { agent: AgentDetails; onClose: () => void; onSaved: () => void }) {
  // The values the form opened with; later polls must not overwrite what's being typed.
  const [initial] = useState(() => ({ draft: draftOf(agent), repos: agent.repos }));
  const [draft, setDraft] = useState<Draft>(initial.draft);
  const [busy, setBusy] = useState(false);
  const repoOptions = useRepoOptions();
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  async function save() {
    const body = changesBetween(initial.draft, draft, initial.repos, repoOptions.catalog);
    if (Object.keys(body).length === 0) { onClose(); return; }
    setBusy(true);
    try {
      const res = await fetch(`/api/agents/${agent.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(out.error ?? "Couldn't save the agent"); return; }
      toast.success("Saved");
      onSaved();
      onClose();
    } catch {
      toast.error("Couldn't save the agent");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Edit agent</CardTitle></CardHeader>
      <CardContent>
        <form className="grid gap-4 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div className="grid gap-1.5"><Label htmlFor="ea-name">Name</Label><Input id="ea-name" autoFocus value={draft.name} onChange={(e) => set("name", e.target.value)} /></div>
          <div className="grid gap-1.5"><Label htmlFor="ea-schedule">Schedule (cron, empty = triggers / wake only)</Label><Input id="ea-schedule" value={draft.schedule} onChange={(e) => set("schedule", e.target.value)} /></div>
          <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ea-goal">Goal</Label><Textarea id="ea-goal" value={draft.goal} onChange={(e) => set("goal", e.target.value)} /></div>
          <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ea-instr">Role & instructions</Label><Textarea id="ea-instr" rows={12} className="max-h-[32rem] overflow-y-auto" value={draft.instructions} onChange={(e) => set("instructions", e.target.value)} /></div>
          <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ea-repos">Only work in these repositories (optional)</Label><Input id="ea-repos" value={draft.repos} onChange={(e) => set("repos", e.target.value)} placeholder="Automatic" /><p className="text-xs text-muted-foreground">Names or URLs separated by commas. Leave empty and the agent chooses from its goal.</p>
            <RepoBranchFields text={draft.repos} drafts={draft.repoSettings} onChange={(d) => set("repoSettings", d)} options={repoOptions} />
          </div>
          <fieldset className="grid gap-1.5 md:col-span-2">
            <legend className="text-sm font-medium mb-1">Also wake when</legend>
            {AGENT_TRIGGERS.map((t) => (
              <label key={t} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.triggers.includes(t)} onChange={(e) => set("triggers", AGENT_TRIGGERS.filter((x) => (x === t ? e.target.checked : draft.triggers.includes(x))))} />
                {AGENT_TRIGGER_LABELS[t]}
              </label>
            ))}
          </fieldset>
          <div className="grid gap-1.5"><Label htmlFor="ea-cycle">Token limit per cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" /> (optional)</Label><Input id="ea-cycle" type="number" min={1} step={1} placeholder="no limit" value={draft.perCycleTokens} onChange={(e) => set("perCycleTokens", e.target.value)} /></div>
          <div className="grid gap-1.5"><Label htmlFor="ea-week">Token limit per week (optional)</Label><Input id="ea-week" type="number" min={1} step={1} placeholder="no limit" value={draft.perWeekTokens} onChange={(e) => set("perWeekTokens", e.target.value)} /></div>
          <div className="grid gap-1.5"><Label htmlFor="ea-goalb">Token limit for the goal (optional)</Label><Input id="ea-goalb" type="number" min={1} step={1} placeholder="no limit" value={draft.perGoalTokens} onChange={(e) => set("perGoalTokens", e.target.value)} /></div>
          <div className="grid gap-1.5"><Label htmlFor="ea-max">Max new tasks per cycle</Label><Input id="ea-max" type="number" min={1} max={MAX_NEW_TASKS_PER_CYCLE_LIMIT} value={draft.maxNewTasksPerCycle} onChange={(e) => set("maxNewTasksPerCycle", e.target.value)} /></div>
          <label className="flex items-start gap-2 text-sm md:col-span-2">
            <input type="checkbox" className="mt-1" checked={draft.requireTaskApproval} onChange={(e) => set("requireTaskApproval", e.target.checked)} />
            <span>Ask me before creating tasks<span className="block text-xs text-muted-foreground">Each task it plans waits on its Approvals tab and only runs once you approve it. When off, its tasks start right away.</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm md:col-span-2">
            <input type="checkbox" className="mt-1" checked={draft.requireMemoryApproval} onChange={(e) => set("requireMemoryApproval", e.target.checked)} />
            <span>Ask me before saving memory notes<span className="block text-xs text-muted-foreground">Each note it wants to remember waits on its Memory tab until you approve it. When off, it saves and corrects its own notes itself; you can still edit or delete them. It never changes your pinned facts.</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm md:col-span-2">
            <input type="checkbox" className="mt-1" checked={draft.triageEnabled} onChange={(e) => set("triageEnabled", e.target.checked)} />
            <span>Triage on the fast model first<span className="block text-xs text-muted-foreground">A cheap check that skips the planning run when nothing seems to need doing. It can&apos;t look inside MCP servers, so turn it off for an agent that watches one.</span></span>
          </label>
          <div className="flex gap-2 md:col-span-2">
            <Button type="submit" disabled={busy || !draft.name.trim() || !draft.goal.trim()}>Save</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

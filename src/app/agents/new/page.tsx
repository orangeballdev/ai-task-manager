"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AGENT_TRIGGERS, AGENT_TRIGGER_LABELS, MAX_NEW_TASKS_PER_CYCLE_LIMIT, type AgentTrigger } from "@/lib/agents";
import { repoEntries, type RepoSettingsDrafts } from "@/lib/agent-repo-form";
import { CYCLE_EXPLAINER, InfoTip } from "../agent-ui";
import { RepoBranchFields, useRepoOptions } from "../RepoBranchFields";

// The create form for an agent; the list is /agents.

interface Draft {
  name: string;
  goal: string;
  instructions: string;
  repos: string;
  repoSettings: RepoSettingsDrafts;
  schedule: string;
  triggers: AgentTrigger[];
  perCycleTokens: string;
  perWeekTokens: string;
  perGoalTokens: string;
  maxNewTasksPerCycle: string;
  requireTaskApproval: boolean;
  requireMemoryApproval: boolean;
}

const EMPTY: Draft = {
  name: "", goal: "", instructions: "", repos: "", repoSettings: {}, schedule: "0 9 * * 1-5",
  triggers: ["task_failed"], perCycleTokens: "", perWeekTokens: "", perGoalTokens: "", maxNewTasksPerCycle: "3", requireTaskApproval: false, requireMemoryApproval: false,
};

const num = (s: string) => (s.trim() === "" ? null : Number(s));

export default function NewAgentPage() {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const repoOptions = useRepoOptions();

  async function create() {
    setBusy(true);
    try {
      const body = {
        name: draft.name,
        goal: draft.goal,
        instructions: draft.instructions,
        repos: repoEntries({ text: "", drafts: {} }, { text: draft.repos, drafts: draft.repoSettings }, repoOptions.catalog) ?? [],
        schedule: draft.schedule.trim() || null,
        triggers: draft.triggers,
        budgets: { perCycleTokens: num(draft.perCycleTokens), perWeekTokens: num(draft.perWeekTokens), perGoalTokens: num(draft.perGoalTokens) },
        maxNewTasksPerCycle: num(draft.maxNewTasksPerCycle) ?? 3,
        requireTaskApproval: draft.requireTaskApproval,
        requireMemoryApproval: draft.requireMemoryApproval,
      };
      const res = await fetch("/api/agents", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(out.error ?? "Couldn't create the agent"); return; }
      toast.success(`Created ${out.name}`);
      router.push("/agents");
      router.refresh(); // the rail's Agents badge
    } finally {
      setBusy(false);
    }
  }

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  return (
    <div className="w-full flex flex-col gap-6">
      <div>
        <Link href="/agents" className="text-sm text-muted-foreground hover:underline">Agents</Link>
        <h1 className="text-2xl font-semibold">New agent</h1>
      </div>

      <Card>
        <CardContent className="grid gap-4 md:grid-cols-2">
          <div className="grid gap-1.5"><Label htmlFor="ag-name">Name</Label><Input id="ag-name" value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder="Docs keeper" /></div>
          <div className="grid gap-1.5"><Label htmlFor="ag-schedule">Schedule (cron, empty = triggers / wake only)</Label><Input id="ag-schedule" value={draft.schedule} onChange={(e) => set("schedule", e.target.value)} /></div>
          <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ag-goal">Goal</Label><Textarea id="ag-goal" value={draft.goal} onChange={(e) => set("goal", e.target.value)} placeholder="Every public endpoint of acme/api is documented. Say how you'll know it's done." /></div>
          <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ag-instr">Role & instructions</Label><Textarea id="ag-instr" value={draft.instructions} onChange={(e) => set("instructions", e.target.value)} /></div>
          <div className="grid gap-1.5 md:col-span-2"><Label htmlFor="ag-repos">Only work in these repositories (optional)</Label><Input id="ag-repos" value={draft.repos} onChange={(e) => set("repos", e.target.value)} placeholder="Automatic" /><p className="text-xs text-muted-foreground">Leave empty and the agent works out which of your saved and recently used repositories it needs from its goal. To limit it, enter names or URLs separated by commas.</p>
            <RepoBranchFields text={draft.repos} drafts={draft.repoSettings} onChange={(d) => set("repoSettings", d)} options={repoOptions} />
          </div>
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
          <div className="grid gap-1.5"><Label htmlFor="ag-max">Max new tasks per cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" /></Label><Input id="ag-max" type="number" min={1} max={MAX_NEW_TASKS_PER_CYCLE_LIMIT} value={draft.maxNewTasksPerCycle} onChange={(e) => set("maxNewTasksPerCycle", e.target.value)} /></div>
          <label className="flex items-start gap-2 text-sm md:col-span-2">
            <input type="checkbox" className="mt-1" checked={draft.requireTaskApproval} onChange={(e) => set("requireTaskApproval", e.target.checked)} />
            <span>Ask me before creating tasks<span className="block text-xs text-muted-foreground">Each task it plans waits on its Approvals tab and only runs once you approve it. When off, its tasks start right away.</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm md:col-span-2">
            <input type="checkbox" className="mt-1" checked={draft.requireMemoryApproval} onChange={(e) => set("requireMemoryApproval", e.target.checked)} />
            <span>Ask me before saving memory notes<span className="block text-xs text-muted-foreground">Each note it wants to remember waits on its Memory tab until you approve it. When off, it saves and corrects its own notes itself; you can still edit or delete them. It never changes your pinned facts.</span></span>
          </label>
          <div className="flex gap-2 md:col-span-2">
            <Button onClick={create} disabled={busy || !draft.name.trim() || !draft.goal.trim()}>Create agent</Button>
            <Link href="/agents" className={buttonVariants({ variant: "outline" })}>Cancel</Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

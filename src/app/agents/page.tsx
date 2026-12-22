"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Bot, Plus, Zap } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent } from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import type { AgentDetails } from "@/lib/agents-store";
import { AgentLiveStatusWord, AgentStatusWord, CYCLE_EXPLAINER, InfoTip, formatUsd, formatWhen } from "./agent-ui";
import { AgentApprovalsPanel, ApprovalsCount, useAgentApprovals } from "./AgentApprovals";

// Agents: long-lived, goal-driven team members that own tasks (src/lib/agents.ts). Same service
// layer (src/lib/agents-store.ts) as /api/v1/agents and the MCP agent tools. The create form is
// its own page, /agents/new.

const TABS = [{ id: "agents", label: "Agents" }, { id: "approvals", label: "Approvals" }] as const;
type TabId = (typeof TABS)[number]["id"];

export default function AgentsPage() {
  const approvals = useAgentApprovals();
  // The selected tab is mirrored in the URL hash (/agents#approvals), like an agent's page.
  const [tab, setTab] = useState<TabId>("agents");
  useEffect(() => {
    const fromHash = () => setTab(window.location.hash === "#approvals" ? "approvals" : "agents");
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);
  const selectTab = (id: TabId) => {
    setTab(id);
    const url = new URL(window.location.href);
    url.hash = id === "agents" ? "" : id;
    window.history.replaceState(window.history.state, "", url);
  };
  const [agents, setAgents] = useState<AgentDetails[] | null>(null);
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

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-80">
          <h1 className="text-2xl font-semibold">Agents</h1>
          <p className="text-sm text-muted-foreground">
            An agent works toward a goal on a schedule. Each wake is one short cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" />: a cheap
            check for work, then — only if there is some — a planning run that queues up to a few tasks it owns, or proposals for you
            to decide. Optional token limits are hard: when one runs out the agent stops and shows as blocked.
          </p>
        </div>
        <Link href="/agents/new" className={buttonVariants()}>
          <Plus className="size-4" /> New agent
        </Link>
      </div>

      <div role="tablist" aria-label="Agents sections" className="flex items-center gap-1 border-b border-border">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`agents-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`agents-panel-${t.id}`}
            onClick={() => selectTab(t.id)}
            className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${tab === t.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            {t.label}
            {t.id === "approvals" && <ApprovalsCount count={approvals.items?.length ?? 0} />}
          </button>
        ))}
      </div>

      <div role="tabpanel" id="agents-panel-approvals" aria-labelledby="agents-tab-approvals" hidden={tab !== "approvals"}>
        <AgentApprovalsPanel approvals={approvals} />
      </div>

      <div role="tabpanel" id="agents-panel-agents" aria-labelledby="agents-tab-agents" hidden={tab !== "agents"}>
      {agents === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : agents.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground"><Bot className="mx-auto mb-2 size-6" />No agents yet.</CardContent></Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {agents.map((a) => (
            // The name's link is stretched over the whole card; other controls sit above it (z-10).
            <Card key={a.id} className="relative transition-colors hover:bg-muted/50">
              <CardContent className="flex flex-wrap items-start justify-between gap-4 py-4">
                <div className="min-w-0 flex-1">
                  <Link href={`/agents/${a.id}`} className="text-base font-semibold outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">{a.name}</Link>
                  <div className="text-sm [&_a]:relative [&_a]:z-10">{a.liveStatus ? <AgentLiveStatusWord live={a.liveStatus} agentId={a.id} inboxCount={a.inboxCount} /> : <AgentStatusWord status={a.status} reason={a.statusReason} />}</div>
                  <p className="mt-1 text-sm text-muted-foreground line-clamp-2">{a.goal}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {a.openTaskCount} open task{a.openTaskCount === 1 ? "" : "s"} · {formatUsd(a.spend.week.usd)} this week
                    {a.nextWakeAt ? ` · next run ${formatWhen(a.nextWakeAt)}` : ""}
                    {a.lastCycle ? ` · last cycle ${a.lastCycle.status} ${formatWhen(a.lastCycle.createdAt)}` : ""}
                  </p>
                </div>
                {/* The wrapper also catches clicks on the disabled button, so they don't open the agent. */}
                <div className="relative z-10">
                  <Button size="sm" variant="outline" onClick={() => wake(a)} disabled={busy === a.id || a.status === "completed"}>
                    <Zap className="size-4" /> Wake now
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      </div>
    </div>
  );
}

"use client";
import { AgentApprovalsPanel, AgentInboxPanel, WaitingCount, useAgentItems } from "./AgentApprovals";
import { use, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Pause, Pencil, Play, Trash2, Zap } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { useActiveTabInView } from "@/hooks/useActiveTabInView";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AGENT_TRIGGER_LABELS, type PublicCycle } from "@/lib/agents";
import type { AgentDetails } from "@/lib/agents-store";
import { describeBranchSettings } from "@/lib/task-branches";
import { AgentLiveStatusWord, AgentStatusWord, CYCLE_EXPLAINER, CycleStatusWord, InfoTip, formatUsd, formatWhen } from "../agent-ui";
import { EditAgentCard } from "./EditAgentCard";
import { GiveTaskCard } from "./GiveTaskCard";
import { AgentBoardTab } from "./AgentBoardTab";
import { MemoryTab } from "./MemoryTab";
import { SelfReviewTab } from "./SelfReviewTab";
import { ApprovalRulesPanel } from "@/components/approvals/ApprovalRulesPanel";
import { ApprovalDecisionsLog } from "@/components/approvals/ApprovalDecisionsLog";
import { EmptyValue } from "@/components/EmptyValue";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "board", label: "Board" },
  { id: "inbox", label: "Inbox" },
  { id: "approvals", label: "Approvals" },
  { id: "memory", label: "Memory" },
  { id: "self-review", label: "Self-review" },
  { id: "rules", label: "Rules & Permissions" },
] as const;
type TabId = (typeof TABS)[number]["id"];

function repoText(r: AgentDetails["repos"][number]): string {
  const settings = describeBranchSettings(r);
  return settings ? `${r.alias} (${settings})` : r.alias;
}

type Detail = AgentDetails & { recentCycles: PublicCycle[]; openTasks: { id: string; title: string; status: string; reviewStatus: string | null }[] };

const BUDGET_ROWS: [string, "cycle" | "week" | "goal", "perCycleTokens" | "perWeekTokens" | "perGoalTokens"][] = [
  ["Per cycle", "cycle", "perCycleTokens"],
  ["Per week", "week", "perWeekTokens"],
  ["For the goal", "goal", "perGoalTokens"],
];

export default function AgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const approvals = useAgentItems(id, "approvals");
  const inbox = useAgentItems(id, "inbox");
  const [agent, setAgent] = useState<Detail | null>(null);
  const [cycles, setCycles] = useState<PublicCycle[]>([]);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  // The selected tab is mirrored in the URL hash (/agents/<id>#memory), like the task page.
  const [tab, setTab] = useState<TabId>("overview");
  // An Inbox update links to its cycle in the Overview's history (/agents/<id>#cycle-<cycleId>).
  const [linkedCycle, setLinkedCycle] = useState<string | null>(null);
  useEffect(() => {
    const fromHash = () => {
      const h = window.location.hash.replace(/^#/, "");
      setTab((TABS.find((t) => t.id === h)?.id ?? "overview") as TabId);
      setLinkedCycle(h.startsWith("cycle-") ? h.slice("cycle-".length) : null);
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);
  // (The strip only renders once the agent has loaded.)
  const tabStripRef = useActiveTabInView<HTMLDivElement>(agent ? tab : "");

  const selectTab = (id: TabId) => {
    setTab(id);
    const url = new URL(window.location.href);
    url.hash = id === "overview" ? "" : id;
    window.history.replaceState(window.history.state, "", url);
  };

  const load = useCallback(async () => {
    try {
      const [a, c] = await Promise.all([
        fetchJson<Detail>(`/api/agents/${id}`),
        fetchJson<PublicCycle[]>(`/api/agents/${id}/cycles${linkedCycle ? `?include=${encodeURIComponent(linkedCycle)}` : ""}`).catch(() => null),
      ]);
      setAgent(a);
      setCycles(c ?? a.recentCycles);
    } catch {
      setMissing(true);
    }
  }, [id, linkedCycle]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
    const t = setInterval(() => void load(), 10_000); // cycles move on in the worker
    return () => clearInterval(t);
  }, [load]);

  // Opens and scrolls to the linked cycle once it's listed (once: the list reloads while you read).
  const shownCycle = useRef<string | null>(null);
  useEffect(() => {
    if (!linkedCycle) { shownCycle.current = null; return; }
    if (shownCycle.current === linkedCycle) return;
    const el = document.getElementById(`cycle-${linkedCycle}`);
    if (!(el instanceof HTMLDetailsElement)) return;
    shownCycle.current = linkedCycle;
    el.open = true;
    el.scrollIntoView({ block: "start" });
  }, [linkedCycle, cycles, agent]);

  async function act(fn: () => Promise<Response>, ok: string) {
    setBusy(true);
    try {
      const res = await fn();
      const out = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(out.error ?? "That didn't work");
      else toast.success(ok);
      void load();
      router.refresh();
      return res.ok;
    } finally {
      setBusy(false);
    }
  }

  const patch = (body: Record<string, unknown>) => fetch(`/api/agents/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  if (missing) return <div className="w-full"><p className="text-sm text-muted-foreground">No such agent. <Link href="/agents" className="underline">All agents</Link></p></div>;
  if (!agent) return <div className="w-full"><p className="text-sm text-muted-foreground">Loading…</p></div>;

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Link href="/agents" className="text-sm text-muted-foreground hover:underline">Agents</Link>
          <h1 className="text-2xl font-semibold">{agent.name}</h1>
          <div className="text-sm">{agent.liveStatus ? <AgentLiveStatusWord live={agent.liveStatus} agentId={agent.id} waiting={agent.waiting} reviewCount={agent.reviewCount} onOpenTab={selectTab} /> : <AgentStatusWord status={agent.status} reason={agent.statusReason} />}</div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => act(() => fetch(`/api/agents/${id}/wake`, { method: "POST" }), "Cycle queued. It runs within about 30 seconds")} disabled={busy || agent.status === "completed"}>
            <Zap className="size-4" /> Wake now
          </Button>
          <Button variant="outline" onClick={() => setEditing(true)} disabled={busy || editing}><Pencil className="size-4" /> Edit</Button>
          {agent.status === "active" ? (
            <Button variant="outline" onClick={() => act(() => patch({ status: "paused" }), "Paused")} disabled={busy}><Pause className="size-4" /> Pause</Button>
          ) : (
            <Button variant="outline" onClick={() => act(() => patch({ status: "active" }), "Resumed")} disabled={busy}><Play className="size-4" /> Resume</Button>
          )}
          <Button
            variant="outline"
            disabled={busy}
            onClick={async () => {
              if (!window.confirm(`Delete ${agent.name}? Its tasks and proposals are kept.`)) return;
              if (await act(() => fetch(`/api/agents/${id}`, { method: "DELETE" }), "Deleted")) router.push("/agents");
            }}
          >
            <Trash2 className="size-4" /> Delete
          </Button>
        </div>
      </div>

      {editing && <EditAgentCard agent={agent} onClose={() => setEditing(false)} onSaved={() => { void load(); router.refresh(); }} />}

      <div ref={tabStripRef} role="tablist" aria-label="Agent sections" className="flex items-center gap-1 border-b border-border touch:overflow-x-auto touch:overflow-y-hidden touch:[scrollbar-width:none] touch:[&::-webkit-scrollbar]:hidden">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`agent-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`agent-panel-${t.id}`}
            onClick={() => selectTab(t.id)}
            className={`-mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm touch:mb-0 touch:min-h-11 font-medium transition-colors ${tab === t.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            {t.label}
            {t.id === "approvals" && <WaitingCount items={approvals.items} title="Waiting for your approval" />}
            {t.id === "inbox" && <WaitingCount items={inbox.items} title="Needs your attention" />}
            {t.id === "memory" && agent.memory?.pending > 0 && (
              <span className="rounded-full bg-status-needs-bg px-1.5 py-px text-[11px] tabular-nums text-status-needs" title="Notes waiting for approval">{agent.memory.pending}</span>
            )}
          </button>
        ))}
      </div>

      <div role="tabpanel" id="agent-panel-board" aria-labelledby="agent-tab-board" hidden={tab !== "board"}>
        {tab === "board" && <AgentBoardTab agentId={agent.id} />}
      </div>

      <div role="tabpanel" id="agent-panel-inbox" aria-labelledby="agent-tab-inbox" hidden={tab !== "inbox"}>
        <AgentInboxPanel inbox={inbox} agentId={agent.id} agentName={agent.name} />
      </div>

      <div role="tabpanel" id="agent-panel-approvals" aria-labelledby="agent-tab-approvals" hidden={tab !== "approvals"}>
        <AgentApprovalsPanel approvals={approvals} agentName={agent.name} />
      </div>

      <div role="tabpanel" id="agent-panel-rules" aria-labelledby="agent-tab-rules" hidden={tab !== "rules"}>
        {tab === "rules" && (
          <Card>
            <CardContent className="flex flex-col gap-6 pt-6">
              <ApprovalRulesPanel scope="agent" agentId={agent.id} />
              <ApprovalDecisionsLog agentId={agent.id} title="This agent's approval decisions" />
            </CardContent>
          </Card>
        )}
      </div>

      <div role="tabpanel" id="agent-panel-memory" aria-labelledby="agent-tab-memory" hidden={tab !== "memory"}>
        {tab === "memory" && <MemoryTab agentId={agent.id} onChanged={() => void load()} />}
      </div>

      <div role="tabpanel" id="agent-panel-self-review" aria-labelledby="agent-tab-self-review" hidden={tab !== "self-review"}>
        {tab === "self-review" && <SelfReviewTab agentId={agent.id} onChanged={() => void load()} />}
      </div>

      <div role="tabpanel" id="agent-panel-overview" aria-labelledby="agent-tab-overview" hidden={tab !== "overview"} className="flex flex-col gap-6">
      <GiveTaskCard agentId={agent.id} agentName={agent.name} onCreated={() => void load()} />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Goal</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p className="whitespace-pre-wrap">{agent.goal}</p>
            {(agent.successMetric || agent.metricTarget !== null) && (
              <p><span className="text-muted-foreground">Success metric: </span>{agent.successMetric}{agent.metricCurrent !== null || agent.metricTarget !== null ? ` (${agent.metricCurrent ?? "n/a"} / ${agent.metricTarget ?? "n/a"})` : ""}</p>
            )}
            {agent.instructions && <div><p className="text-muted-foreground">Role & instructions</p><p className="whitespace-pre-wrap">{agent.instructions}</p></div>}
            {agent.memory && (
              <div>
                <p className="text-muted-foreground">Memory</p>
                <p>
                  {agent.memory.pinned} pinned fact{agent.memory.pinned === 1 ? "" : "s"} · {agent.memory.notes} learned note{agent.memory.notes === 1 ? "" : "s"} (≈{agent.memory.learnedTokens.toLocaleString()} / {agent.memory.capTokens.toLocaleString()} tokens)
                  {agent.memory.pending > 0 ? ` · ${agent.memory.pending} waiting for approval` : ""}{" "}
                  <button type="button" className="underline touch:px-1.5 touch:py-2.5" onClick={() => selectTab("memory")}>Open Memory</button>
                </p>
              </div>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Settings</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p><span className="text-muted-foreground">Schedule: </span>{agent.schedule ?? "none"}{agent.nextWakeAt ? ` · next ${formatWhen(agent.nextWakeAt)}` : ""}</p>
            <p><span className="text-muted-foreground">Also wakes when: </span>{agent.triggers.length ? agent.triggers.map((t) => AGENT_TRIGGER_LABELS[t].toLowerCase()).join("; ") : "none"}</p>
            <p><span className="text-muted-foreground">Repositories: </span>{agent.repos.length ? agent.repos.map(repoText).join(", ") : "automatic, chosen from the goal"}</p>
            {agent.team && <p><span className="text-muted-foreground">Team: </span>{agent.team.name}</p>}
            <p>
              <span className="text-muted-foreground">MCP servers: </span>
              {agent.mcpServers?.length
                ? agent.mcpServers.map((m) => `${m.name}${m.enabled ? "" : " (off for other tasks)"}${m.authStatus === "sign_in_required" || m.authStatus === "expired" ? " (needs sign-in)" : ""}`).join(", ")
                : "only the ones enabled for every task"}
            </p>
            <p><span className="text-muted-foreground">Vault secrets: </span>{agent.secrets?.length ? agent.secrets.map((g) => g.name).join(", ") : "none"}</p>
            <p><span className="text-muted-foreground">Max new tasks per cycle <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" />: </span>{agent.maxNewTasksPerCycle}</p>
            <p><span className="text-muted-foreground">Triage on the fast model: </span>{agent.triageEnabled ? "on" : "off"}</p>
            <p><span className="text-muted-foreground">New tasks: </span>{agent.requireTaskApproval ? "wait for your approval" : "start right away"}</p>
            <p><span className="text-muted-foreground">Memory notes: </span>{agent.requireMemoryApproval ? "wait for your approval" : "saved automatically"}</p>
            <p>
              <span className="text-muted-foreground">Weekly self-review: </span>
              {agent.selfReviewEnabled ? "on" : "off"}{" "}
              <button type="button" className="underline touch:px-1.5 touch:py-2.5" onClick={() => selectTab("self-review")}>Open</button>
            </p>
            <table className="mt-2 w-full text-left">
              <thead><tr className="text-muted-foreground"><th className="font-normal">Token limit</th><th className="font-normal">Limit</th><th className="font-normal">Used</th></tr></thead>
              <tbody>
                {BUDGET_ROWS.map(([label, period, tokKey]) => {
                  const spent = period === "week" ? agent.spend.week : period === "goal" ? agent.spend.goal : null;
                  const limit = agent.budgets[tokKey];
                  return (
                    <tr key={label}>
                      <td>{label}{period === "cycle" && <> <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" /></>}</td>
                      <td>{limit !== null ? `${limit.toLocaleString()} tok` : "no limit"}</td>
                      <td>{spent ? `${spent.tokens.toLocaleString()} tok · ${formatUsd(spent.usd)}` : <EmptyValue />}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader><CardTitle>Open tasks ({agent.openTasks.length})</CardTitle></CardHeader>
        <CardContent className="text-sm">
          {agent.openTasks.length === 0 ? <p className="text-muted-foreground">None.</p> : (
            <ul className="flex flex-col gap-1">
              {agent.openTasks.map((t) => (
                <li key={t.id}><Link href={`/tasks/${t.id}`} className="hover:underline">{t.title}</Link> <span className="text-muted-foreground">· {t.reviewStatus === "in_review" ? "in review" : t.status}</span></li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-1.5">Cycles <InfoTip text={CYCLE_EXPLAINER} label="What is a cycle?" /></CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          {cycles.length === 0 ? <p className="text-muted-foreground">No cycles yet. Wake the agent to run one.</p> : cycles.map((c) => (
            <details key={c.id} id={`cycle-${c.id}`} className={`scroll-mt-20 rounded-lg border p-3 ${c.id === linkedCycle ? "border-ring" : "border-line2"}`}>
              <summary className="flex touch:min-h-10 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1">
                <CycleStatusWord status={c.status} />
                <span className="text-muted-foreground">{formatWhen(c.createdAt)} · {c.trigger === "budget" ? "budget check" : c.trigger}{c.tier ? ` · ${c.tier} tier` : ""} · {formatUsd(c.estimatedCost)}</span>
                <span className="min-w-0 flex-1 max-sm:basis-full truncate">{c.summary ?? c.error ?? c.triage?.reason ?? ""}</span>
              </summary>
              <div className="mt-3 flex flex-col gap-2">
                {c.summary && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{c.summary}</p>}
                {c.update && <p className="[overflow-wrap:anywhere]"><span className="text-muted-foreground">Update sent to your Inbox: </span>{c.update}</p>}
                {c.triggerDetail && <p><span className="text-muted-foreground">Woken by: </span>{c.triggerDetail}</p>}
                {c.triage && <p><span className="text-muted-foreground">Triage ({c.triage.model ?? "fast model"}, {formatUsd(c.triage.cost)}): </span>{c.triage.result}{c.triage.reason ? `: ${c.triage.reason}` : ""}</p>}
                {c.taskId && <p><span className="text-muted-foreground">Planning run: </span><Link href={`/tasks/${c.taskId}`} className="underline">open task</Link></p>}
                {c.error && <p className="text-status-bad">{c.error}</p>}
                {c.actions.length > 0 && (
                  <ul className="list-disc pl-5">
                    {c.actions.map((x, i) => (
                      <li key={i}>
                        {x.type === "task" && x.id ? <>Task: <Link href={`/tasks/${x.id}`} className="underline">{x.title}</Link></> :
                          x.type === "proposal" ? <>Proposal: {x.title}</> :
                            <span className={x.type === "warning" ? "text-muted-foreground" : ""}>{[x.title, x.detail].filter(Boolean).join(": ")}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {c.inputSummary && (
                  <details>
                    <summary className="cursor-pointer text-muted-foreground">Inputs summary</summary>
                    <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-soft p-2 text-xs">{c.inputSummary}</pre>
                  </details>
                )}
              </div>
            </details>
          ))}
        </CardContent>
      </Card>
      </div>
    </div>
  );
}

// Small shared bits of the Agents pages.
import { StatusWord } from "@/components/shell/StatusWord";
import Link from "next/link";
import type { StatusTone } from "@/lib/shell";
import type { AgentLiveStatus } from "@/lib/agents";

const AGENT_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  active: { label: "Active", tone: "running" },
  paused: { label: "Paused", tone: "muted" },
  blocked: { label: "Blocked", tone: "blocked" },
  completed: { label: "Goal reached", tone: "muted" },
};

const CYCLE_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  queued: { label: "Queued", tone: "scheduled" },
  triaging: { label: "Triaging", tone: "running" },
  planning: { label: "Planning", tone: "running" },
  processing: { label: "Processing", tone: "running" },
  completed: { label: "Completed", tone: "review" },
  idle: { label: "Nothing to do", tone: "idle" },
  blocked: { label: "Blocked", tone: "blocked" },
  failed: { label: "Failed", tone: "blocked" },
};

export function AgentStatusWord({ status, reason }: { status: string; reason?: string | null }) {
  const s = AGENT_STATUS[status] ?? { label: status, tone: "muted" as const };
  return (
    <span>
      <StatusWord label={s.label} tone={s.tone} />
      {reason ? <span className="text-muted-foreground"> · {reason}</span> : null}
    </span>
  );
}

/**
 * The derived live status (Working / Idle / Needs you / Blocked, deriveAgentStatus) as a coloured
 * dot + word, with its detail, and a link to the agent's Inbox items when there are any.
 */
export function AgentLiveStatusWord({ live, agentId, inboxCount = 0 }: { live: AgentLiveStatus; agentId: string; inboxCount?: number }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1" data-state={live.state} data-testid="agent-live-status">
      <StatusWord label={live.label} tone={live.tone} />
      {live.detail && !(live.state === "needs_you" && inboxCount > 0) ? <span className="text-muted-foreground">· {live.detail}</span> : null}
      {inboxCount > 0 ? (
        <span className="text-muted-foreground">
          · <Link href={`/inbox?agent=${encodeURIComponent(agentId)}`} className="text-status-needs hover:underline">{inboxCount} in your inbox</Link>
        </span>
      ) : null}
    </span>
  );
}

export function CycleStatusWord({ status }: { status: string }) {
  const s = CYCLE_STATUS[status] ?? { label: status, tone: "muted" as const };
  return <StatusWord label={s.label} tone={s.tone} />;
}

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return `$${n.toFixed(n !== 0 && n < 1 ? 3 : 2)}`;
}

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

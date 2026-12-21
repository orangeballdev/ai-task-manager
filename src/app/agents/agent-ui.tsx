// Small shared bits of the Agents pages.
import { StatusWord } from "@/components/shell/StatusWord";
import type { StatusTone } from "@/lib/shell";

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

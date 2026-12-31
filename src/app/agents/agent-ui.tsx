"use client";
// Small shared bits of the Agents pages.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { BodyPortal } from "@/components/ui/body-portal";
import { StatusWord } from "@/components/shell/StatusWord";
import Link from "next/link";
import { Info } from "lucide-react";
import type { StatusTone } from "@/lib/shell";
import type { AgentLiveStatus } from "@/lib/agents";
import { NOTHING_WAITING, type AgentWaiting } from "@/lib/inbox";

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

type StatusTab = "approvals" | "memory" | "inbox" | "board";

/**
 * The derived live status (Working / Idle / Needs you / Blocked, deriveAgentStatus) as a coloured
 * dot + word, with its detail, and a link per tab of the agent's page where something waits for a
 * decision (Approvals, Memory, Inbox; each item is counted in one of them), then its finished
 * tasks in review, on its Board tab. On the agent's own page `onOpenTab` switches tabs instead of navigating.
 */
export function AgentLiveStatusWord({ live, agentId, waiting = NOTHING_WAITING, reviewCount = 0, onOpenTab }: { live: AgentLiveStatus; agentId: string; waiting?: AgentWaiting; reviewCount?: number; onOpenTab?: (tab: StatusTab) => void }) {
  // The derived detail repeats the waiting count while it needs you or works; the links say it.
  const detail = waiting.total > 0 && (live.state === "needs_you" || live.state === "working") ? null : live.detail;
  const parts: { text: string; tab: StatusTab }[] = [];
  if (waiting.approvals > 0) parts.push({ text: `${waiting.approvals} waiting for approval`, tab: "approvals" });
  if (waiting.memoryNotes > 0) parts.push({ text: `${waiting.memoryNotes} ${waiting.memoryNotes === 1 ? "note" : "notes"} to remember`, tab: "memory" });
  if (waiting.other > 0) parts.push({ text: `${waiting.other} in your Inbox`, tab: "inbox" });
  if (reviewCount > 0) parts.push({ text: `${reviewCount} in review`, tab: "board" });
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1" data-state={live.state} data-testid="agent-live-status">
      <StatusWord label={live.label} tone={live.tone} />
      {detail ? <span className="text-muted-foreground">· {detail}</span> : null}
      {parts.map((p) => {
        // Finished work in review holds nothing up, so it isn't in the "needs you" colour.
        const className = `touch:py-2 hover:underline ${p.tab === "board" ? "" : "text-status-needs"}`;
        return (
          <span key={p.tab} className="text-muted-foreground">
            ·{" "}
            {onOpenTab ? (
              <button type="button" onClick={() => onOpenTab(p.tab)} className={className}>{p.text}</button>
            ) : (
              <Link href={`/agents/${encodeURIComponent(agentId)}#${p.tab}`} className={className}>{p.text}</Link>
            )}
          </span>
        );
      })}
    </span>
  );
}

export function CycleStatusWord({ status }: { status: string }) {
  const s = CYCLE_STATUS[status] ?? { label: status, tone: "muted" as const };
  return <StatusWord label={s.label} tone={s.tone} />;
}

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "n/a";
  return `$${n.toFixed(n !== 0 && n < 1 ? 3 : 2)}`;
}

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

/** What one cycle is, for the ⓘ next to "cycle" on the Agents pages. */
export const CYCLE_EXPLAINER =
  "A cycle is one wake of the agent: by its schedule, by a trigger (one of its tasks finishing or failing, a proposal decided) or by Wake now. " +
  "It reads a short summary of its goal, memory and recent work, and a quick check on the fast model decides whether there's anything to do (unless triage is turned off); if not, the cycle ends as \"Nothing to do\". " +
  "If there is, one read-only planning run queues up to the agent's max new tasks, or proposals for you to decide. " +
  "The tasks it queues run on their own afterwards and aren't part of the cycle.";

/**
 * A small ⓘ that shows `text` on hover, tap or keyboard focus (a tap elsewhere closes it). The bubble is portalled into <body> with
 * fixed coordinates, so a Card's overflow-hidden can't clip it; it opens below the icon (above it
 * near the bottom of the screen) and stays inside the viewport horizontally.
 */
export function InfoTip({ text, label = "More info" }: { text: string; label?: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const tipId = useId();
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const show = useCallback(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const width = 288; // w-72
    const left = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), window.innerWidth - width - 8);
    setPos(r.bottom + 160 > window.innerHeight ? { left, bottom: window.innerHeight - r.top + 6 } : { left, top: r.bottom + 6 });
  }, []);
  const hide = () => setPos(null);
  const open = pos !== null;
  // Touch screens send no reliable "leave", so a press elsewhere closes it; the fixed bubble
  // follows its icon while the page scrolls.
  useEffect(() => {
    if (!open) return;
    const onPress = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setPos(null); };
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("scroll", show, true);
    return () => {
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("scroll", show, true);
    };
  }, [open, show]);
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-describedby={pos ? tipId : undefined}
        onClick={show}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onKeyDown={(e) => { if (e.key === "Escape") hide(); }}
        className="relative inline-flex align-middle touch:before:absolute touch:before:-inset-3.5 touch:before:content-[''] text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-none"
      >
        <Info className="size-3.5" />
      </button>
      {pos && (
        <BodyPortal>
          <span
            id={tipId}
            role="tooltip"
            style={{ position: "fixed", ...pos }}
            className="pointer-events-none z-[100] w-72 rounded-md border border-border bg-popover px-3 py-2 text-left text-xs font-normal leading-relaxed text-popover-foreground shadow-md"
          >
            {text}
          </span>
        </BodyPortal>
      )}
    </>
  );
}

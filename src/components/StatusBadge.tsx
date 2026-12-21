"use client";
import { Badge } from "@/components/ui/badge";
import type { TaskStatus } from "@/lib/types";

// Calm Duet badge colours (light tints + the status colour as text), matching the
// tasks-board mockup. Kanban cards and task tables keep these filled badges; the shell
// itself shows status as a coloured word plus a dot (src/components/shell/StatusWord.tsx).
const styles: Record<TaskStatus, string> = {
  pending: "bg-soft text-muted-foreground",
  backlog: "bg-soft text-faint border border-line",
  running: "bg-status-ok-bg text-status-ok",
  paused: "bg-[#fdf6e3] text-[#9a6700]",
  throttled: "bg-status-needs-bg text-status-needs",
  completed: "bg-status-review-bg text-status-review",
  no_changes: "bg-soft text-muted-foreground",
  failed: "bg-status-bad-bg text-status-bad",
  killed: "bg-soft text-muted-foreground",
  timedout: "bg-status-bad-bg text-status-bad",
  awaiting_approval: "bg-status-needs-bg text-status-needs",
  installing_tools: "bg-status-unread-bg text-status-unread animate-pulse",
};

// Most statuses read fine as-is (e.g. "completed", "timedout"), but "no_changes"
// needs its underscore turned into a space to read as a label rather than a code symbol.
const labels: Partial<Record<TaskStatus, string>> = {
  no_changes: "no changes",
  awaiting_approval: "awaiting approval",
  installing_tools: "downloading tools",
};

export function StatusBadge({ status }: { status: TaskStatus }) {
  return <Badge className={`text-xs font-semibold ${styles[status]}`}>{labels[status] ?? status}</Badge>;
}

import { Flag } from "lucide-react";
import { attentionChip } from "@/lib/kanban-column";
import { runFlagLevelLabel } from "@/lib/run-flags";

/** The "Needs attention" / "Urgent" chip (board cards, task list). Nothing when nothing on the task waits for the user. */
export function NeedsAttentionBadge({ task }: { task: Parameters<typeof attentionChip>[0] }) {
  const chip = attentionChip(task);
  if (!chip) return null;
  return (
    <span
      title={chip.reason === "request"
        ? "This task is waiting for your decision."
        : "The run flagged its result for your attention. It stays here until you mark it as dealt with in the Inbox, mark the task done, or the task runs again."}
      className={`inline-flex shrink-0 items-center gap-1 text-xs px-1.5 py-0.5 rounded-full ${chip.level === "urgent" ? "bg-status-bad-bg text-status-bad" : "bg-status-needs-bg text-status-needs"}`}
    >
      <Flag className="size-3" />
      {runFlagLevelLabel(chip.level)}
    </span>
  );
}

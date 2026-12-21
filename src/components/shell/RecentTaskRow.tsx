// One row of the sidebar's Recent list (and the Inbox page): workload icon, the title
// truncated with an ellipsis, "<status> · <repo or workload>" with the status word
// coloured, and the blue dot when the task needs the user.
import Link from "next/link";
import type { ShellTask } from "@/lib/shell";
import { STATUS_TONE_CLASS } from "@/lib/shell";
import { WorkloadIcon } from "./icons";
import { NeedsYouDot } from "./StatusWord";

export function RecentTaskRow({ task, active = false, onNavigate }: { task: ShellTask; active?: boolean; onNavigate?: () => void }) {
  return (
    <Link
      href={`/tasks/${task.id}`}
      onClick={onNavigate}
      title={task.title}
      aria-current={active ? "page" : undefined}
      data-testid="recent-row"
      className={`flex items-center gap-[11px] rounded-pill px-2.5 py-[7px] outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring ${active ? "bg-pill" : ""}`}
    >
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-[#ececea] text-muted-foreground">
        <WorkloadIcon workload={task.workload} className="size-[15px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14.5px] text-foreground">{task.title}</span>
        <span className="block truncate text-[12.5px] text-muted-foreground">
          <span className={STATUS_TONE_CLASS[task.tone]} data-tone={task.tone}>{task.statusLabel}</span>
          {" · "}
          <span className={task.contextIsRepo ? "font-mono text-[12px]" : ""}>{task.context}</span>
        </span>
      </span>
      {task.needsYou && <NeedsYouDot />}
    </Link>
  );
}

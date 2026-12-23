// Board / List / Scheduled, at the top of both Tasks pages (rules: src/lib/tasks-tabs.ts).
import Link from "next/link";
import { Columns3, LayoutList, Repeat } from "lucide-react";
import { tasksTabs, type TasksTab } from "@/lib/tasks-tabs";

const ICONS = { board: Columns3, list: LayoutList, scheduled: Repeat };

export function TasksTabs({ active, boardEnabled, scheduledCount }: { active: TasksTab; boardEnabled: boolean; scheduledCount: number }) {
  return (
    <nav aria-label="Task views" data-testid="tasks-tabs" className="mb-5 flex overflow-x-auto border-b border-border">
      {tasksTabs({ boardEnabled, scheduledCount }).map((t) => {
        const on = t.id === active;
        const Icon = ICONS[t.id];
        return (
          <Link
            key={t.id}
            href={t.href}
            aria-current={on ? "page" : undefined}
            className={`relative inline-flex items-center gap-1.5 whitespace-nowrap rounded-t-md px-3 py-2.5 touch:min-h-11 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4 ${
              on ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon className="size-4" aria-hidden="true" />
            {t.label}
            {t.count !== undefined && (
              <span className={`rounded-full px-1.5 py-0.5 text-xs font-normal tabular-nums ${on ? "bg-foreground/10" : "bg-muted"}`}>{t.count}</span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

// One-off tasks waiting for their time, on the Scheduled tab. The board hides these by default.
import Link from "next/link";
import { CalendarClock } from "lucide-react";
import type { Task } from "@/lib/types";

export function UpcomingTasks({ tasks }: { tasks: Task[] }) {
  return (
    <ul className="divide-y divide-border rounded-lg border border-border" data-testid="upcoming-tasks">
      {tasks.map((t) => (
        <li key={t.id}>
          <Link
            href={`/tasks/${t.id}`}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <CalendarClock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium">{t.title}</span>
            {!t.isEnabled && <span className="text-xs text-muted-foreground">Backlog, won&apos;t run</span>}
            {t.repos.length > 0 && <span className="font-mono text-xs text-muted-foreground">{t.repos.map((r) => r.alias).join(", ")}</span>}
            {/* Shown in the viewer's timezone, which the server doesn't know. */}
            <time className="text-xs text-muted-foreground" dateTime={new Date(t.scheduledFor!).toISOString()} suppressHydrationWarning>
              {new Date(t.scheduledFor!).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
            </time>
          </Link>
        </li>
      ))}
    </ul>
  );
}

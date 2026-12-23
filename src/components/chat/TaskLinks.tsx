"use client";
// Tasks the assistant created or changed, each linking to its page.
import Link from "next/link";
import { ArrowUpRight, ListTodo } from "lucide-react";
import type { ToolTaskRef } from "@/lib/assistant";

/** More than this collapse behind "Show all". */
const COLLAPSED_COUNT = 6;

export function TaskLinks({ tasks }: { tasks: ToolTaskRef[] }) {
  if (!tasks.length) return null;
  const first = tasks.slice(0, COLLAPSED_COUNT);
  const rest = tasks.slice(COLLAPSED_COUNT);
  const row = (t: ToolTaskRef) => (
    <li key={t.id}>
      <Link
        href={`/tasks/${t.id}`}
        data-testid="task-link"
        className="group flex touch:min-h-11 items-center gap-2.5 rounded-lg px-3 py-2 text-sm hover:bg-muted/60 transition-colors"
      >
        <ListTodo className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-foreground">{t.title}</span>
        {t.status && <span className="shrink-0 text-[11px] text-muted-foreground">{t.status}</span>}
        <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
      </Link>
    </li>
  );
  return (
    <div className="rounded-xl border border-border bg-card/40">
      <ul className="divide-y divide-border/50 p-1">{first.map(row)}</ul>
      {rest.length > 0 && (
        <details className="border-t border-border/50">
          <summary className="cursor-pointer list-none px-4 py-2 text-xs text-muted-foreground hover:text-foreground">
            Show {rest.length} more
          </summary>
          <ul className="divide-y divide-border/50 p-1 pt-0">{rest.map(row)}</ul>
        </details>
      )}
    </div>
  );
}

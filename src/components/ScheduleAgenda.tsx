"use client";

// The scheduled tasks page's Agenda view: the runs coming up in the next 7 days, by day, across
// projects, in the server's time zone. Built by buildAgenda() (src/lib/schedule-list.ts) from
// the schedules the filters show.
import Link from "next/link";
import { Flame } from "lucide-react";
import { describeCron } from "@/lib/cron-describe";
import { formatExactTime, formatTimeOfDay, type AgendaDay } from "@/lib/schedule-list";
import type { ScheduleTemplate } from "@/lib/recurring-schedules-store";

export function ScheduleAgenda({ days, timeZone, now }: { days: AgendaDay<ScheduleTemplate>[]; timeZone: string; now: Date }) {
  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-border">
      {days.map((day) => (
        <section key={day.key} aria-labelledby={`agenda-${day.key}`} className="border-b border-border last:border-b-0">
          <h3 id={`agenda-${day.key}`} className="flex items-center gap-2 bg-muted/20 px-3 py-1.5 text-sm font-medium text-foreground">
            {day.label}
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {day.entries.length === 0 ? "nothing scheduled" : `${day.entries.length} schedule${day.entries.length === 1 ? "" : "s"}`}
            </span>
          </h3>
          {day.entries.length > 0 && (
            <ul>
              {day.entries.map((e) => {
                const due = e.at.getTime() <= now.getTime() + 30_000;
                const more = e.count > 1 ? ` · ${e.count}${e.capped ? "+" : ""} runs` : "";
                return (
                  <li key={e.item.id} className="flex min-h-9 items-center gap-3 border-t border-border/60 px-3 py-1.5 text-sm">
                    <time
                      dateTime={e.at.toISOString()}
                      title={formatExactTime(e.at, timeZone)}
                      className={`w-16 shrink-0 tabular-nums ${due ? "text-status-ok" : "text-muted-foreground"}`}
                    >
                      {due ? "Due now" : formatTimeOfDay(e.at, timeZone)}
                    </time>
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      {e.item.isHailMary && <Flame className="size-3.5 shrink-0 text-orange-500" aria-label="Hail Mary task" />}
                      <Link href={`/tasks/${e.item.id}`} className="truncate font-medium text-foreground hover:underline" title={e.item.title}>
                        {e.item.title}
                      </Link>
                    </span>
                    <span className="hidden w-40 shrink-0 truncate text-xs text-muted-foreground sm:block" title={e.item.project.key}>
                      {e.item.project.name}
                    </span>
                    <span className="hidden w-56 shrink-0 truncate text-xs text-muted-foreground md:block" title={`${e.item.cronExpression} (${timeZone})`}>
                      {describeCron(e.item.cronExpression).text}{more}
                    </span>
                    {more && <span className="shrink-0 text-xs text-muted-foreground md:hidden">{e.count}{e.capped ? "+" : ""}×</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

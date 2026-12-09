import { History } from "lucide-react";
import { MarkdownContent } from "@/components/MarkdownContent";
import type { RunSummary, RunTrigger } from "@/lib/run-history";

const TRIGGER_LABEL: Record<RunTrigger, string> = {
  start: "First run",
  "follow-up": "Follow-up",
  retry: "Retry",
  resume: "Resumed",
};

/**
 * What each earlier run of the task ended with (newest first), on the Result tab. Retries
 * and follow-ups keep the activity log, so these stay readable after the task runs again.
 * Each run is collapsed to a one-line header; the full log is on the Activity tab.
 */
export function EarlierRuns({ runs }: { runs: RunSummary[] }) {
  if (runs.length === 0) return null;
  return (
    <section className="min-w-0">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-muted-foreground shrink-0"><History className="size-4" /></span>
        <h3 className="text-sm font-semibold">Earlier runs ({runs.length})</h3>
      </div>
      <div className="flex flex-col gap-2">
        {runs.map((run) => (
          <details key={run.number} className="group rounded-lg border border-border bg-muted/30 min-w-0">
            <summary className="flex flex-wrap items-center gap-x-2 gap-y-1 cursor-pointer px-3 py-2 text-sm select-none">
              <span className="font-medium">Run {run.number}</span>
              <span className="text-xs rounded bg-muted px-1.5 py-0.5 text-muted-foreground">{TRIGGER_LABEL[run.trigger]}</span>
              <span className="text-xs text-muted-foreground">{new Date(run.startedAt).toLocaleString()}</span>
            </summary>
            <div className="px-3 pb-3 flex flex-col gap-3 min-w-0">
              {run.request && (
                <div className="min-w-0">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">Request</p>
                  <p className="text-sm whitespace-pre-wrap break-words">{run.request}</p>
                </div>
              )}
              <div className="min-w-0 text-sm break-words">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">Result</p>
                <MarkdownContent content={run.result ?? ""} />
              </div>
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}

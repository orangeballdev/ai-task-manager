"use client";
// Where an agent's proposed or planned task would start and where its finished work would go, on
// its approval card and in the detail pane, so it's known before it's approved. Resolved by the
// server with the settings as they are now (proposalBranches() in task-suggestions-store.ts).
import type { ReactNode } from "react";
import type { InboxItem } from "@/lib/inbox";
import { branchPreviewText, type BranchLine } from "@/lib/task-branches";

const branch = (text: string) => <span className="font-mono text-[0.93em] [overflow-wrap:anywhere]">{text}</span>;

function Lines({ lines, mono }: { lines: BranchLine[]; mono: boolean }): ReactNode {
  return lines.map((l, i) => (
    <span key={i}>
      {i > 0 ? ", " : ""}
      {l.repo ? <>{l.repo}: </> : null}
      {mono ? branch(l.text) : l.text}
      {l.source ? <span className="text-muted-foreground"> ({l.source})</span> : null}
    </span>
  ));
}

/** The list card's line. Nothing for an item without branches. */
export function BranchSummary({ item }: { item: Pick<InboxItem, "branches"> }) {
  if (!item.branches) return null;
  const { startsFrom, destination } = branchPreviewText(item.branches);
  return (
    <p className="mt-1 text-[13px] text-[var(--duet-text2)]" data-testid="inbox-branches">
      <span className="text-muted-foreground">Starts from </span><Lines lines={startsFrom} mono />
      <span className="text-muted-foreground"> · When finished: </span><Lines lines={[destination]} mono={false} />
    </p>
  );
}

/** The detail pane's rows. */
export function BranchRows({ item }: { item: Pick<InboxItem, "branches"> }) {
  if (!item.branches) return null;
  const { startsFrom, destination } = branchPreviewText(item.branches);
  const row = "flex justify-between gap-4 border-b border-line py-1.5 last:border-0";
  return (
    <>
      <div className={row} data-testid="inbox-branches"><dt className="shrink-0 text-muted-foreground">Starts from</dt><dd className="min-w-0 text-right"><Lines lines={startsFrom} mono /></dd></div>
      <div className={row}><dt className="shrink-0 text-muted-foreground">When finished</dt><dd className="min-w-0 text-right [overflow-wrap:anywhere]"><Lines lines={[destination]} mono={false} /></dd></div>
    </>
  );
}

// A simple Inbox: every task that needs the user — waiting for a decision (awaiting_approval:
// a team stage or a tool request) or finished and not reviewed yet (In Review). Decisions
// are made on the task page. Extension point: the full Inbox (approve / reject / reply in
// place, agent items, proposals, questions) replaces InboxItem's "Open" action and adds
// more `InboxKind`s; loadNeedsYouTasks() (src/lib/shell-store.ts) is the shared query, the
// same one behind the sidebar's badge.
import type { Metadata } from "next";
import Link from "next/link";
import { CheckCircle2, Hand, Inbox as InboxIcon } from "lucide-react";
import { loadNeedsYouTasks, type ShellTask } from "@/lib/shell-store";
import { timeAgo } from "@/lib/shell";
import { StatusWord } from "@/components/shell/StatusWord";
import { WorkloadIcon } from "@/components/shell/icons";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Inbox · AI Task Manager" };

type InboxKind = "approval" | "review";
const kindOf = (t: ShellTask): InboxKind => (t.status === "awaiting_approval" ? "approval" : "review");

const FILTERS: { key: "all" | InboxKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "approval", label: "Approvals" },
  { key: "review", label: "To review" },
];

function InboxItem({ task, now }: { task: ShellTask; now: Date }) {
  const kind = kindOf(task);
  return (
    <article className="mb-2.5 flex gap-4 rounded-card border border-line bg-background px-[18px] pb-4 pt-[18px] transition-colors hover:border-line2" data-kind={kind}>
      <span className={`grid size-9 shrink-0 place-items-center rounded-[11px] ${kind === "approval" ? "bg-status-needs-bg text-status-needs" : "bg-status-review-bg text-status-review"}`} aria-hidden="true">
        {kind === "approval" ? <Hand className="size-[18px]" /> : <CheckCircle2 className="size-[18px]" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-[550] text-[var(--duet-text2)]">
            <WorkloadIcon workload={task.workload} className="size-3.5" />
            <span className={task.contextIsRepo ? "font-mono text-[12.5px]" : ""}>{task.context}</span>
          </span>
          <span className="rounded-md bg-tag px-2 py-0.5 text-xs font-[550] text-[var(--duet-text2)]">
            {kind === "approval" ? "Approval" : "To review"}
          </span>
          <span className="ml-auto text-faint">{timeAgo(task.updatedAt, now)}</span>
        </div>
        <h2 className="mb-1 mt-[7px] text-base font-semibold tracking-[-0.005em]">
          <Link href={`/tasks/${task.id}`} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{task.title}</Link>
        </h2>
        <p className="text-[14.5px] text-[var(--duet-text2)]">
          <StatusWord label={task.statusLabel} tone={task.tone} />
          {" · "}
          {kind === "approval" ? "A stage or a tool request is waiting for your decision." : "Finished. Review the result and move it to Done."}
        </p>
        <div className="mt-3.5 flex gap-2">
          <Link
            href={`/tasks/${task.id}`}
            className="inline-flex h-[30px] items-center gap-1.5 rounded-[10px] bg-primary px-[11px] text-[13px] font-[550] text-primary-foreground outline-none hover:brightness-125 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            {kind === "approval" ? "Decide" : "Review"}
          </Link>
        </div>
      </div>
    </article>
  );
}

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  const { type } = await searchParams;
  const filter = type === "approval" || type === "review" ? type : "all";
  const tasks = await loadNeedsYouTasks();
  const counts = { all: tasks.length, approval: tasks.filter((t) => kindOf(t) === "approval").length, review: tasks.filter((t) => kindOf(t) === "review").length };
  const shown = filter === "all" ? tasks : tasks.filter((t) => kindOf(t) === filter);
  const now = new Date();

  return (
    <div className="w-full flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-sm text-muted-foreground" data-testid="inbox-summary">
          {counts.all === 0 ? "Nothing needs you right now." : `${counts.all} need${counts.all === 1 ? "s" : ""} you · ${counts.approval} waiting for a decision · ${counts.review} to review`}
        </p>
        <nav aria-label="Filter" className="flex flex-wrap gap-2">
          {FILTERS.map((f) => {
            const on = f.key === filter;
            return (
              <Link
                key={f.key}
                href={f.key === "all" ? "/inbox" : `/inbox?type=${f.key}`}
                aria-current={on ? "page" : undefined}
                className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-[13px] text-[13.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${on ? "border-primary bg-primary text-primary-foreground" : "border-line2 bg-background text-[var(--duet-text2)] hover:bg-hover"}`}
              >
                {f.label}
                <span className={on ? "text-white/65" : "text-faint"}>{counts[f.key]}</span>
              </Link>
            );
          })}
        </nav>
      </div>
      {shown.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-card border border-dashed border-line2 px-6 py-14 text-center">
          <InboxIcon className="size-7 text-faint" aria-hidden="true" />
          <p className="font-[550]">You&apos;re all caught up</p>
          <p className="text-sm text-muted-foreground">Tasks waiting for a decision or a review show up here.</p>
        </div>
      ) : (
        <div className="max-w-[920px]">
          {shown.map((t) => <InboxItem key={t.id} task={t} now={now} />)}
        </div>
      )}
    </div>
  );
}

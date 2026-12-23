"use client";
// The task bits of an Inbox item (list card and split-view detail): its task's result — the
// latest run's last agent message, else the changes / PR summary — as markdown, collapsed when
// long with "Show more" (fetching the full text from GET /api/inbox/item when the list only sent
// a preview), and a "View task" button to the task page. Both stop the click from reaching the
// card, so neither selects the item nor touches its Approve / Reject actions.
import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { resultIsLong, resultLabel, type InboxItem, type InboxTaskResult } from "@/lib/inbox";
import { MarkdownContent } from "@/components/MarkdownContent";

const btn = "inline-flex items-center gap-1.5 rounded-[10px] font-[550] outline-none transition focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50";
const btnSec = `${btn} border border-line2 bg-background hover:bg-hover`;

/** "View task" → /tasks/<id>. Nothing for items with no task (a proposal, a chat action). */
export function ViewTaskButton({ item, large = false }: { item: Pick<InboxItem, "task">; large?: boolean }) {
  if (!item.task) return null;
  return (
    <Link
      href={item.task.href}
      onClick={(e) => e.stopPropagation()}
      title={`Open the task details: ${item.task.title}`}
      aria-label={`View task: ${item.task.title}`}
      data-testid="inbox-view-task"
      className={`${btnSec} ${large ? "h-10 px-[18px] text-[14.5px]" : "h-[30px] px-[11px] text-[13px]"}`}
    >
      <ExternalLink className={large ? "size-4" : "size-3.5"} aria-hidden="true" />
      View task
    </Link>
  );
}

async function fetchFullResult(id: string): Promise<InboxTaskResult | null> {
  try {
    const res = await fetch(`/api/inbox/item?id=${encodeURIComponent(id)}`, { cache: "no-store" });
    if (!res.ok) return null;
    const out = (await res.json()) as { item?: InboxItem };
    return out.item?.result ?? null;
  } catch {
    return null;
  }
}

/**
 * The item's task result. Nothing for items with no task; a short "No result yet" line (only
 * when `placeholder`, i.e. in the detail pane) for a task that hasn't written one.
 */
export function TaskResultPanel({ item, large = false, placeholder = false }: { item: Pick<InboxItem, "id" | "task" | "result">; large?: boolean; placeholder?: boolean }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<InboxTaskResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!item.task || item.result === undefined) return null;
  const preview = item.result;
  if (!preview) {
    return placeholder ? <p className="mt-4 text-[13px] text-muted-foreground" data-testid="inbox-result-empty">No result yet.</p> : null;
  }
  const shown = full ?? preview;
  const long = resultIsLong(preview);
  const collapsed = long && !open;

  async function toggle(e: React.MouseEvent) {
    e.stopPropagation();
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (preview!.truncated && !full) {
      setLoading(true);
      const r = await fetchFullResult(item.id);
      setLoading(false);
      if (r) setFull(r); else setFailed(true);
    }
  }

  return (
    <div
      className={`${large ? "mt-5" : "mt-3"} rounded-[14px] border border-line bg-background px-4 py-3`}
      data-testid="inbox-result"
      data-collapsed={collapsed ? "true" : "false"}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="mb-1.5 text-[12.5px] font-semibold text-muted-foreground">{resultLabel(shown)}</div>
      <div className={`relative ${collapsed ? (large ? "max-h-64" : "max-h-40") + " overflow-hidden" : ""}`}>
        <MarkdownContent content={shown.text} />
        {collapsed ? <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-background to-transparent" aria-hidden="true" /> : null}
      </div>
      {long ? (
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            data-testid="inbox-result-toggle"
            className="inline-flex touch:min-h-11 items-center gap-1 rounded text-[13px] font-[550] text-[var(--duet-text2)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {open ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
            {open ? "Show less" : preview.truncated ? "Show full result" : "Show more"}
          </button>
          {loading ? <span className="text-[12.5px] text-muted-foreground">Loading…</span> : null}
          {failed && open ? <span className="text-[12.5px] text-muted-foreground">Couldn&apos;t load the rest — open the task to read it all.</span> : null}
        </div>
      ) : null}
    </div>
  );
}

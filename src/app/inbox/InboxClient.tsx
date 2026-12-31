"use client";
// The Inbox (Calm Duet). Below 1280px — or when the user picks "List" — a single column you scan
// top to bottom with every item expanded (design Variant 1). At 1280px and up it is a split view
// by default: the list on the left, the selected item in full on the right with its context, a
// reply / feedback box and its actions (Variant 2's layout only). j/k or ↑/↓ move the selection,
// Enter opens it, u marks it unread / read. Approve / Reject collapse the item with Undo for a few
// seconds before the decision is sent (POST /api/inbox/decide). The list refreshes from
// GET /api/inbox every 10 s.
//
// Like an email inbox: new items are unread (bold title, blue dot); opening one — clicking it in
// the list, Enter, or keeping it selected in the split view for READ_DWELL_MS — marks it read
// (POST /api/inbox/read, stored per user) but leaves it here until it's decided. Filters (type,
// from, workload, repository, unread) combine and live in the URL: Unread (the default) / All tabs,
// and one Filter menu for the rest, whose picks show as removable chips. An item opened on the
// Unread tab stays listed until the filters change, so it doesn't vanish while it's being read.
// An agent's update (agent_update) is only there to be read: it comes after everything that needs
// a decision, looks lighter, and has Dismiss instead of Approve / Reject and a reply box.
// Pure rules in src/lib/inbox.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, Brain, CheckCircle2, Columns2, Flag, Hand, HelpCircle, Inbox as InboxIcon, Info, Lightbulb, List, ListFilter, Mail, MailOpen, MessageSquare, PenLine, Send, Sparkles, Wrench, X } from "lucide-react";
import {
  ALWAYS_ALLOW_ACTION,
  NO_INBOX_FILTERS,
  READ_DWELL_MS,
  activeFilterChips,
  effectiveInboxView,
  feedbackProblem,
  filterInbox,
  groupByDay,
  hasActiveFilter,
  idsToMarkRead,
  inboxFilterMenus,
  inboxFilterQuery,
  inboxKeyAction,
  inboxSummary,
  moveInboxSelection,
  needsYouTotal,
  readInboxView,
  reconcileSelection,
  showRepoFilter,
  unreadCount,
  writeInboxView,
  type InboxActionSpec,
  type InboxItem,
  type InboxUrlFilters,
  type InboxViewPref,
} from "@/lib/inbox";
import type { InboxListing } from "@/lib/inbox-store";
import { timeAgo } from "@/lib/shell";
import { WorkloadIcon } from "@/components/shell/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MarkdownContent } from "@/components/MarkdownContent";
import { confirmAlwaysAllow } from "@/components/approvals/confirm-always-allow";
import { BranchRows, BranchSummary } from "./InboxBranches";
import { TaskResultPanel, ViewTaskButton } from "./InboxTaskResult";
import { postRead, useInboxDecisions, type Pending } from "./use-inbox-decisions";
import { DISMISS_QUICK_REASONS, composeDismissReason } from "@/lib/task-suggestions";

const POLL_MS = 10_000;

const TONE_CLASS: Record<InboxItem["tone"], string> = {
  needs: "bg-status-needs-bg text-status-needs",
  review: "bg-status-review-bg text-status-review",
  bad: "bg-status-bad-bg text-status-bad",
  info: "bg-soft text-muted-foreground",
};

function KindIcon({ item, className }: { item: InboxItem; className?: string }) {
  if (item.kind === "agent_update") return item.tone === "bad" ? <AlertTriangle className={className} /> : <Info className={className} />;
  if (item.kind === "run_flag") return <Flag className={className} />;
  if (item.kind === "chat_action") return <MessageSquare className={className} />;
  if (item.kind === "tool_request") return <Wrench className={className} />;
  if (item.kind === "memory_note") return <Brain className={className} />;
  if (item.kind === "agent_suggestion") return <Sparkles className={className} />;
  if (item.kind === "voice_rule") return <PenLine className={className} />;
  if (item.type === "review") return <CheckCircle2 className={className} />;
  if (item.type === "proposal") return <Lightbulb className={className} />;
  if (item.type === "question") return <HelpCircle className={className} />;
  return <Hand className={className} />;
}

function TypeIcon({ item, size = 36 }: { item: InboxItem; size?: number }) {
  return (
    <span className={`grid shrink-0 place-items-center rounded-[11px] ${TONE_CLASS[item.tone]}`} style={{ width: size, height: size }} aria-hidden="true">
      <KindIcon item={item} className="size-[18px]" />
    </span>
  );
}

function Avatar({ item, size = 22 }: { item: InboxItem; size?: number }) {
  if (item.agent) {
    return (
      <span className="grid shrink-0 place-items-center rounded-md font-bold" style={{ width: size, height: size, fontSize: Math.round(size * 0.38), background: item.agent.avatarBg, color: item.agent.avatarFg }} aria-hidden="true">
        {item.agent.initials}
      </span>
    );
  }
  if (item.kind === "chat_action") {
    return (
      <span className="grid shrink-0 place-items-center rounded-md bg-soft text-[var(--duet-text2)]" style={{ width: size, height: size }} aria-hidden="true">
        <MessageSquare className="size-3.5" />
      </span>
    );
  }
  return (
    <span className="grid shrink-0 place-items-center rounded-md bg-soft text-[var(--duet-text2)]" style={{ width: size, height: size }} aria-hidden="true">
      <WorkloadIcon workload={item.task?.workload ?? item.workload ?? "coding"} className="size-3.5" />
    </span>
  );
}

const sourceName = (item: InboxItem) => (item.conversation ? `Assistant · ${item.conversation.title}` : item.agent?.name ?? item.task?.title ?? "Task");

/** The unread dot (blue, like unread mail), with the state for screen readers. */
function UnreadDot({ item, className = "" }: { item: InboxItem; className?: string }) {
  if (item.read) return <span className="sr-only">Read.</span>;
  return (
    <>
      <span className={`size-2 shrink-0 rounded-full bg-status-unread ${className}`} aria-hidden="true" data-testid="inbox-unread-dot" />
      <span className="sr-only">Unread.</span>
    </>
  );
}

/** "Can't be undone" — on chat actions that delete or cancel something. */
function DestructiveTag({ item }: { item: InboxItem }) {
  if (!item.destructive) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-status-bad-bg px-2 py-0.5 text-xs font-[550] text-status-bad" data-testid="inbox-destructive">
      <AlertTriangle className="size-3" aria-hidden="true" />
      Can&apos;t be undone
    </span>
  );
}

/** Per-item "Mark unread" / "Mark read". */
function ReadToggle({ item, onToggle, compact = false }: { item: InboxItem; onToggle: (item: InboxItem) => void; compact?: boolean }) {
  const label = item.read ? "Mark unread" : "Mark read";
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onToggle(item); }}
      title={`${label} (u)`}
      aria-label={`${label}: ${item.title}`}
      data-testid="inbox-read-toggle"
      className={`inline-flex touch:min-h-11 touch:min-w-11 items-center justify-center gap-1.5 rounded-[10px] text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring ${compact ? "h-7 px-2" : "h-[30px] px-[11px]"}`}
    >
      {item.read ? <Mail className="size-3.5" aria-hidden="true" /> : <MailOpen className="size-3.5" aria-hidden="true" />}
      {compact ? null : label}
    </button>
  );
}

/** An external call waiting for approval: what each button does, then every detail of the call. */
function CallDetails({ call }: { call: NonNullable<InboxItem["call"]> }) {
  const short = call.fields.filter((f) => !f.long);
  return (
    <div className="mt-4 flex flex-col gap-3 text-[14px]" data-testid="inbox-call">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-[12px] bg-status-ok-bg px-3.5 py-3"><div className="mb-0.5 font-semibold text-status-ok">If you approve</div>{call.approve}</div>
        <div className="rounded-[12px] bg-soft px-3.5 py-3"><div className="mb-0.5 font-semibold">If you reject</div>{call.reject}</div>
      </div>
      <div className="rounded-[12px] border border-line px-3.5 py-1.5">
        {call.fields.length === 0 ? <p className="py-1.5 text-muted-foreground">This call has no details.</p> : null}
        {short.length > 0 ? (
          <dl>
            {short.map((f, i) => (
              <div key={i} className="grid gap-x-4 border-b border-line py-2 last:border-0 sm:grid-cols-[150px_minmax(0,1fr)]">
                <dt className="text-muted-foreground">{f.label}</dt>
                <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{f.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {call.fields.filter((f) => f.long).map((f, i) => (
          <div key={i} className={`py-2.5 ${i > 0 || short.length > 0 ? "border-t border-line" : ""}`}>
            <div className="mb-1.5 text-muted-foreground">{f.label}</div>
            <div tabIndex={0} role="group" aria-label={f.label} className="max-h-96 overflow-y-auto whitespace-pre-wrap rounded-[10px] bg-soft px-3 py-2.5 text-[13.5px] leading-relaxed [overflow-wrap:anywhere]">{f.value}</div>
          </div>
        ))}
      </div>
      <p className="text-[12.5px] text-muted-foreground">Tool: <span className="font-mono">{call.server}/{call.tool}</span>. Why you’re asked: {call.why}</p>
    </div>
  );
}

function Preview({ item, large = false }: { item: InboxItem; large?: boolean }) {
  const p = item.preview;
  if (!p) return null;
  if (p.kind === "steps") {
    return (
      <div className="mt-3 flex flex-wrap gap-1.5">
        {p.steps.map((s) => (
          <span
            key={s.name}
            className={`rounded-full border px-2.5 py-1 text-[12.5px] ${s.state === "done" ? "border-transparent bg-status-ok-bg text-status-ok" : s.state === "current" ? "border-status-needs font-semibold text-status-needs" : "border-line2 text-muted-foreground"}`}
          >
            {s.name}{s.state === "done" ? " ✓" : ""}
          </span>
        ))}
      </div>
    );
  }
  if (p.kind === "packages") {
    return (
      <div className="mt-3 inline-flex max-w-full flex-col gap-1 rounded-[10px] bg-soft px-3 py-2.5 text-[13.5px]">
        {p.items.map((it) => (
          <div key={it.label} className="min-w-0">
            <span className="font-mono text-[12.5px]">{it.label}</span>
            {large && it.reason ? <span className="text-muted-foreground">: {it.reason}</span> : null}
          </div>
        ))}
        {p.note ? <div className="text-muted-foreground">{p.note}</div> : null}
      </div>
    );
  }
  if (p.kind === "text") {
    return (
      <div className="mt-3 whitespace-pre-wrap rounded-[10px] border-l-[3px] border-line2 bg-soft px-3.5 py-3 text-[13.5px]">
        <div className="text-muted-foreground">{p.label}</div>
        {p.text}
      </div>
    );
  }
  if (p.kind === "diff") {
    const lines = large ? p.lines : p.lines.slice(0, 12);
    return (
      <div className="mt-3 overflow-x-auto rounded-[10px] border border-line bg-soft py-2 font-mono text-[12.5px]" aria-label={`${p.label}: proposed change`}>
        {lines.map((l, i) => (
          <div
            key={i}
            className={`whitespace-pre-wrap px-3 ${l.op === "+" ? "bg-status-ok-bg text-status-ok" : l.op === "-" ? "bg-status-bad-bg text-status-bad line-through decoration-1" : "text-muted-foreground"}`}
          >
            <span aria-hidden="true">{l.op === " " ? "  " : `${l.op} `}</span>
            <span className="sr-only">{l.op === "+" ? "Added: " : l.op === "-" ? "Removed: " : ""}</span>
            {l.text}
          </div>
        ))}
        {lines.length < p.lines.length ? <div className="px-3 text-muted-foreground">… {p.lines.length - lines.length} more lines</div> : null}
      </div>
    );
  }
  if (p.kind === "media") {
    return (
      <div className="mt-3 flex flex-wrap gap-2.5">
        {p.items.map((m) => (
          <figure key={m.src} className={`relative aspect-[9/16] overflow-hidden rounded-[10px] ${large ? "w-[150px]" : "w-[92px]"}`}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={m.src} alt="" className="size-full object-cover" />
            <figcaption className="absolute inset-x-1.5 bottom-1.5 text-[10.5px] font-semibold leading-tight text-white [text-shadow:0_1px_4px_rgba(0,0,0,.5)]">{m.caption}</figcaption>
          </figure>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-3 flex flex-wrap gap-2 text-[13.5px]">
      {p.items.map((l) => (
        <a key={`${l.href} ${l.label}`} href={l.href} target="_blank" rel="noreferrer" className="rounded-md bg-tag px-2 py-0.5 font-[550] text-[var(--duet-text2)] hover:underline">{l.label} ↗</a>
      ))}
    </div>
  );
}

const btn = "inline-flex touch:min-h-11 items-center gap-1.5 rounded-[10px] font-[550] outline-none transition focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50";
const btnPri = `${btn} bg-primary text-primary-foreground hover:brightness-125`;
const btnSec = `${btn} border border-line2 bg-background hover:bg-hover`;
const btnGhost = `${btn} text-[var(--duet-text2)] hover:bg-hover`;
const btnDanger = `${btn} bg-status-bad text-white hover:brightness-110`;

/** The collapsed state after Approve / Reject: "Approved · Undo", then "Sending…". */
function Resolved({ pending, onUndo, large }: { pending: Pending; onUndo: () => void; large?: boolean }) {
  return (
    <div className={`flex items-center gap-1.5 font-[550] text-status-ok ${large ? "mt-6 text-[14.5px]" : "mt-3 text-[13.5px]"}`} role="status">
      <CheckCircle2 className="size-4" aria-hidden="true" />
      {pending.spec.done}
      {pending.sending ? (
        <span className="ml-1.5 font-normal text-muted-foreground">Sending…</span>
      ) : (
        <button type="button" onClick={onUndo} className="ml-1.5 touch:ml-0 touch:min-h-11 touch:px-2 font-normal text-muted-foreground underline outline-none focus-visible:ring-2 focus-visible:ring-ring">Undo</button>
      )}
    </div>
  );
}

interface ActProps {
  item: InboxItem;
  pending: Pending | undefined;
  onAct: (item: InboxItem, spec: InboxActionSpec, feedback: string) => boolean | Promise<boolean>;
  onUndo: (item: InboxItem) => void;
  onToggleRead: (item: InboxItem) => void;
}

/** "Always allow this tool" on an external tool's approval: confirmed first, then an approve that adds the rule. */
function AlwaysAllowButton({ item, className, onConfirmed }: { item: InboxItem; className: string; onConfirmed: (spec: InboxActionSpec) => void }) {
  const target = item.alwaysAllow;
  if (!target) return null;
  return (
    <button type="button" className={className} onClick={() => void confirmAlwaysAllow(target, item.agent?.name).then((ok) => { if (ok) onConfirmed(ALWAYS_ALLOW_ACTION); })}>
      {ALWAYS_ALLOW_ACTION.label}
    </button>
  );
}

/** Optional quick reasons when dismissing an agent's proposal; one click selects or clears one. */
function QuickReasons({ value, onChange, large }: { value: string | null; onChange: (v: string | null) => void; large?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick reason (optional)">
      <span className={`text-muted-foreground ${large ? "text-[13.5px]" : "text-[12.5px]"}`}>Reason:</span>
      {DISMISS_QUICK_REASONS.map((r) => (
        <button
          key={r}
          type="button"
          aria-pressed={value === r}
          onClick={(e) => { e.stopPropagation(); onChange(value === r ? null : r); }}
          className={`touch:min-h-10 touch:px-3 rounded-full border px-2.5 py-0.5 text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${value === r ? "border-status-needs bg-status-needs-bg font-semibold text-status-needs" : "border-line2 text-[var(--duet-text2)] hover:bg-hover"}`}
        >
          {r}
        </button>
      ))}
    </div>
  );
}

/** List mode: every item expanded, actions inline; Reply / a change request opens a box under it. */
export function InboxCard({ item, pending, onAct, onUndo, onToggleRead, selected, now, cardRef, onSelect }: ActProps & { selected: boolean; now: Date; cardRef: (el: HTMLElement | null) => void; onSelect: () => void }) {
  const [composer, setComposer] = useState<InboxActionSpec | null>(null);
  const [text, setText] = useState("");
  const [quick, setQuick] = useState<string | null>(null);
  const { primary, secondary, reply } = item.actions;
  const isProposal = item.kind === "proposal";

  function press(spec: InboxActionSpec) {
    if (composer?.decision === spec.decision || (spec.feedback !== "required" && !composer)) {
      // A proposal's quick reason goes in front of the free text ("Wrong topic — …").
      const feedback = isProposal && spec.decision === "reject" ? composeDismissReason(quick, text) ?? "" : text;
      void Promise.resolve(onAct(item, spec, feedback)).then((ok) => { if (ok) { setComposer(null); setText(""); setQuick(null); } });
      return;
    }
    setComposer(spec);
  }

  return (
    <article
      ref={cardRef}
      onClick={onSelect}
      data-kind={item.kind}
      data-read={item.read ? "true" : "false"}
      data-selected={selected || undefined}
      className={`mb-2.5 flex gap-3 sm:gap-4 rounded-card border bg-background px-3.5 sm:px-[18px] pb-4 pt-[18px] transition-[border-color,opacity] ${pending ? "opacity-55" : ""} ${selected ? "border-line2 ring-2 ring-focus-soft" : "border-line hover:border-line2"}`}
    >
      <TypeIcon item={item} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-[550] text-[var(--duet-text2)]">
            <Avatar item={item} />
            <span className="truncate">{sourceName(item)}</span>
          </span>
          <span className="rounded-md bg-tag px-2 py-0.5 text-xs font-[550] text-[var(--duet-text2)]">{item.tag}</span>
          <DestructiveTag item={item} />
          <span className="ml-auto inline-flex items-center gap-2 text-faint">
            {timeAgo(item.createdAt, now)}
            <UnreadDot item={item} />
          </span>
        </div>
        <h2 className={`mb-1 mt-[7px] text-base tracking-[-0.005em] ${item.read ? "font-normal" : "font-semibold"}`} data-testid="inbox-item-title">
          <Link href={item.href} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{item.title}</Link>
        </h2>
        <p className="text-[14.5px] text-[var(--duet-text2)]">{item.summary}</p>
        {item.agent && item.task ? <p className="mt-1 text-[13px] text-muted-foreground">Task: <Link href={item.task.href} className="hover:underline">{item.task.title}</Link></p> : null}
        {item.conversation ? <p className="mt-1 text-[13px] text-muted-foreground">From the chat <Link href={item.conversation.href} className="font-[550] text-[var(--duet-text2)] hover:underline">“{item.conversation.title}” →</Link></p> : null}
        <BranchSummary item={item} />
        {item.call ? <CallDetails call={item.call} /> : <Preview item={item} />}
        {item.type === "proposal" && item.body && item.body.trim() !== item.summary.trim() ? (
          <details className="mt-3 text-[14px]" onClick={(e) => e.stopPropagation()}>
            <summary className="w-fit touch:py-2.5 cursor-pointer rounded font-[550] text-[var(--duet-text2)] outline-none focus-visible:ring-2 focus-visible:ring-ring">Show full details</summary>
            <div className="mt-2 rounded-[12px] border border-line px-3.5 py-3"><MarkdownContent content={item.body} /></div>
          </details>
        ) : null}
        <TaskResultPanel item={item} />
        {pending ? (
          <Resolved pending={pending} onUndo={() => onUndo(item)} />
        ) : (
          <>
            {composer && (
              <div className="mt-3.5 flex flex-col gap-2">
                {isProposal && composer.decision === "reject" ? <QuickReasons value={quick} onChange={setQuick} /> : null}
                <textarea
                  autoFocus
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) press(composer); }}
                  placeholder={composer.decision === "reply" || item.kind === "voice_rule" ? item.replyPlaceholder : composer.feedback === "required" ? "What should change?" : "Add a note (optional)"}
                  rows={3}
                  className="w-full resize-y rounded-[12px] border border-line2 bg-background px-3 py-2 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            )}
            <div className="mt-3.5 flex flex-wrap gap-2">
              {composer ? (
                <>
                  <button type="button" className={`${btnPri} h-[30px] px-[11px] text-[13px]`} onClick={() => press(composer)}>
                    {composer.decision === "reply" ? <><Send className="size-3.5" />{isProposal ? composer.label : "Send"}</> : composer.label}
                  </button>
                  <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => { setComposer(null); setText(""); setQuick(null); }}>Cancel</button>
                </>
              ) : (
                <>
                  {primary ? <button type="button" className={`${item.destructive ? btnDanger : btnPri} h-[30px] px-[11px] text-[13px]`} onClick={() => press(primary)}>{primary.label}</button> : null}
                  <AlwaysAllowButton item={item} className={`${btnSec} h-[30px] px-[11px] text-[13px]`} onConfirmed={press} />
                  <button type="button" className={`${btnSec} h-[30px] px-[11px] text-[13px]`} onClick={() => press(secondary)}>{secondary.label}</button>
                  {reply ? <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => setComposer(reply)}>{isProposal ? `${reply.label}…` : "Reply"}</button> : null}
                  {item.kind === "voice_rule" && primary?.feedback === "optional" ? (
                    <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => setComposer(primary)}>Reword…</button>
                  ) : null}
                  {item.kind === "agent_suggestion" ? (
                    <Link href={item.href} onClick={(e) => e.stopPropagation()} className={`${btnGhost} h-[30px] px-[11px] text-[13px]`}>Edit &amp; approve…</Link>
                  ) : null}
                  {secondary.feedback === "optional" && (!reply || isProposal) ? (
                    <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => setComposer(secondary)}>{secondary.label} with a reason…</button>
                  ) : null}
                  <span className="ml-auto flex items-center gap-2">
                    <ViewTaskButton item={item} />
                    <ReadToggle item={item} onToggle={onToggleRead} />
                  </span>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </article>
  );
}

/**
 * List mode, an agent's update: something to read, so it's lighter than the cards above it — no
 * border or icon tile, the text itself as the link to the full cycle, and only Dismiss.
 */
export function InboxUpdateCard({ item, pending, onAct, onUndo, onToggleRead, selected, now, cardRef, onSelect }: ActProps & { selected: boolean; now: Date; cardRef: (el: HTMLElement | null) => void; onSelect: () => void }) {
  return (
    <article
      ref={cardRef}
      onClick={onSelect}
      aria-label={item.title}
      data-kind={item.kind}
      data-read={item.read ? "true" : "false"}
      data-selected={selected || undefined}
      className={`mb-1 rounded-card px-3.5 py-3 sm:px-[18px] transition-opacity ${pending ? "opacity-55" : ""} ${selected ? "bg-soft ring-2 ring-focus-soft" : "hover:bg-hover"}`}
    >
      <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <Avatar item={item} size={20} />
        <span className="min-w-0 truncate font-[550] text-[var(--duet-text2)]">{sourceName(item)}</span>
        <UpdateProblem item={item} />
        <span className="ml-auto inline-flex shrink-0 items-center gap-2 text-faint">
          {timeAgo(item.createdAt, now)}
          <UnreadDot item={item} />
        </span>
      </div>
      <p className={`mt-1.5 text-[14.5px] [overflow-wrap:anywhere] ${item.read ? "text-muted-foreground" : "text-foreground"}`} data-testid="inbox-item-title">
        <Link href={item.href} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{item.summary}</Link>
      </p>
      {pending ? (
        <Resolved pending={pending} onUndo={() => onUndo(item)} />
      ) : (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-1">
          <UpdateLinks item={item} className={`${btnGhost} h-[30px] px-2 text-[13px]`} />
          <span className="ml-auto flex items-center gap-1">
            <ReadToggle item={item} onToggle={onToggleRead} />
            <button type="button" className={`${btnGhost} h-[30px] px-2 text-[13px]`} aria-label={`${item.actions.secondary.label}: ${item.title}`} onClick={(e) => { e.stopPropagation(); void onAct(item, item.actions.secondary, ""); }}>
              <X className="size-3.5" aria-hidden="true" />{item.actions.secondary.label}
            </button>
          </span>
        </div>
      )}
    </article>
  );
}

/** "Problem" / "Blocked" on an update about a failed cycle or a used-up budget. */
function UpdateProblem({ item }: { item: InboxItem }) {
  if (item.tone !== "bad") return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-[550] text-status-bad">
      <AlertTriangle className="size-3" aria-hidden="true" />{item.tag}
    </span>
  );
}

/** The full cycle, and the agent's tabs where what the cycle proposed is waiting. */
function UpdateLinks({ item, className }: { item: InboxItem; className: string }) {
  const tabs = item.preview?.kind === "links" ? item.preview.items : [];
  return (
    <>
      {[{ label: "View cycle", href: item.href }, ...tabs].map((l) => (
        <Link key={l.href} href={l.href} className={className}>{l.label}</Link>
      ))}
    </>
  );
}

/** Split mode, left column: a compact row — for an agent's update just the text, without the icon tile. */
function InboxRow({ item, pending, selected, now, rowRef, onSelect }: { item: InboxItem; pending: Pending | undefined; selected: boolean; now: Date; rowRef: (el: HTMLElement | null) => void; onSelect: () => void }) {
  const update = item.kind === "agent_update";
  return (
    <button
      type="button"
      ref={rowRef}
      onClick={onSelect}
      aria-current={selected || undefined}
      data-kind={item.kind}
      data-read={item.read ? "true" : "false"}
      className={`relative flex w-full gap-3 rounded-[14px] p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? "bg-pill" : "hover:bg-hover"} ${pending ? "opacity-50" : ""}`}
    >
      {!update && <TypeIcon item={item} size={32} />}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
          <Avatar item={item} size={18} />
          <span className="truncate">{sourceName(item)}</span>
          {update && <UpdateProblem item={item} />}
          <span className="ml-auto shrink-0 text-faint">{timeAgo(item.createdAt, now)}</span>
        </span>
        {update ? (
          <span className={`mt-[3px] line-clamp-2 pr-4 text-[13.5px] leading-snug ${item.read ? "text-muted-foreground" : "text-foreground"}`} data-testid="inbox-item-title">{pending ? pending.spec.done : item.summary}</span>
        ) : (
          <>
            <span className={`mb-0.5 mt-[3px] block pr-4 text-[14.5px] leading-snug ${item.read ? "font-normal" : "font-semibold"}`} data-testid="inbox-item-title">{item.title}</span>
            <span className="line-clamp-1 block text-[13px] text-muted-foreground">{pending ? pending.spec.done : `${item.tag} · ${item.summary}`}</span>
          </>
        )}
      </span>
      {!pending && <UnreadDot item={item} className="absolute bottom-4 right-3" />}
    </button>
  );
}

/** Split mode, right column, an agent's update: the text, where it came from, and Dismiss. */
function InboxUpdateDetail({ item, pending, onAct, onUndo, onToggleRead, now }: ActProps & { now: Date }) {
  return (
    <section aria-labelledby="inbox-detail-title" data-testid="inbox-detail">
      <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-muted-foreground">
        <Avatar item={item} />
        <h2 id="inbox-detail-title" className="font-[550] text-[var(--duet-text2)]">{item.title}</h2>
        <UpdateProblem item={item} />
        <span>· {timeAgo(item.createdAt, now)}</span>
        <span className="ml-auto"><ReadToggle item={item} onToggle={onToggleRead} /></span>
      </div>
      <p className="mt-3.5 text-[17px] leading-relaxed [overflow-wrap:anywhere]">{item.summary}</p>
      {pending ? (
        <Resolved pending={pending} onUndo={() => onUndo(item)} large />
      ) : (
        <div className="mt-6 flex flex-wrap gap-2.5 border-t border-line pt-5">
          <UpdateLinks item={item} className={`${btnSec} h-10 px-[18px] text-[14.5px]`} />
          <button type="button" className={`${btnGhost} h-10 px-[18px] text-[14.5px]`} onClick={() => void onAct(item, item.actions.secondary, "")}>{item.actions.secondary.label}</button>
        </div>
      )}
    </section>
  );
}

/** Split mode, right column: the item in full, its context, a reply / feedback box and its actions. */
function InboxDetail({ item, pending, onAct, onUndo, onToggleRead, now, replyRef }: ActProps & { now: Date; replyRef: React.RefObject<HTMLTextAreaElement | null> }) {
  const [text, setText] = useState("");
  const [quick, setQuick] = useState<string | null>(null);
  const { primary, secondary, reply } = item.actions;
  const isProposal = item.kind === "proposal";
  const run = (spec: InboxActionSpec) => {
    if (spec.feedback === "required" && !text.trim()) {
      toast.error(feedbackProblem(spec, text) ?? "Write something first.");
      replyRef.current?.focus();
      return;
    }
    // Approving starts the task as written: don't silently drop changes typed in the box.
    if (isProposal && spec.decision === "approve" && text.trim()) {
      toast.error("Approving starts it as written. Use Request changes to send your text, or clear the box.");
      replyRef.current?.focus();
      return;
    }
    const feedback = isProposal && spec.decision === "reject" ? composeDismissReason(quick, text) ?? "" : text;
    void Promise.resolve(onAct(item, spec, feedback)).then((ok) => { if (ok) { setText(""); setQuick(null); } });
  };
  return (
    <section aria-labelledby="inbox-detail-title" data-testid="inbox-detail">
      <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-muted-foreground">
        <span className="inline-flex items-center gap-[7px] font-[550] text-[var(--duet-text2)]"><Avatar item={item} />{sourceName(item)}</span>
        <span>·</span>
        <span className="rounded-md bg-tag px-2 py-0.5 text-xs font-[550] text-[var(--duet-text2)]">{item.tag}</span>
        <DestructiveTag item={item} />
        <span>· {timeAgo(item.createdAt, now)}</span>
        <span className="ml-auto"><ReadToggle item={item} onToggle={onToggleRead} /></span>
      </div>
      <h2 id="inbox-detail-title" className="mb-2.5 mt-3.5 text-[24px] font-semibold leading-tight tracking-[-0.015em]">{item.title}</h2>
      <p className="text-[16px] text-[var(--duet-text2)]">{item.summary}</p>
      {/* A rule approval's body shows the whole request, so its clipped preview would only repeat it. */}
      {item.kind === "rule_approval" ? null : <Preview item={item} large />}
      {item.call ? <CallDetails call={item.call} /> : item.body && item.body.trim() !== item.summary.trim() ? (
        <div className="mt-5 rounded-[14px] border border-line bg-background px-4 py-3.5 text-[14.5px]">
          <MarkdownContent content={item.body} className="[&_pre]:whitespace-pre-wrap" />
        </div>
      ) : null}
      <TaskResultPanel item={item} large placeholder />

      {pending ? (
        <Resolved pending={pending} onUndo={() => onUndo(item)} large />
      ) : (
        <>
          <div className="mt-6 flex flex-wrap gap-2.5 border-t border-line pt-5">
            {primary ? <button type="button" className={`${item.destructive ? btnDanger : btnPri} h-10 px-[18px] text-[14.5px]`} onClick={() => run(primary)}>{primary.label}</button> : null}
            <AlwaysAllowButton item={item} className={`${btnSec} h-10 px-[18px] text-[14.5px]`} onConfirmed={run} />
            <button type="button" className={`${btnSec} h-10 px-[18px] text-[14.5px]`} onClick={() => run(secondary)}>{secondary.label}</button>
            {item.kind === "agent_suggestion" ? (
              <Link href={item.href} className={`${btnGhost} h-10 px-[18px] text-[14.5px]`}>Edit &amp; approve…</Link>
            ) : null}
            <span className="ml-auto"><ViewTaskButton item={item} large /></span>
          </div>
          {isProposal ? <div className="mt-3.5"><QuickReasons value={quick} onChange={setQuick} large /></div> : null}
          {item.kind === "chat_action" ? (
            <p className="mt-3.5 text-[13px] text-muted-foreground">
              Same as the card in the chat: approving runs it and the assistant reports the result in{" "}
              <Link href={item.href} className="font-[550] text-[var(--duet-text2)] hover:underline">the conversation</Link>.
              To change what it prepared, reply there.
            </p>
          ) : (<>
          <div className="mt-3.5 flex items-end gap-2 rounded-[14px] border border-line2 py-2 pl-3.5 pr-2 focus-within:ring-2 focus-within:ring-ring">
            <textarea
              ref={replyRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && reply) run(reply);
              }}
              rows={2}
              placeholder={item.replyPlaceholder}
              aria-label={isProposal ? "Changes or reason" : reply ? "Reply or feedback" : "Reason"}
              className="min-h-[44px] flex-1 resize-y bg-transparent py-1 text-[14.5px] outline-none"
            />
            {reply ? (
              <button type="button" className={`${btnPri} h-9 px-3 text-[13.5px]`} onClick={() => run(reply)} title="Send (⌘/Ctrl + Enter)">
                <Send className="size-4" />{isProposal ? reply.label : "Send"}
              </button>
            ) : null}
          </div>
          <p className="mt-1.5 text-[12.5px] text-faint">
            {isProposal ? `${reply?.label} has the proposal rewritten and brings it back for you to check; nothing runs until you approve. With ${secondary.label}, text here is the reason.` : reply && primary ? `Text here goes with ${primary.label} as notes, is required for ${secondary.label}, or is sent on its own as a reply.` : `Text here is sent with ${secondary.label} as the reason.`}
          </p>
          </>)}
        </>
      )}

      <dl className="mt-7 rounded-[14px] border border-line px-4 py-2 text-[14px]">
        {item.agent ? (
          <div className="flex justify-between gap-4 border-b border-line py-1.5 last:border-0"><dt className="text-muted-foreground">Agent</dt><dd><Link href={item.agent.href} className="font-semibold hover:underline">{item.agent.name}</Link></dd></div>
        ) : null}
        {item.task ? (
          <>
            <div className="flex justify-between gap-4 border-b border-line py-1.5 last:border-0"><dt className="text-muted-foreground">Task</dt><dd className="min-w-0 truncate text-right"><Link href={item.task.href} className="hover:underline">{item.task.title}</Link></dd></div>
            <div className="flex justify-between gap-4 border-b border-line py-1.5 last:border-0"><dt className="text-muted-foreground">{item.task.contextIsRepo ? "Repository" : "Workload"}</dt><dd className={item.task.contextIsRepo ? "font-mono text-[13px]" : ""}>{item.task.context}</dd></div>
          </>
        ) : null}
        {item.conversation ? (
          <div className="flex justify-between gap-4 border-b border-line py-1.5 last:border-0"><dt className="text-muted-foreground">Conversation</dt><dd className="min-w-0 truncate text-right"><Link href={item.conversation.href} className="hover:underline">{item.conversation.title}</Link></dd></div>
        ) : null}
        {!item.task && item.repos.length ? (
          <div className="flex justify-between gap-4 border-b border-line py-1.5 last:border-0"><dt className="text-muted-foreground">Repository</dt><dd className="min-w-0 font-mono text-[13px] [overflow-wrap:anywhere]">{item.repos.join(", ")}</dd></div>
        ) : null}
        <BranchRows item={item} />
        <div className="flex justify-between gap-4 py-1.5"><dt className="shrink-0 text-muted-foreground">Open in full</dt><dd className="min-w-0 [overflow-wrap:anywhere]"><Link href={item.href} className="hover:underline">{item.href}</Link></dd></div>
      </dl>
    </section>
  );
}

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}


export function InboxClient({ initial, initialFilters = NO_INBOX_FILTERS }: { initial: InboxListing; initialFilters?: InboxUrlFilters }) {
  const router = useRouter();
  const [listing, setListing] = useState<InboxListing>(initial);
  const [filters, setFilters] = useState<InboxUrlFilters>(initialFilters);
  const { type, agent: source, workload, repo, unread: unreadOnly } = filters;
  // Items opened while the Unread tab is on: kept in the list although they're read now. Without
  // this the split view would select, read and drop one item after another on its own.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  const keep = useCallback((id: string) => setKept((k) => (k.has(id) ? k : new Set(k).add(id))), []);
  const setFilter = useCallback(<K extends keyof InboxUrlFilters>(key: K, value: InboxUrlFilters[K]) => {
    setKept(new Set());
    setFilters((f) => {
      const next = { ...f, [key]: value };
      // The Repository filter belongs to coding items: picking another workload clears it.
      if (key === "workload" && !showRepoFilter(value as string | null)) next.repo = null;
      return next;
    });
  }, []);
  const [selected, setSelected] = useState<string | null>(null);
  const [pref, setPref] = useState<InboxViewPref | null>(null);
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const nodes = useRef(new Map<string, HTMLElement>());
  const replyRef = useRef<HTMLTextAreaElement | null>(null);

  // View preference + viewport width (client only, so the first render is the list).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage and the viewport are client-only
    setPref(readInboxView(window.localStorage));
    const onResize = () => setWidth(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const view = width === 0 ? "list" : effectiveInboxView(pref, width);
  const canSplit = width >= 1280;
  const chooseView = (v: InboxViewPref) => { setPref(v); writeInboxView(window.localStorage, v); };

  // Keep the URL in step with the filters (shareable, survives reload).
  useEffect(() => {
    const qs = inboxFilterQuery(filters);
    window.history.replaceState(null, "", qs ? `/inbox?${qs}` : "/inbox");
  }, [filters]);

  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden") return;
    try {
      const res = await fetch("/api/inbox", { cache: "no-store" });
      if (res.ok) setListing((await res.json()) as InboxListing);
      setNow(new Date());
    } catch { /* keep the last copy */ }
  }, []);
  useEffect(() => {
    const t = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", refresh); };
  }, [refresh]);

  const listingRef = useRef(listing);
  useEffect(() => { listingRef.current = listing; }, [listing]);

  /** Marks items read / unread: at once on screen, then on the server (per user, so every tab agrees on its next poll). */
  const markRead = useCallback((ids: string[], read: boolean) => {
    const want = new Set(ids);
    const changed = listingRef.current.items.filter((it) => want.has(it.id) && !!it.read !== read).map((it) => it.id);
    if (!changed.length) return;
    const flip = new Set(changed);
    setListing((l) => {
      const items = l.items.map((it) => (flip.has(it.id) ? { ...it, read } : it));
      return { ...l, items, unread: unreadCount(items) };
    });
    void postRead(changed, read).then((ok) => { if (!ok) { toast.error("Couldn't save the read state"); void refresh(); } });
  }, [refresh]);
  const toggleRead = useCallback((item: InboxItem) => markRead([item.id], !item.read), [markRead]);

  const removeItem = useCallback((id: string) => setListing((l) => ({ ...l, items: l.items.filter((it) => it.id !== id) })), []);
  const { pending, act, undo } = useInboxDecisions({ refresh, onDecided: removeItem });

  const filterSpec = useMemo(() => ({ type, source, workload, repo, unread: unreadOnly, keep: kept }), [type, source, workload, repo, unreadOnly, kept]);
  const shown = useMemo(() => filterInbox(listing.items, filterSpec), [listing.items, filterSpec]);
  // The Unread tab is the normal view, not a filter to report in the header.
  const filtered = hasActiveFilter({ ...filterSpec, unread: false });
  const ids = useMemo(() => shown.map((i) => i.id), [shown]);
  const prevIds = useRef<string[]>(ids);
  useEffect(() => {
    setSelected((cur) => (view === "split" ? reconcileSelection(prevIds.current, ids, cur) : cur && ids.includes(cur) ? cur : null));
    prevIds.current = ids;
  }, [ids, view]);
  const selectedItem = shown.find((i) => i.id === selected) ?? null;

  // Split view: an item kept selected for READ_DWELL_MS counts as opened (j/k skimming doesn't).
  // Only the selection starts the timer — "Mark unread" on the open item isn't undone by it.
  const selectedRef = useRef(selectedItem);
  useEffect(() => { selectedRef.current = selectedItem; }, [selectedItem]);
  useEffect(() => {
    if (view !== "split" || !selected) return;
    const t = setTimeout(() => {
      const it = selectedRef.current;
      if (it && it.id === selected && !it.read) { keep(it.id); markRead([it.id], true); }
    }, READ_DWELL_MS);
    return () => clearTimeout(t);
  }, [selected, view, markRead, keep]);

  /** Opening an item from the list (a click on it, or on its title) marks it read at once. */
  const openItem = useCallback((item: InboxItem) => {
    setSelected(item.id);
    if (!item.read) { keep(item.id); markRead([item.id], true); }
  }, [markRead, keep]);

  // j/k/↑/↓ move the selection, Enter opens it (split: into the reply box; list: the item's
  // page), u toggles read / unread on it.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // The Filter menu has its own arrow / Enter / type-ahead keys.
      if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('[role="menu"]'))) return;
      const a = inboxKeyAction({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, targetIsEditable: isEditable(e.target) });
      if (!a) return;
      const target = e.target as HTMLElement | null;
      if (a.type === "toggle_read") {
        const item = shown.find((i) => i.id === selected);
        if (!item) return;
        e.preventDefault();
        markRead([item.id], !item.read);
        return;
      }
      if (a.type === "open") {
        // Enter on a focused button / link keeps its own meaning.
        if (target && (target.tagName === "BUTTON" || target.tagName === "A" || target.tagName === "SELECT")) return;
        const item = shown.find((i) => i.id === selected);
        if (!item) return;
        e.preventDefault();
        if (!item.read) { keep(item.id); markRead([item.id], true); }
        if (view === "split" && replyRef.current) replyRef.current.focus();
        else router.push(item.href);
        return;
      }
      e.preventDefault();
      const next = moveInboxSelection(ids, selected, a.delta);
      setSelected(next);
      if (next) {
        const el = nodes.current.get(next);
        el?.scrollIntoView({ block: "nearest" });
        if (view === "split") el?.focus({ preventScroll: true });
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ids, selected, shown, view, router, markRead, keep]);

  const counts = listing.counts;
  const need = needsYouTotal(counts);
  const unreadTotal = unreadCount(listing.items);
  const unreadShown = unreadCount(shown);
  const refFor = (id: string) => (el: HTMLElement | null) => { if (el) nodes.current.set(id, el); else nodes.current.delete(id); };
  const workloadOptions = listing.workloads ?? [];
  const menus = useMemo(() => inboxFilterMenus(listing, filters), [listing, filters]);
  const workloadLabel = (id: string) => workloadOptions.find((w) => w.id === id)?.label ?? id;
  const agentLabel = (key: string) => listing.sources.find((s) => s.key === key)?.name ?? key;
  // Unread has its own tab, so only the Filter menu's picks show as chips.
  const chips = activeFilterChips({ ...filters, unread: false }, { workload: workloadLabel, agent: agentLabel });
  const clearFilters = () => { setKept(new Set()); setFilters({ ...NO_INBOX_FILTERS, unread: unreadOnly }); };
  const tabs = [
    { label: "Unread", on: unreadOnly, count: unreadTotal, unread: true },
    { label: "All", on: !unreadOnly, count: counts.all, unread: false },
  ];

  const filtersUi = (
    <div className="flex flex-col gap-2" data-testid="inbox-filters">
      <div className={`flex items-center gap-2 ${view === "split" ? "justify-between" : ""}`}>
        <div className="inline-flex rounded-[10px] bg-soft p-0.5" role="group" aria-label="Show">
          {tabs.map((t) => (
            <button
              key={t.label}
              type="button"
              aria-pressed={t.on}
              onClick={() => setFilter("unread", t.unread)}
              className={`inline-flex h-7 touch:h-10 items-center gap-1.5 rounded-[8px] px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${t.on ? "bg-background font-[550] shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
            >
              {t.label} <span className="font-normal text-faint">{t.count}</span>
            </button>
          ))}
        </div>
        {menus.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger className={`${btnGhost} h-8 px-2.5 text-[13px]`} data-testid="inbox-filter-menu">
              <ListFilter className="size-3.5" aria-hidden="true" />
              Filter
            </DropdownMenuTrigger>
            <DropdownMenuContent align={view === "split" ? "end" : "start"} className="min-w-56">
              {menus.map((m) => (
                <DropdownMenuSub key={m.key}>
                  <DropdownMenuSubTrigger>
                    {m.label}
                    <span className="ml-auto max-w-32 truncate pl-4 text-xs text-muted-foreground">{m.options.find((o) => o.value === m.value)?.label ?? "Any"}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-80 min-w-48 max-w-72 overflow-y-auto">
                    <DropdownMenuRadioGroup value={m.value ?? ""} onValueChange={(v) => setFilter(m.key, (v || null) as never)}>
                      <DropdownMenuRadioItem value="" closeOnClick>Any</DropdownMenuRadioItem>
                      {m.options.map((o) => (
                        <DropdownMenuRadioItem key={o.value} value={o.value} closeOnClick>
                          {m.key === "workload" ? <WorkloadIcon workload={o.value} className="size-3.5" /> : null}
                          <span className="min-w-0 truncate">{o.label}</span>
                          <span className="ml-auto pl-3 text-xs text-muted-foreground">{o.count}</span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {chips.length ? (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Active filters" data-testid="inbox-active-filters">
          {chips.map((c) => (
            <span key={c.key} className="inline-flex h-7 touch:h-10 max-w-full items-center gap-1 rounded-full bg-pill pl-2.5 pr-1 text-[12.5px] font-[550] text-[var(--duet-text2)]">
              <span className="truncate">{c.label}</span>
              <button
                type="button"
                onClick={() => setFilter(c.key, null as never)}
                aria-label={`Remove filter ${c.label}`}
                className="grid size-5 touch:size-9 shrink-0 place-items-center rounded-full outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </span>
          ))}
          {chips.length > 1 && (
            <button type="button" onClick={clearFilters} className="ml-1 touch:min-h-10 touch:px-2 rounded px-1 text-[12.5px] text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring">
              Clear
            </button>
          )}
        </div>
      ) : null}
    </div>
  );

  const empty = (
    <div className="flex flex-col items-center gap-2 rounded-card border border-dashed border-line2 px-6 py-14 text-center" data-testid="inbox-empty">
      <InboxIcon className="size-7 text-faint" aria-hidden="true" />
      <p className="font-[550]">{counts.all === 0 ? "You're all caught up" : filtered ? "Nothing matches these filters" : "Nothing unread"}</p>
      {counts.all === 0 ? (
        <p className="text-sm text-muted-foreground">Approvals, chat actions, runs that flag something and updates from your agents show up here. Tasks an agent proposes and notes it wants to remember are on its own page.</p>
      ) : !filtered ? (
        <>
          <p className="text-sm text-muted-foreground">{need === 0 ? "You've read every update, and nothing needs you." : need === 1 ? "1 item you've read still needs you." : `${need} items you've read still need you.`}</p>
          <button type="button" onClick={() => setFilter("unread", false)} className={`${btnSec} mt-1 h-8 px-3 text-[13px]`}>Show all</button>
        </>
      ) : (
        <button type="button" onClick={clearFilters} className={`${btnSec} mt-1 h-8 px-3 text-[13px]`}>Clear filters</button>
      )}
    </div>
  );

  const toggle = canSplit ? (
    <div className="inline-flex rounded-[10px] border border-line2 p-0.5" role="group" aria-label="Inbox layout">
      {(["list", "split"] as const).map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={view === v}
          onClick={() => chooseView(v)}
          title={v === "list" ? "List: every item expanded" : "Split: list and the selected item side by side"}
          className={`inline-flex h-7 touch:h-10 items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${view === v ? "bg-pill font-[550]" : "text-muted-foreground hover:text-foreground"}`}
        >
          {v === "list" ? <List className="size-3.5" aria-hidden="true" /> : <Columns2 className="size-3.5" aria-hidden="true" />}
          {v === "list" ? "List" : "Split"}
        </button>
      ))}
    </div>
  ) : null;

  const markAll = unreadShown > 0 ? (
    <button
      type="button"
      onClick={() => { setKept(new Set()); markRead(idsToMarkRead(shown), true); }}
      data-testid="inbox-mark-all-read"
      title={filtered ? "Mark every item these filters show as read" : "Mark every item as read"}
      className={`${btnGhost} h-8 px-2.5 text-[13px]`}
    >
      <MailOpen className="size-3.5" aria-hidden="true" />
      Mark all as read{filtered ? ` (${unreadShown})` : ""}
    </button>
  ) : null;

  const header = (
    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
      <p className="mr-auto text-sm text-muted-foreground" data-testid="inbox-summary" aria-live="polite">
        {inboxSummary(counts, { unread: unreadTotal, shown: shown.length, filtered })}
      </p>
      <span className="hidden text-[12.5px] text-faint lg:inline">j/k to move · Enter to open · u unread</span>
      {markAll}
      {toggle}
    </div>
  );

  if (view === "split") {
    return (
      <div className="w-full flex flex-col gap-3" data-view="split">
        {header}
        <div className="grid min-h-[calc(100dvh-160px)] grid-cols-[420px_1fr] overflow-hidden rounded-card border border-line bg-background">
          <div className="max-h-[calc(100dvh-160px)] overflow-auto border-r border-line px-3 pb-10 pt-4">
            <div className="mb-3 px-1.5">{filtersUi}</div>
            {shown.length === 0 ? <div className="px-1.5">{empty}</div> : groupByDay(shown, now).map((g) => (
              <div key={g.label}>
                <div className="mb-1 mt-4 px-3 text-[13px] font-semibold text-muted-foreground">{g.label}</div>
                {g.items.map((it) => (
                  <InboxRow key={it.id} item={it} pending={pending[it.id]} selected={it.id === selected} now={now} rowRef={refFor(it.id)} onSelect={() => setSelected(it.id)} />
                ))}
              </div>
            ))}
          </div>
          <div className="max-h-[calc(100dvh-160px)] overflow-auto px-12 pb-16 pt-9">
            {selectedItem ? (
              selectedItem.kind === "agent_update" ? (
                <InboxUpdateDetail key={selectedItem.id} item={selectedItem} pending={pending[selectedItem.id]} onAct={act} onUndo={undo} onToggleRead={toggleRead} now={now} />
              ) : (
                <InboxDetail key={selectedItem.id} item={selectedItem} pending={pending[selectedItem.id]} onAct={act} onUndo={undo} onToggleRead={toggleRead} now={now} replyRef={replyRef} />
              )
            ) : (
              <p className="text-sm text-muted-foreground">Select an item to see it in full.</p>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col gap-4" data-view="list">
      {header}
      {filtersUi}
      {shown.length === 0 ? empty : (
        <div>
          {groupByDay(shown, now).map((g) => (
            <div key={g.label}>
              <div className="mb-2 mt-5 text-[13px] font-semibold text-muted-foreground first:mt-1">{g.label}</div>
              {g.items.map((it) => {
                const Card = it.kind === "agent_update" ? InboxUpdateCard : InboxCard;
                return <Card key={it.id} item={it} pending={pending[it.id]} onAct={act} onUndo={undo} onToggleRead={toggleRead} selected={it.id === selected} now={now} cardRef={refFor(it.id)} onSelect={() => openItem(it)} />;
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

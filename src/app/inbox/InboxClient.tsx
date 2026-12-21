"use client";
// The Inbox (Calm Duet). Below 1280px — or when the user picks "List" — a single column you scan
// top to bottom with every item expanded (design Variant 1). At 1280px and up it is a split view
// by default: the list on the left, the selected item in full on the right with its context, a
// reply / feedback box and its actions (Variant 2's layout only). j/k or ↑/↓ move the selection,
// Enter opens it. Approve / Reject collapse the item with Undo for a few seconds before the
// decision is sent (POST /api/inbox/decide). The list refreshes from GET /api/inbox every 10 s.
// Pure rules in src/lib/inbox.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Brain, CheckCircle2, Columns2, Hand, HelpCircle, Inbox as InboxIcon, Lightbulb, List, PenLine, Send, Wrench } from "lucide-react";
import {
  INBOX_TYPES,
  INBOX_TYPE_LABELS,
  UNDO_WINDOW_MS,
  effectiveInboxView,
  feedbackProblem,
  filterInbox,
  groupByDay,
  inboxKeyAction,
  inboxSummary,
  moveInboxSelection,
  readInboxView,
  reconcileSelection,
  writeInboxView,
  type InboxActionSpec,
  type InboxItem,
  type InboxType,
  type InboxViewPref,
} from "@/lib/inbox";
import type { InboxListing } from "@/lib/inbox-store";
import { SHELL_REFRESH_EVENT, timeAgo } from "@/lib/shell";
import { NO_CHAT_APPROVALS, pendingHeading, type ChatApprovalsSummary } from "@/lib/assistant-approvals";
import { WorkloadIcon } from "@/components/shell/icons";
import { MarkdownContent } from "@/components/MarkdownContent";

const POLL_MS = 10_000;

type Pending = { spec: InboxActionSpec; feedback: string | null; timer: ReturnType<typeof setTimeout> | null; sending: boolean };

const TONE_CLASS: Record<InboxItem["tone"], string> = {
  needs: "bg-status-needs-bg text-status-needs",
  review: "bg-status-review-bg text-status-review",
  bad: "bg-status-bad-bg text-status-bad",
};

function KindIcon({ item, className }: { item: InboxItem; className?: string }) {
  if (item.kind === "tool_request") return <Wrench className={className} />;
  if (item.kind === "memory_note") return <Brain className={className} />;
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
  return (
    <span className="grid shrink-0 place-items-center rounded-md bg-soft text-[var(--duet-text2)]" style={{ width: size, height: size }} aria-hidden="true">
      <WorkloadIcon workload={item.task?.workload ?? "coding"} className="size-3.5" />
    </span>
  );
}

const sourceName = (item: InboxItem) => item.agent?.name ?? item.task?.title ?? "Task";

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
            {large && it.reason ? <span className="text-muted-foreground"> — {it.reason}</span> : null}
          </div>
        ))}
        {p.note ? <div className="text-muted-foreground">{p.note}</div> : null}
      </div>
    );
  }
  if (p.kind === "text") {
    return (
      <div className="mt-3 max-w-[680px] whitespace-pre-wrap rounded-[10px] border-l-[3px] border-line2 bg-soft px-3.5 py-3 text-[13.5px]">
        <div className="text-muted-foreground">{p.label}</div>
        {p.text}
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
        <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="rounded-md bg-tag px-2 py-0.5 font-[550] text-[var(--duet-text2)] hover:underline">{l.label} ↗</a>
      ))}
    </div>
  );
}

const btn = "inline-flex items-center gap-1.5 rounded-[10px] font-[550] outline-none transition focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50";
const btnPri = `${btn} bg-primary text-primary-foreground hover:brightness-125`;
const btnSec = `${btn} border border-line2 bg-background hover:bg-hover`;
const btnGhost = `${btn} text-[var(--duet-text2)] hover:bg-hover`;

/** The collapsed state after Approve / Reject: "Approved · Undo", then "Sending…". */
function Resolved({ pending, onUndo, large }: { pending: Pending; onUndo: () => void; large?: boolean }) {
  return (
    <div className={`flex items-center gap-1.5 font-[550] text-status-ok ${large ? "mt-6 text-[14.5px]" : "mt-3 text-[13.5px]"}`} role="status">
      <CheckCircle2 className="size-4" aria-hidden="true" />
      {pending.spec.done}
      {pending.sending ? (
        <span className="ml-1.5 font-normal text-muted-foreground">Sending…</span>
      ) : (
        <button type="button" onClick={onUndo} className="ml-1.5 font-normal text-muted-foreground underline outline-none focus-visible:ring-2 focus-visible:ring-ring">Undo</button>
      )}
    </div>
  );
}

interface ActProps {
  item: InboxItem;
  pending: Pending | undefined;
  onAct: (item: InboxItem, spec: InboxActionSpec, feedback: string) => boolean | Promise<boolean>;
  onUndo: (item: InboxItem) => void;
}

/** List mode: every item expanded, actions inline; Reply / a change request opens a box under it. */
function InboxCard({ item, pending, onAct, onUndo, selected, now, cardRef, onSelect }: ActProps & { selected: boolean; now: Date; cardRef: (el: HTMLElement | null) => void; onSelect: () => void }) {
  const [composer, setComposer] = useState<InboxActionSpec | null>(null);
  const [text, setText] = useState("");
  const { primary, secondary, reply } = item.actions;

  function press(spec: InboxActionSpec) {
    if (composer?.decision === spec.decision || (spec.feedback !== "required" && !composer)) {
      void Promise.resolve(onAct(item, spec, text)).then((ok) => { if (ok) { setComposer(null); setText(""); } });
      return;
    }
    setComposer(spec);
  }

  return (
    <article
      ref={cardRef}
      onClick={onSelect}
      data-kind={item.kind}
      data-selected={selected || undefined}
      className={`mb-2.5 flex gap-4 rounded-card border bg-background px-[18px] pb-4 pt-[18px] transition-[border-color,opacity] ${pending ? "opacity-55" : ""} ${selected ? "border-line2 ring-2 ring-focus-soft" : "border-line hover:border-line2"}`}
    >
      <TypeIcon item={item} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-[550] text-[var(--duet-text2)]">
            <Avatar item={item} />
            <span className="truncate">{sourceName(item)}</span>
          </span>
          <span className="rounded-md bg-tag px-2 py-0.5 text-xs font-[550] text-[var(--duet-text2)]">{item.tag}</span>
          <span className="ml-auto text-faint">{timeAgo(item.createdAt, now)}</span>
        </div>
        <h2 className="mb-1 mt-[7px] text-base font-semibold tracking-[-0.005em]">
          <Link href={item.href} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{item.title}</Link>
        </h2>
        <p className="text-[14.5px] text-[var(--duet-text2)]">{item.summary}</p>
        {item.agent && item.task ? <p className="mt-1 text-[13px] text-muted-foreground">Task: <Link href={item.task.href} className="hover:underline">{item.task.title}</Link></p> : null}
        <Preview item={item} />
        {pending ? (
          <Resolved pending={pending} onUndo={() => onUndo(item)} />
        ) : (
          <>
            {composer && (
              <div className="mt-3.5 flex flex-col gap-2">
                <textarea
                  autoFocus
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) press(composer); }}
                  placeholder={composer.decision === "reply" || item.kind === "voice_rule" ? item.replyPlaceholder : composer.feedback === "required" ? "What should change?" : "Add a note (optional)"}
                  rows={3}
                  className="w-full max-w-[680px] resize-y rounded-[12px] border border-line2 bg-background px-3 py-2 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            )}
            <div className="mt-3.5 flex flex-wrap gap-2">
              {composer ? (
                <>
                  <button type="button" className={`${btnPri} h-[30px] px-[11px] text-[13px]`} onClick={() => press(composer)}>
                    {composer.decision === "reply" ? <><Send className="size-3.5" />Send</> : composer.label}
                  </button>
                  <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => { setComposer(null); setText(""); }}>Cancel</button>
                </>
              ) : (
                <>
                  <button type="button" className={`${btnPri} h-[30px] px-[11px] text-[13px]`} onClick={() => press(primary)}>{primary.label}</button>
                  <button type="button" className={`${btnSec} h-[30px] px-[11px] text-[13px]`} onClick={() => press(secondary)}>{secondary.label}</button>
                  {reply ? <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => setComposer(reply)}>Reply</button> : null}
                  {item.kind === "voice_rule" && primary.feedback === "optional" ? (
                    <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => setComposer(primary)}>Reword…</button>
                  ) : null}
                  {secondary.feedback === "optional" && !reply ? (
                    <button type="button" className={`${btnGhost} h-[30px] px-[11px] text-[13px]`} onClick={() => setComposer(secondary)}>{secondary.label} with a reason…</button>
                  ) : null}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </article>
  );
}

/** Split mode, left column: a compact row. */
function InboxRow({ item, pending, selected, now, rowRef, onSelect }: { item: InboxItem; pending: Pending | undefined; selected: boolean; now: Date; rowRef: (el: HTMLElement | null) => void; onSelect: () => void }) {
  return (
    <button
      type="button"
      ref={rowRef}
      onClick={onSelect}
      aria-current={selected || undefined}
      data-kind={item.kind}
      className={`relative flex w-full gap-3 rounded-[14px] p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? "bg-pill" : "hover:bg-hover"} ${pending ? "opacity-50" : ""}`}
    >
      <TypeIcon item={item} size={32} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
          <Avatar item={item} size={18} />
          <span className="truncate">{sourceName(item)}</span>
          <span className="ml-auto shrink-0 text-faint">{timeAgo(item.createdAt, now)}</span>
        </span>
        <span className="mb-0.5 mt-[3px] block text-[14.5px] font-semibold leading-snug">{item.title}</span>
        <span className="line-clamp-1 block text-[13px] text-muted-foreground">{pending ? pending.spec.done : `${item.tag} · ${item.summary}`}</span>
      </span>
      {!pending && <span className="absolute bottom-4 right-3 size-2 rounded-full bg-status-unread" aria-hidden="true" />}
    </button>
  );
}

/** Split mode, right column: the item in full, its context, a reply / feedback box and its actions. */
function InboxDetail({ item, pending, onAct, onUndo, now, replyRef }: ActProps & { now: Date; replyRef: React.RefObject<HTMLTextAreaElement | null> }) {
  const [text, setText] = useState("");
  useEffect(() => setText(""), [item.id]);
  const { primary, secondary, reply } = item.actions;
  const run = (spec: InboxActionSpec) => {
    if (spec.feedback === "required" && !text.trim()) {
      toast.error(feedbackProblem(spec, text) ?? "Write something first.");
      replyRef.current?.focus();
      return;
    }
    void Promise.resolve(onAct(item, spec, text)).then((ok) => { if (ok) setText(""); });
  };
  return (
    <section className="max-w-[760px]" aria-labelledby="inbox-detail-title" data-testid="inbox-detail">
      <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-muted-foreground">
        <span className="inline-flex items-center gap-[7px] font-[550] text-[var(--duet-text2)]"><Avatar item={item} />{sourceName(item)}</span>
        <span>·</span>
        <span className="rounded-md bg-tag px-2 py-0.5 text-xs font-[550] text-[var(--duet-text2)]">{item.tag}</span>
        <span>· {timeAgo(item.createdAt, now)}</span>
      </div>
      <h2 id="inbox-detail-title" className="mb-2.5 mt-3.5 text-[24px] font-semibold leading-tight tracking-[-0.015em]">{item.title}</h2>
      <p className="text-[16px] text-[var(--duet-text2)]">{item.summary}</p>
      <Preview item={item} large />
      {item.body && item.body.trim() !== item.summary.trim() ? (
        <div className="mt-5 rounded-[14px] border border-line bg-background px-4 py-3.5 text-[14.5px]">
          <MarkdownContent content={item.body} />
        </div>
      ) : null}

      {pending ? (
        <Resolved pending={pending} onUndo={() => onUndo(item)} large />
      ) : (
        <>
          <div className="mt-6 flex flex-wrap gap-2.5 border-t border-line pt-5">
            <button type="button" className={`${btnPri} h-10 px-[18px] text-[14.5px]`} onClick={() => run(primary)}>{primary.label}</button>
            <button type="button" className={`${btnSec} h-10 px-[18px] text-[14.5px]`} onClick={() => run(secondary)}>{secondary.label}</button>
          </div>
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
              aria-label={reply ? "Reply or feedback" : "Reason"}
              className="min-h-[44px] flex-1 resize-y bg-transparent py-1 text-[14.5px] outline-none"
            />
            {reply ? (
              <button type="button" className={`${btnPri} h-9 px-3 text-[13.5px]`} onClick={() => run(reply)} title="Send (⌘/Ctrl + Enter)">
                <Send className="size-4" />Send
              </button>
            ) : null}
          </div>
          <p className="mt-1.5 text-[12.5px] text-faint">
            {reply ? `Text here goes with ${primary.label} as notes, is required for ${secondary.label}, or is sent on its own as a reply.` : `Text here is sent with ${secondary.label} as the reason.`}
          </p>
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
        <div className="flex justify-between gap-4 py-1.5"><dt className="text-muted-foreground">Open in full</dt><dd><Link href={item.href} className="hover:underline">{item.href}</Link></dd></div>
      </dl>
    </section>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-[13px] text-[13.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${on ? "border-primary bg-primary text-primary-foreground" : "border-line2 bg-background text-[var(--duet-text2)] hover:bg-hover"}`}
    >
      {children}
    </button>
  );
}

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

/**
 * Pending assistant-chat approvals count toward "needs you" but are decided in their chat
 * (the decision runs a reply turn there), so the Inbox links to them instead of listing them.
 */
export function ChatApprovalsCallout({ summary }: { summary: ChatApprovalsSummary }) {
  if (summary.count <= 0) return null;
  return (
    <Link
      href={summary.href}
      data-testid="inbox-chat-approvals"
      className="flex max-w-[920px] items-center gap-2.5 rounded-card border border-status-needs/40 bg-status-needs-bg px-4 py-2.5 text-sm outline-none hover:border-status-needs focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="size-2 shrink-0 rounded-full bg-status-needs" aria-hidden="true" />
      <span className="font-[550] text-status-needs">{pendingHeading(summary.count)} in the assistant chat</span>
      <span className="ml-auto text-muted-foreground">Open chat →</span>
    </Link>
  );
}

export function InboxClient({ initial, initialType, initialAgent, initialChatApprovals = NO_CHAT_APPROVALS }: { initial: InboxListing; initialType: InboxType | null; initialAgent: string | null; initialChatApprovals?: ChatApprovalsSummary }) {
  const router = useRouter();
  const [listing, setListing] = useState<InboxListing>(initial);
  const [chatApprovals, setChatApprovals] = useState<ChatApprovalsSummary>(initialChatApprovals);
  const [type, setType] = useState<InboxType | null>(initialType);
  const [source, setSource] = useState<string | null>(initialAgent);
  const [pending, setPending] = useState<Record<string, Pending>>({});
  const pendingRef = useRef(pending);
  useEffect(() => { pendingRef.current = pending; }, [pending]);
  const [selected, setSelected] = useState<string | null>(null);
  const [pref, setPref] = useState<InboxViewPref | null>(null);
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const nodes = useRef(new Map<string, HTMLElement>());
  const replyRef = useRef<HTMLTextAreaElement | null>(null);

  // View preference + viewport width (client only, so the first render is the list).
  useEffect(() => {
    setPref(readInboxView(window.localStorage));
    const onResize = () => setWidth(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const view = width === 0 ? "list" : effectiveInboxView(pref, width);
  const canSplit = width >= 1280;
  const chooseView = (v: InboxViewPref) => { setPref(v); writeInboxView(window.localStorage, v); };

  // Keep the URL's ?type / ?agent in step with the chips (shareable, survives reload).
  useEffect(() => {
    const params = new URLSearchParams();
    if (type) params.set("type", type);
    if (source) params.set("agent", source);
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `/inbox?${qs}` : "/inbox");
  }, [type, source]);

  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden") return;
    try {
      const res = await fetch("/api/inbox", { cache: "no-store" });
      if (res.ok) {
        const body = (await res.json()) as InboxListing & { chatApprovals?: ChatApprovalsSummary };
        setListing(body);
        if (body.chatApprovals) setChatApprovals(body.chatApprovals);
      }
      setNow(new Date());
    } catch { /* keep the last copy */ }
  }, []);
  useEffect(() => {
    const t = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", refresh); };
  }, [refresh]);

  const send = useCallback(async (item: InboxItem, spec: InboxActionSpec, feedback: string | null, keepalive = false): Promise<boolean> => {
    try {
      const res = await fetch("/api/inbox/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, decision: spec.decision, feedback }),
        keepalive,
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(out.error ?? "That didn't work");
        return false;
      }
      toast.success(out.message ?? spec.done);
      window.dispatchEvent(new Event(SHELL_REFRESH_EVENT));
      router.refresh();
      return true;
    } catch {
      toast.error("Couldn't reach the server");
      return false;
    }
  }, [router]);

  const commit = useCallback(async (item: InboxItem) => {
    const p = pendingRef.current[item.id];
    if (!p) return;
    setPending((cur) => ({ ...cur, [item.id]: { ...p, timer: null, sending: true } }));
    const ok = await send(item, p.spec, p.feedback);
    if (ok) setListing((l) => ({ ...l, items: l.items.filter((it) => it.id !== item.id) }));
    setPending((cur) => { const next = { ...cur }; delete next[item.id]; return next; });
    if (ok) void refresh();
  }, [send, refresh]);

  /** Approve / Reject collapse with Undo and are sent after the undo window; a reply is sent at once. */
  const act = useCallback(async (item: InboxItem, spec: InboxActionSpec, feedback: string): Promise<boolean> => {
    const problem = feedbackProblem(spec, feedback);
    if (problem) { toast.error(problem); return false; }
    const text = spec.feedback === "none" ? null : feedback.trim() || null;
    if (spec.decision === "reply") return send(item, spec, text);
    const timer = setTimeout(() => void commit(item), UNDO_WINDOW_MS);
    setPending((cur) => ({ ...cur, [item.id]: { spec, feedback: text, timer, sending: false } }));
    return true;
  }, [send, commit]);

  const undo = useCallback((item: InboxItem) => {
    const p = pendingRef.current[item.id];
    if (!p || p.sending) return;
    if (p.timer) clearTimeout(p.timer);
    setPending((cur) => { const next = { ...cur }; delete next[item.id]; return next; });
  }, []);

  // Leaving the page doesn't lose a decision still in its undo window: send it now.
  useEffect(() => {
    const flush = () => {
      for (const [id, p] of Object.entries(pendingRef.current)) {
        if (p.sending || !p.timer) continue;
        clearTimeout(p.timer);
        void fetch("/api/inbox/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, decision: p.spec.decision, feedback: p.feedback }), keepalive: true });
      }
    };
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, []);

  const shown = useMemo(() => filterInbox(listing.items, { type, source }), [listing.items, type, source]);
  const ids = useMemo(() => shown.map((i) => i.id), [shown]);
  const prevIds = useRef<string[]>(ids);
  useEffect(() => {
    setSelected((cur) => (view === "split" ? reconcileSelection(prevIds.current, ids, cur) : cur && ids.includes(cur) ? cur : null));
    prevIds.current = ids;
  }, [ids, view]);
  const selectedItem = shown.find((i) => i.id === selected) ?? null;

  // j/k/↑/↓ move the selection, Enter opens it (split: into the reply box; list: the item's page).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const a = inboxKeyAction({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, targetIsEditable: isEditable(e.target) });
      if (!a) return;
      const target = e.target as HTMLElement | null;
      if (a.type === "open") {
        // Enter on a focused button / link keeps its own meaning.
        if (target && (target.tagName === "BUTTON" || target.tagName === "A")) return;
        const item = shown.find((i) => i.id === selected);
        if (!item) return;
        e.preventDefault();
        if (view === "split") replyRef.current?.focus();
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
  }, [ids, selected, shown, view, router]);

  const counts = listing.counts;
  const refFor = (id: string) => (el: HTMLElement | null) => { if (el) nodes.current.set(id, el); else nodes.current.delete(id); };

  const filters = (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by type">
        <span className={`w-11 text-[12.5px] text-faint ${view === "split" ? "hidden" : ""}`}>Type</span>
        <Chip on={!type} onClick={() => setType(null)}>All <span className={!type ? "text-primary-foreground/65" : "text-faint"}>{counts.all}</span></Chip>
        {INBOX_TYPES.filter((t) => counts[t] > 0 || t === type).map((t) => (
          <Chip key={t} on={type === t} onClick={() => setType(type === t ? null : t)}>
            {INBOX_TYPE_LABELS[t]} <span className={type === t ? "text-primary-foreground/65" : "text-faint"}>{counts[t]}</span>
          </Chip>
        ))}
      </div>
      {listing.sources.length > 1 || source ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by source">
          <span className={`w-11 text-[12.5px] text-faint ${view === "split" ? "hidden" : ""}`}>From</span>
          <Chip on={!source} onClick={() => setSource(null)}>Everyone</Chip>
          {listing.sources.map((s) => (
            <Chip key={s.key} on={source === s.key} onClick={() => setSource(source === s.key ? null : s.key)}>
              {s.agent ? <span className="grid size-[18px] place-items-center rounded-[5px] text-[8px] font-bold" style={{ background: s.agent.avatarBg, color: s.agent.avatarFg }} aria-hidden="true">{s.agent.initials}</span> : null}
              {s.name} <span className={source === s.key ? "text-primary-foreground/65" : "text-faint"}>{s.count}</span>
            </Chip>
          ))}
        </div>
      ) : null}
    </div>
  );

  const empty = (
    <div className="flex flex-col items-center gap-2 rounded-card border border-dashed border-line2 px-6 py-14 text-center">
      <InboxIcon className="size-7 text-faint" aria-hidden="true" />
      <p className="font-[550]">{counts.all === 0 ? "You're all caught up" : "Nothing here with these filters"}</p>
      <p className="text-sm text-muted-foreground">Approvals, finished work to review and agent proposals show up here.</p>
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
          className={`inline-flex h-7 items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${view === v ? "bg-pill font-[550]" : "text-muted-foreground hover:text-foreground"}`}
        >
          {v === "list" ? <List className="size-3.5" aria-hidden="true" /> : <Columns2 className="size-3.5" aria-hidden="true" />}
          {v === "list" ? "List" : "Split"}
        </button>
      ))}
    </div>
  ) : null;

  const header = (
    <div className="flex flex-wrap items-center gap-3">
      <p className="mr-auto text-sm text-muted-foreground" data-testid="inbox-summary">{inboxSummary(counts)}</p>
      <span className="hidden text-[12.5px] text-faint lg:inline">j/k to move · Enter to open</span>
      {toggle}
    </div>
  );

  if (view === "split") {
    return (
      <div className="w-full flex flex-col gap-3" data-view="split">
        {header}
        <ChatApprovalsCallout summary={chatApprovals} />
        <div className="grid min-h-[calc(100vh-160px)] grid-cols-[420px_1fr] overflow-hidden rounded-card border border-line bg-background">
          <div className="max-h-[calc(100vh-160px)] overflow-auto border-r border-line px-3 pb-10 pt-4">
            <div className="mb-3 px-1.5">{filters}</div>
            {shown.length === 0 ? <div className="px-1.5">{empty}</div> : groupByDay(shown, now).map((g) => (
              <div key={g.label}>
                <div className="mb-1 mt-4 px-3 text-[13px] font-semibold text-muted-foreground">{g.label}</div>
                {g.items.map((it) => (
                  <InboxRow key={it.id} item={it} pending={pending[it.id]} selected={it.id === selected} now={now} rowRef={refFor(it.id)} onSelect={() => setSelected(it.id)} />
                ))}
              </div>
            ))}
          </div>
          <div className="max-h-[calc(100vh-160px)] overflow-auto px-12 pb-16 pt-9">
            {selectedItem ? (
              <InboxDetail item={selectedItem} pending={pending[selectedItem.id]} onAct={act} onUndo={undo} now={now} replyRef={replyRef} />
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
      <ChatApprovalsCallout summary={chatApprovals} />
      {filters}
      {shown.length === 0 ? empty : (
        <div className="max-w-[920px]">
          {groupByDay(shown, now).map((g) => (
            <div key={g.label}>
              <div className="mb-2 mt-5 text-[13px] font-semibold text-muted-foreground first:mt-1">{g.label}</div>
              {g.items.map((it) => (
                <InboxCard key={it.id} item={it} pending={pending[it.id]} onAct={act} onUndo={undo} selected={it.id === selected} now={now} cardRef={refFor(it.id)} onSelect={() => setSelected(it.id)} />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

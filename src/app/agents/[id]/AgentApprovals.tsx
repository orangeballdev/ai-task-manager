"use client";
// The Approvals and Inbox tabs on an agent's page. Approvals: the tasks the agent proposes and plans,
// which are only here, and its other approvals, which the Inbox shows too. Inbox: everything else the
// Inbox has from this agent (flagged runs, its latest update). Same cards and decisions as the Inbox.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { needsDecision, type InboxItem } from "@/lib/inbox";
import { InboxCard, InboxUpdateCard } from "../../inbox/InboxClient";
import { postRead, useInboxDecisions } from "../../inbox/use-inbox-decisions";

const POLL_MS = 10_000;

/** Loaded by the page, not the panel, so the tab's count shows and an Undo survives switching tabs. */
export function useAgentItems(agentId: string, list: "approvals" | "inbox") {
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden") return;
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/${list}`, { cache: "no-store" });
      if (!res.ok) throw new Error();
      setItems(((await res.json()) as { items: InboxItem[] }).items);
      setFailed(false);
      setNow(new Date());
    } catch {
      setFailed(true); // the last copy stays on screen
    }
  }, [agentId, list]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refresh() is async; it sets state after the fetch
    void refresh();
    const t = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", refresh); };
  }, [refresh]);
  const onDecided = useCallback((id: string) => setItems((l) => l?.filter((it) => it.id !== id) ?? null), []);
  const setRead = useCallback((item: InboxItem, read: boolean) => {
    if (!!item.read === read) return;
    setItems((l) => l?.map((it) => (it.id === item.id ? { ...it, read } : it)) ?? null);
    void postRead([item.id], read);
  }, []);
  const decisions = useInboxDecisions({ refresh, onDecided });
  return { items, failed, now, setRead, ...decisions };
}

type AgentItems = ReturnType<typeof useAgentItems>;

export function AgentApprovalsPanel({ approvals, agentName }: { approvals: AgentItems; agentName: string }) {
  return (
    <AgentItemsPanel list={approvals} loadError="Couldn't load approvals. Trying again…" empty="Nothing is waiting for your approval.">
      What {agentName} can&apos;t do until you say yes. Tasks it proposes or plans wait only here. Risky actions and self-review
      suggestions are in your <Link href="/inbox" className="underline">Inbox</Link> too; deciding in one place clears both. Memory
      notes that need your approval are on the Memory tab.
    </AgentItemsPanel>
  );
}

export function AgentInboxPanel({ inbox, agentId, agentName }: { inbox: AgentItems; agentId: string; agentName: string }) {
  return (
    <AgentItemsPanel list={inbox} loadError="Couldn't load the Inbox. Trying again…" empty={`No messages from ${agentName}.`}>
      Results {agentName} flagged for you, and its latest update. They&apos;re in your{" "}
      <Link href={`/inbox?agent=${encodeURIComponent(agentId)}&unread=0`} className="underline">Inbox</Link> too; dealing with one in
      either place clears both. Approvals are on the Approvals tab.
    </AgentItemsPanel>
  );
}

function AgentItemsPanel({ list, loadError, empty, children }: { list: AgentItems; loadError: string; empty: string; children: React.ReactNode }) {
  const { items, failed, now, setRead, pending, act, undo } = list;
  if (items === null) {
    return <p className="text-sm text-muted-foreground">{failed ? loadError : "Loading…"}</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">{children}</p>
      {items.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground"><CheckCircle2 className="mx-auto mb-2 size-6" />{empty}</CardContent></Card>
      ) : (
        <div>
          {items.map((item) => {
            const ItemCard = item.kind === "agent_update" ? InboxUpdateCard : InboxCard;
            return (
              <ItemCard
                key={item.id}
                item={item}
                pending={pending[item.id]}
                onAct={act}
                onUndo={undo}
                onToggleRead={(it) => setRead(it, !it.read)}
                selected={false}
                now={now}
                cardRef={() => {}}
                onSelect={() => setRead(item, true)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The number on the Approvals and Inbox tabs: what needs a decision (an update only needs reading). */
export function WaitingCount({ items, title }: { items: InboxItem[] | null; title: string }) {
  const count = items?.filter(needsDecision).length ?? 0;
  if (count === 0) return null;
  return <span className="rounded-full bg-status-needs-bg px-1.5 py-px text-[11px] tabular-nums text-status-needs" title={title}>{count}</span>;
}

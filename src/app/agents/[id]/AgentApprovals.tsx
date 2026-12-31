"use client";
// The Approvals tab on an agent's page: the tasks the agent proposes and plans, which are only here,
// and its other approvals, which the Inbox shows too. Same cards and decisions as the Inbox.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import type { InboxItem } from "@/lib/inbox";
import { InboxCard } from "../../inbox/InboxClient";
import { postRead, useInboxDecisions } from "../../inbox/use-inbox-decisions";

const POLL_MS = 10_000;

/** Loaded by the page, not the panel, so the tab's count shows and an Undo survives switching tabs. */
export function useAgentApprovals(agentId: string) {
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden") return;
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/approvals`, { cache: "no-store" });
      if (!res.ok) throw new Error();
      setItems(((await res.json()) as { items: InboxItem[] }).items);
      setFailed(false);
      setNow(new Date());
    } catch {
      setFailed(true); // the last copy stays on screen
    }
  }, [agentId]);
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

export function AgentApprovalsPanel({ approvals, agentName }: { approvals: ReturnType<typeof useAgentApprovals>; agentName: string }) {
  const { items, failed, now, setRead, pending, act, undo } = approvals;
  if (items === null) {
    return <p className="text-sm text-muted-foreground">{failed ? "Couldn't load approvals. Trying again…" : "Loading…"}</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        What {agentName} can&apos;t do until you say yes. Tasks it proposes or plans wait only here. Risky actions and self-review
        suggestions are in your <Link href="/inbox" className="underline">Inbox</Link> too; deciding in one place clears both. Memory
        notes that need your approval are on the Memory tab.
      </p>
      {items.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground"><CheckCircle2 className="mx-auto mb-2 size-6" />Nothing is waiting for your approval.</CardContent></Card>
      ) : (
        <div>
          {items.map((item) => (
            <InboxCard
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
          ))}
        </div>
      )}
    </div>
  );
}

/** The number on the Approvals tab. */
export function ApprovalsCount({ count }: { count: number }) {
  if (count === 0) return null;
  return <span className="rounded-full bg-status-needs-bg px-1.5 py-px text-[11px] tabular-nums text-status-needs" title="Waiting for your approval">{count}</span>;
}

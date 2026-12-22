"use client";
// The Approvals tab on the Agents page (every agent) and on an agent's page (just that one): the
// Inbox's own items and cards, so deciding here or in the Inbox is the same thing.
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { agentApprovals, type InboxItem } from "@/lib/inbox";
import type { InboxListing } from "@/lib/inbox-store";
import { InboxCard } from "../inbox/InboxClient";
import { postRead, useInboxDecisions } from "../inbox/use-inbox-decisions";

const POLL_MS = 10_000;

/** Loaded by the page, not the panel, so the tab's count shows and an Undo survives switching tabs. */
export function useAgentApprovals(agentId?: string) {
  const [all, setAll] = useState<InboxItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden") return;
    try {
      const res = await fetch("/api/inbox", { cache: "no-store" });
      if (!res.ok) throw new Error();
      setAll(((await res.json()) as InboxListing).items);
      setFailed(false);
      setNow(new Date());
    } catch {
      setFailed(true); // the last copy stays on screen
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refresh() is async; it sets state after the fetch
    void refresh();
    const t = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", refresh); };
  }, [refresh]);
  const onDecided = useCallback((id: string) => setAll((l) => l?.filter((it) => it.id !== id) ?? null), []);
  const setRead = useCallback((item: InboxItem, read: boolean) => {
    if (!!item.read === read) return;
    setAll((l) => l?.map((it) => (it.id === item.id ? { ...it, read } : it)) ?? null);
    void postRead([item.id], read);
  }, []);
  const decisions = useInboxDecisions({ refresh, onDecided });
  const items = useMemo(() => (all ? agentApprovals(all, agentId) : null), [all, agentId]);
  return { items, failed, now, setRead, ...decisions };
}

export function AgentApprovalsPanel({ approvals, agentName }: { approvals: ReturnType<typeof useAgentApprovals>; agentName?: string }) {
  const { items, failed, now, setRead, pending, act, undo } = approvals;
  if (items === null) {
    return <p className="text-sm text-muted-foreground">{failed ? "Couldn't load approvals. Trying again…" : "Loading…"}</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        What {agentName ?? "your agents"} can&apos;t do until you say yes: actions, tasks and suggestions. The same items are in your{" "}
        <Link href="/inbox" className="underline">Inbox</Link>; deciding in one place clears both.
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

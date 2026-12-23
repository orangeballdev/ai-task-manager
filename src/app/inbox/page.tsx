// The Inbox: everything that needs the user — team stage approvals and tool requests, rule
// approvals, flagged runs, self-review suggestions, voice rules and their own assistant-chat
// actions waiting for Approve / Reject — and the agents' updates, which only need reading. Items, counts, read flags and decisions
// come from src/lib/inbox-store.ts; the interactive list / split view is InboxClient. Filters
// (?type, ?agent, ?workload, ?repo, ?unread) are read here so a shared link opens filtered.
import type { Metadata } from "next";
import { parseInboxFilters } from "@/lib/inbox";
import { listInbox, type InboxListing } from "@/lib/inbox-store";
import { InboxClient } from "./InboxClient";
import { getCurrentSession } from "@/lib/auth/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Inbox · AI Task Manager" };

const EMPTY: InboxListing = {
  items: [],
  needsYou: 0,
  unread: 0,
  counts: { all: 0, approval: 0, flagged: 0, proposal: 0, review: 0, question: 0, update: 0 },
  sources: [],
  workloads: [],
  repos: [],
  total: 0,
  filtered: false,
};

export default async function InboxPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filters = parseInboxFilters(await searchParams);
  const session = await getCurrentSession();
  // The full list (filters are applied in the page, so switching them is instant).
  const result = await listInbox({}, undefined, { userId: session?.user.id ?? null });
  return <InboxClient initial={result.ok ? result.value : EMPTY} initialFilters={filters} />;
}

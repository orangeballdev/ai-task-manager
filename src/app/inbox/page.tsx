// The Inbox: everything that needs the user — team stage approvals and tool requests, finished
// tasks to review, agent proposals (and, once they have producers, agent questions and rule
// approval requests). Items, counts and decisions come from src/lib/inbox-store.ts; the
// interactive list / split view is InboxClient.
import type { Metadata } from "next";
import { isInboxType } from "@/lib/inbox";
import { listInbox, type InboxListing } from "@/lib/inbox-store";
import { InboxClient } from "./InboxClient";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Inbox · AI Task Manager" };

const EMPTY: InboxListing = { items: [], counts: { all: 0, approval: 0, proposal: 0, review: 0, question: 0 }, sources: [], total: 0 };

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ type?: string; agent?: string }> }) {
  const { type, agent } = await searchParams;
  const result = await listInbox();
  return (
    <InboxClient
      initial={result.ok ? result.value : EMPTY}
      initialType={isInboxType(type) ? type : null}
      initialAgent={agent?.trim() || null}
    />
  );
}

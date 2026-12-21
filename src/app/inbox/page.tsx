// The Inbox: everything that needs the user — team stage approvals and tool requests, finished
// tasks to review, agent proposals (and, once they have producers, agent questions and rule
// approval requests). Items, counts and decisions come from src/lib/inbox-store.ts; the
// interactive list / split view is InboxClient.
import type { Metadata } from "next";
import { isInboxType } from "@/lib/inbox";
import { listInbox, type InboxListing } from "@/lib/inbox-store";
import { InboxClient } from "./InboxClient";
import { getCurrentSession } from "@/lib/auth/session";
import { loadChatApprovals } from "@/lib/assistant-store";
import { NO_CHAT_APPROVALS } from "@/lib/assistant-approvals";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Inbox · AI Task Manager" };

const EMPTY: InboxListing = { items: [], needsYou: 0, counts: { all: 0, approval: 0, proposal: 0, review: 0, question: 0 }, sources: [], total: 0 };

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ type?: string; agent?: string }> }) {
  const { type, agent } = await searchParams;
  const [result, session] = await Promise.all([listInbox(), getCurrentSession()]);
  // The caller's pending chat approvals: linked from the Inbox, decided in their chat.
  const chatApprovals = await loadChatApprovals(session?.user.id ?? null).catch(() => NO_CHAT_APPROVALS);
  return (
    <InboxClient
      initial={result.ok ? result.value : EMPTY}
      initialType={isInboxType(type) ? type : null}
      initialAgent={agent?.trim() || null}
      initialChatApprovals={chatApprovals}
    />
  );
}

// Platform assistant conversations (src/lib/assistant.ts): list the caller's, start one,
// or bulk-delete them. Session-protected like every non-public route; a conversation
// belongs to the signed-in account (or, while sign-in is off, to signed-out callers).
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { conversationDetail, createConversation, listConversations } from "@/lib/assistant-store";
import { parseBulkDelete } from "@/lib/assistant-history";
import { applyAutoDelete, deleteConversations } from "@/lib/assistant-history-store";

export const dynamic = "force-dynamic";

/** The caller's conversations, after applying their auto-delete setting (if any). */
export async function GET(req: NextRequest) {
  const userId = await callerUserId(req);
  const { autoDeleteDays, deleted } = await applyAutoDelete(userId);
  return NextResponse.json({ conversations: await listConversations(userId), autoDeleteDays, autoDeleted: deleted.length, autoDeletedIds: deleted });
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { title?: unknown };
  const title = typeof body.title === "string" ? body.title : undefined;
  const conversation = await createConversation(await callerUserId(req), title);
  return NextResponse.json(await conversationDetail(conversation), { status: 201 });
}

/**
 * Bulk delete: `{ all: true }`, `{ olderThanDays: n }` or `{ before: "<ISO>" }` ("older"
 * = last active before the cutoff). Only the caller's own conversations, with their
 * messages, actions and files → `{ deleted, ids }`.
 */
export async function DELETE(req: NextRequest) {
  const parsed = parseBulkDelete(await req.json().catch(() => ({})));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const ids = await deleteConversations(await callerUserId(req), parsed.scope);
  return NextResponse.json({ deleted: ids.length, ids });
}

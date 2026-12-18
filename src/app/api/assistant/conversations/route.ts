// Platform assistant conversations (src/lib/assistant.ts): list the caller's, or start one.
// Session-protected like every non-public route; a conversation belongs to the signed-in
// account (or, while sign-in is off, to signed-out callers).
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { conversationDetail, createConversation, listConversations } from "@/lib/assistant-store";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return NextResponse.json({ conversations: await listConversations(await callerUserId(req)) });
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { title?: unknown };
  const title = typeof body.title === "string" ? body.title : undefined;
  const conversation = await createConversation(await callerUserId(req), title);
  return NextResponse.json(await conversationDetail(conversation), { status: 201 });
}

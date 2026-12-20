// One assistant conversation: its transcript, actions and attachments (GET), rename
// (PATCH), delete (with its attached files).
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { conversationDetail, deleteConversation, findConversation } from "@/lib/assistant-store";
import { prisma } from "@/lib/db";
import { deleteConversationFiles } from "@/lib/assistant-attachments-store";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const notFound = () => NextResponse.json({ error: "Conversation not found" }, { status: 404 });

export async function GET(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return notFound();
  return NextResponse.json(await conversationDetail(conversation));
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return notFound();
  const body = (await req.json().catch(() => ({}))) as { title?: unknown };
  if (typeof body.title !== "string" || !body.title.trim()) {
    return NextResponse.json({ error: "'title' must be a non-empty string" }, { status: 400 });
  }
  const updated = await prisma.assistantConversation.update({ where: { id }, data: { title: body.title.trim().slice(0, 200) } });
  return NextResponse.json(await conversationDetail(updated));
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return notFound();
  await deleteConversation(id);
  await deleteConversationFiles(id);
  return NextResponse.json({ deleted: true });
}

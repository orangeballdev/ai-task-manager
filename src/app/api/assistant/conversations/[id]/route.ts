// One assistant conversation: its transcript and actions (GET), rename (PATCH), delete.
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { conversationDetail, deleteConversation, findConversation } from "@/lib/assistant-store";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const notFound = () => NextResponse.json({ error: "Conversation not found" }, { status: 404 });

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId());
  if (!conversation) return notFound();
  return NextResponse.json(await conversationDetail(conversation));
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId());
  if (!conversation) return notFound();
  const body = (await req.json().catch(() => ({}))) as { title?: unknown };
  if (typeof body.title !== "string" || !body.title.trim()) {
    return NextResponse.json({ error: "'title' must be a non-empty string" }, { status: 400 });
  }
  const updated = await prisma.assistantConversation.update({ where: { id }, data: { title: body.title.trim().slice(0, 200) } });
  return NextResponse.json(await conversationDetail(updated));
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId());
  if (!conversation) return notFound();
  await deleteConversation(id);
  return NextResponse.json({ deleted: true });
}

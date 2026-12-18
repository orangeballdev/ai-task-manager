// One chat attachment: its bytes (GET — images inline, everything else as a download), or
// removing it before it's sent (DELETE). Scoped to the caller's conversation.
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { findConversation } from "@/lib/assistant-store";
import { AttachmentError, deleteUnsentAttachment, findAttachment, readAttachmentBytes } from "@/lib/assistant-attachments-store";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; attachmentId: string }> };

async function lookup(req: NextRequest, params: Params["params"]) {
  const { id, attachmentId } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return null;
  return findAttachment(id, attachmentId);
}

const notFound = () => NextResponse.json({ error: "Attachment not found" }, { status: 404 });

export async function GET(req: NextRequest, { params }: Params) {
  const attachment = await lookup(req, params);
  if (!attachment) return notFound();
  const bytes = await readAttachmentBytes(attachment);
  if (!bytes) return notFound();
  // Only images render inline; text (served as text/plain, never HTML) and PDFs download.
  const inline = attachment.kind === "image";
  const type = attachment.kind === "text" ? "text/plain; charset=utf-8" : attachment.mimeType;
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": type,
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      "Cache-Control": "private, max-age=3600",
    },
  });
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const attachment = await lookup(req, params);
  if (!attachment) return notFound();
  try {
    await deleteUnsentAttachment(attachment);
  } catch (err) {
    if (err instanceof AttachmentError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
  return NextResponse.json({ deleted: true });
}

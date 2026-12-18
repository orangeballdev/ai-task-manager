// Files attached in a chat conversation (src/lib/assistant-attachments.ts): list them, or
// upload one or more (multipart, field "file"). Each is checked for type, size and content
// and stored scoped to this conversation; it reaches the model once it's sent with a
// message (POST …/messages { attachmentIds }).
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { findConversation } from "@/lib/assistant-store";
import { AttachmentError, listAttachments, publicAttachment, saveAttachment } from "@/lib/assistant-attachments-store";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_UPLOAD_REQUEST_BYTES, formatBytes } from "@/lib/assistant-attachments";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const notFound = () => NextResponse.json({ error: "Conversation not found" }, { status: 404 });

export async function GET(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return notFound();
  return NextResponse.json({ attachments: (await listAttachments(id)).map(publicAttachment) });
}

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const userId = await callerUserId(req);
  const conversation = await findConversation(id, userId);
  if (!conversation) return notFound();

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_UPLOAD_REQUEST_BYTES) {
    return NextResponse.json({ error: `Uploads are limited to ${formatBytes(MAX_UPLOAD_REQUEST_BYTES)} per request.` }, { status: 413 });
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "Send the files as multipart/form-data in a 'file' field." }, { status: 400 });
  }
  const files = form.getAll("file").filter((f): f is File => typeof f !== "string");
  if (!files.length) return NextResponse.json({ error: "No file was sent ('file' field)." }, { status: 400 });
  if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return NextResponse.json({ error: `Attach at most ${MAX_ATTACHMENTS_PER_MESSAGE} files at a time.` }, { status: 400 });
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > MAX_UPLOAD_REQUEST_BYTES) {
    return NextResponse.json({ error: `Uploads are limited to ${formatBytes(MAX_UPLOAD_REQUEST_BYTES)} per request.` }, { status: 413 });
  }

  const saved = [];
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      saved.push(await saveAttachment(id, userId, { name: file.name, type: file.type, bytes }));
    } catch (err) {
      // Files saved before the failing one stay (unsent, removable); report what failed.
      const status = err instanceof AttachmentError ? err.status : 500;
      const message = err instanceof Error ? err.message : "Upload failed.";
      return NextResponse.json({ error: message, attachments: saved.map(publicAttachment) }, { status });
    }
  }
  return NextResponse.json({ attachments: saved.map(publicAttachment) }, { status: 201 });
}

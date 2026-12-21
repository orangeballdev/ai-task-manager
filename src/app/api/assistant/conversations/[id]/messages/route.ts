// Send a message to the assistant. The reply streams back as server-sent events
// (AssistantEvent in src/lib/assistant-runtime.ts): text deltas, tool calls and results,
// confirmation_required for bulk/destructive actions, then done. `attachmentIds` sends
// files uploaded to this conversation along with the message. The conversation is
// saved after every step, so a dropped connection loses nothing — GET the conversation.
// DELETE clears the conversation's history (see clearConversationHistory()).
import { NextRequest, NextResponse } from "next/server";
import { assistantToolContext, callerUserId, resolveAssistantModel, sseResponse, traceAssistant } from "@/lib/assistant-http";
import { clearConversationHistory, conversationDetail, findConversation } from "@/lib/assistant-store";
import { AssistantBusyError, cancelAssistantTurn, isAssistantBusy, runAssistantTurn } from "@/lib/assistant-runtime";
import { claimAttachmentsForMessage, deleteConversationFiles, listAttachments } from "@/lib/assistant-attachments-store";
import { unsupportedAttachmentsMessage, type AttachmentKind } from "@/lib/assistant-attachments";

export const dynamic = "force-dynamic";

const MAX_MESSAGE_CHARS = 20_000;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = await callerUserId(req);
  const conversation = await findConversation(id, userId);
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });

  // Refused up front (nothing stored, no files claimed) so the chat can keep the message
  // queued and retry; the lock in runAssistantTurn() still guards the race.
  if (isAssistantBusy(id)) return NextResponse.json({ error: new AssistantBusyError().message }, { status: 409 });

  const body = (await req.json().catch(() => ({}))) as { content?: unknown; providerId?: unknown; model?: unknown; effort?: unknown; attachmentIds?: unknown };
  const text = typeof body.content === "string" ? body.content.trim() : "";
  if (text.length > MAX_MESSAGE_CHARS) return NextResponse.json({ error: `'content' is limited to ${MAX_MESSAGE_CHARS} characters` }, { status: 400 });
  // Files uploaded to this conversation (POST …/attachments) and not sent yet.
  const claimed = await claimAttachmentsForMessage(id, body.attachmentIds);
  if (!claimed.ok) return NextResponse.json({ error: claimed.message }, { status: 400 });
  if (!text && !claimed.attachments.length) return NextResponse.json({ error: "'content' or 'attachmentIds' is required" }, { status: 400 });

  // providerId "" = automatic (smart pick / default); model "" = the connection's own model.
  // Left out, each falls back to what the conversation last used.
  const resolved = await resolveAssistantModel(
    typeof body.providerId === "string" ? body.providerId : conversation.providerId,
    typeof body.model === "string" ? body.model : null,
    typeof body.effort === "string" ? body.effort : conversation.effort,
  );
  if (!resolved.ok) return NextResponse.json({ error: resolved.message }, { status: 400 });
  // A text-only connection can't take images/PDFs — this message's or any already sent
  // (the whole history goes with every call). Refused before anything is stored.
  if (resolved.value.provider.type === "codex-cli") {
    const sent = (await listAttachments(id)).filter((a) => a.sentAt);
    const kinds = [...claimed.attachments, ...sent].map((a) => a.kind as AttachmentKind);
    const unsupported = unsupportedAttachmentsMessage(resolved.value.provider.type, kinds);
    if (unsupported) return NextResponse.json({ error: unsupported }, { status: 400 });
  }
  const ctx = await assistantToolContext(req, userId);

  return sseResponse((emit) =>
    traceAssistant({ resolved: resolved.value, conversationId: id, userId, kind: "message" }, (telemetry) =>
      runAssistantTurn({ conversation, text, attachments: claimed.attachments, model: resolved.value.model, ctx, emit, providerId: resolved.value.provider.id, telemetry }),
    ),
    (err) => (err instanceof AssistantBusyError ? err.message : err instanceof Error ? err.message : "The assistant failed."),
  );
}

/**
 * Clears the conversation: every message, tool call and result, pending confirmation and
 * attached file. A reply still running is cancelled first; whatever it would still write
 * is refused (the generation moved on), so the next message starts from an empty history.
 */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  await cancelAssistantTurn(id);
  const cleared = await clearConversationHistory(id);
  if (!cleared) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  await deleteConversationFiles(id);
  return NextResponse.json(await conversationDetail(cleared));
}

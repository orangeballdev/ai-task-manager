// Send a message to the assistant. The turn runs in the background on the server
// (src/lib/assistant-turns.ts): leaving the page, closing the tab or a dropped connection
// doesn't stop it — only POST …/stop does. The response follows it as server-sent events
// (AssistantEvent in src/lib/assistant-runtime.ts, each with its `seq`): text, tool calls and
// results, confirmation_required for bulk/destructive actions, then done, and a final
// `turn_end`. A client that loses the stream reattaches with GET …/turns/:turnId/events.
// `attachmentIds` sends files uploaded to this conversation along with the message.
// DELETE clears the conversation's history (see clearConversationHistory()).
import { NextRequest, NextResponse } from "next/server";
import { assistantToolContext, backgroundTurnResponse, callerUserId } from "@/lib/assistant-http";
import { chatMayUseConnectedServers, clearConversationHistory, conversationDetail, findConversation } from "@/lib/assistant-store";
import { cancelAssistantTurn } from "@/lib/assistant-runtime";
import { deleteConversationFiles } from "@/lib/assistant-attachments-store";
import { prepareChatMessage, runChatMessageTurn } from "@/lib/assistant-send";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = await callerUserId(req);
  const conversation = await findConversation(id, userId);
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });

  // Every check (busy → 409, length, files, provider, text-only connections) runs before
  // anything is stored, so the chat keeps a refused message queued (src/lib/assistant-send.ts,
  // shared with MCP send_chat_message). providerId "" = automatic, model "" = the connection's
  // own model; left out, the provider and effort fall back to what the conversation last used.
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const prepared = await prepareChatMessage(conversation, userId, body);
  if (!prepared.ok) return NextResponse.json({ error: prepared.message }, { status: prepared.status });
  const ctx = { ...(await assistantToolContext(req, userId)), connectedServers: chatMayUseConnectedServers(conversation) };

  // Usage is traced around the background turn, so it's counted whether or not anyone watches.
  return backgroundTurnResponse(req, (onTurnStarted) => runChatMessageTurn(prepared.value, ctx, onTurnStarted));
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

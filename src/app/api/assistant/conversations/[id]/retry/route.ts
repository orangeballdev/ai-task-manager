// Retry after a reply that failed or was interrupted (the server restarted mid-turn): the
// assistant answers the saved history again, as a background turn streamed like a message
// (see …/messages/route.ts). Optional body: { providerId, model, effort } as for a message.
import { NextRequest, NextResponse } from "next/server";
import { assistantToolContext, backgroundTurnResponse, callerUserId, resolveAssistantModel, traceAssistant } from "@/lib/assistant-http";
import { chatMayUseConnectedServers, conversationHistory, findConversation } from "@/lib/assistant-store";
import { AssistantBusyError, NothingToRetryError, isConversationBusy, retryAssistantTurn } from "@/lib/assistant-runtime";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = await callerUserId(req);
  const conversation = await findConversation(id, userId);
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  if (!conversationHistory(conversation).length) return NextResponse.json({ error: new NothingToRetryError().message }, { status: 400 });
  if (await isConversationBusy(id)) return NextResponse.json({ error: new AssistantBusyError().message }, { status: 409 });

  const body = (await req.json().catch(() => ({}))) as { providerId?: unknown; model?: unknown; effort?: unknown };
  const resolved = await resolveAssistantModel(
    typeof body.providerId === "string" ? body.providerId : conversation.providerId,
    typeof body.model === "string" ? body.model : conversation.model,
    typeof body.effort === "string" ? body.effort : conversation.effort,
  );
  if (!resolved.ok) return NextResponse.json({ error: resolved.message }, { status: 400 });
  const ctx = { ...(await assistantToolContext(req, userId)), connectedServers: chatMayUseConnectedServers(conversation) };

  return backgroundTurnResponse(req, (onTurnStarted) =>
    traceAssistant({ resolved: resolved.value, conversationId: id, userId, kind: "message" }, (telemetry) =>
      retryAssistantTurn({ conversation, model: resolved.value.model, ctx, emit: () => {}, providerId: resolved.value.provider.id, telemetry, onTurnStarted }),
    ),
  );
}

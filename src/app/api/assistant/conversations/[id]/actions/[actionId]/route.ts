// Approve or reject an action the assistant prepared (bulk task creation, multi-task
// edits, cancelling). Approving executes it through the same services as the UI/MCP;
// the outcome and the assistant's follow-up run as a background turn (like a message: see
// …/messages/route.ts) and stream back as server-sent events.
import { NextRequest, NextResponse } from "next/server";
import { assistantToolContext, backgroundTurnResponse, callerUserId, resolveAssistantModel, traceAssistant } from "@/lib/assistant-http";
import { findAction, findConversation } from "@/lib/assistant-store";
import { AssistantBusyError, decideAssistantAction, isConversationBusy } from "@/lib/assistant-runtime";
import { isActionExpired } from "@/lib/assistant-approvals";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; actionId: string }> }) {
  const { id, actionId } = await params;
  const userId = await callerUserId(req);
  const conversation = await findConversation(id, userId);
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });

  const body = (await req.json().catch(() => ({}))) as { decision?: unknown };
  if (body.decision !== "approve" && body.decision !== "reject") {
    return NextResponse.json({ error: "'decision' must be \"approve\" or \"reject\"" }, { status: 400 });
  }
  const action = await findAction(id, actionId);
  if (!action) return NextResponse.json({ error: "Action not found. The conversation may have been cleared." }, { status: 404 });
  if (action.generation !== conversation.generation) {
    return NextResponse.json({ error: "This conversation was cleared, so this action can no longer be approved or rejected." }, { status: 409 });
  }
  if (action.status !== "pending") {
    return NextResponse.json({ error: `This action was already ${action.status}.` }, { status: 409 });
  }
  if (isActionExpired({ status: action.status, createdAt: action.createdAt.toISOString() })) {
    return NextResponse.json({ error: "This action expired before it was approved — ask the assistant to prepare it again.", code: "expired" }, { status: 409 });
  }

  if (await isConversationBusy(id)) return NextResponse.json({ error: new AssistantBusyError().message }, { status: 409 });

  // The follow-up reply needs a model; the decision itself doesn't, so it still goes
  // through (without a reply) when no API connection is available.
  const resolved = await resolveAssistantModel(conversation.providerId, conversation.model, conversation.effort);
  const ctx = await assistantToolContext(req, userId);
  const model = resolved.ok ? resolved.value : null;

  return backgroundTurnResponse(req, (onTurnStarted) =>
    traceAssistant({ resolved: model, conversationId: id, userId, kind: "decision" }, (telemetry) =>
      decideAssistantAction({
        conversation,
        actionId,
        decision: body.decision as "approve" | "reject",
        model: model?.model ?? null,
        ctx,
        emit: () => {},
        providerId: model?.provider.id ?? conversation.providerId,
        telemetry,
        onTurnStarted,
      }),
    ),
  );
}

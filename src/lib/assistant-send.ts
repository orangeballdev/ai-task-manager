// Sending a user message to an assistant conversation: the part of POST …/[id]/messages that
// doesn't depend on HTTP, shared with the MCP tool send_chat_message (src/lib/mcp/chat-tools.ts).
//
// prepareChatMessage() runs every check before anything is stored or any file is claimed —
// busy (409), length, attachments, provider resolution (disabled connections are never used),
// text-only connections with images/PDFs — and runChatMessageTurn() runs the turn under usage
// tracking, exactly once per turn. The caller decides how to start it (the route streams it,
// MCP starts it in the background and returns the turn id).
import type { AssistantAttachment, AssistantConversation } from "@/generated/prisma/client";
import { resolveAssistantModel, traceAssistant, type ResolvedAssistantModel } from "./assistant-http";
import { AssistantBusyError, isConversationBusy, runAssistantTurn } from "./assistant-runtime";
import { claimAttachmentsForMessage, listAttachments } from "./assistant-attachments-store";
import { unsupportedAttachmentsMessage, type AttachmentKind } from "./assistant-attachments";
import type { AssistantToolContext } from "./assistant-tools";
import { MAX_CHAT_MESSAGE_CHARS } from "./assistant";

const MAX_MESSAGE_CHARS = MAX_CHAT_MESSAGE_CHARS;

export interface ChatMessageInput {
  content?: unknown;
  attachmentIds?: unknown;
  /** "" = automatic (smart pick / default). Left out (not a string): the conversation's. */
  providerId?: unknown;
  /** "" = the connection's own model. Left out: `defaultModel`. */
  model?: unknown;
  /** Left out: the conversation's. */
  effort?: unknown;
}

export interface PreparedChatMessage {
  conversation: AssistantConversation;
  userId: string | null;
  text: string;
  attachments: AssistantAttachment[];
  resolved: ResolvedAssistantModel;
}

export type PrepareResult =
  | { ok: true; value: PreparedChatMessage }
  | { ok: false; status: 400 | 409; code: "busy" | "invalid"; message: string };

export interface PrepareDeps {
  resolveModel?: typeof resolveAssistantModel;
  isBusy?: (conversationId: string) => Promise<boolean>;
}

/**
 * Validates a message for `conversation` (already found for its owner) and resolves the model
 * that answers. Nothing is stored and no file is claimed, so a refused message can be retried.
 * `defaultModel` is the model used when the input leaves it out: null on the Chat page (the
 * connection's own model unless the picker sends one), the conversation's last-used model for MCP.
 */
export async function prepareChatMessage(
  conversation: AssistantConversation,
  userId: string | null,
  input: ChatMessageInput,
  options: { defaultModel?: string | null } & PrepareDeps = {},
): Promise<PrepareResult> {
  const invalid = (message: string): PrepareResult => ({ ok: false, status: 400, code: "invalid", message });
  // Refused up front so the chat can keep the message queued and retry; runAssistantTurn()
  // still guards the race (in any process).
  if (await (options.isBusy ?? isConversationBusy)(conversation.id)) {
    return { ok: false, status: 409, code: "busy", message: new AssistantBusyError().message };
  }
  const text = typeof input.content === "string" ? input.content.trim() : "";
  if (text.length > MAX_MESSAGE_CHARS) return invalid(`'content' is limited to ${MAX_MESSAGE_CHARS} characters`);
  // Files uploaded to this conversation (POST …/attachments) and not sent yet.
  const claimed = await claimAttachmentsForMessage(conversation.id, input.attachmentIds);
  if (!claimed.ok) return invalid(claimed.message);
  if (!text && !claimed.attachments.length) return invalid("'content' or 'attachmentIds' is required");

  const resolved = await (options.resolveModel ?? resolveAssistantModel)(
    typeof input.providerId === "string" ? input.providerId : conversation.providerId,
    typeof input.model === "string" ? input.model : (options.defaultModel ?? null),
    typeof input.effort === "string" ? input.effort : conversation.effort,
  );
  if (!resolved.ok) return invalid(resolved.message);
  // A text-only connection can't take images/PDFs — this message's or any already sent
  // (the whole history goes with every call). Refused before anything is stored.
  if (resolved.value.provider.type === "codex-cli") {
    const sent = (await listAttachments(conversation.id)).filter((a: AssistantAttachment) => a.sentAt);
    const kinds = [...claimed.attachments, ...sent].map((a) => a.kind as AttachmentKind);
    const unsupported = unsupportedAttachmentsMessage(resolved.value.provider.type, kinds);
    if (unsupported) return invalid(unsupported);
  }
  return { ok: true, value: { conversation, userId, text, attachments: claimed.attachments, resolved: resolved.value } };
}

/**
 * Runs the prepared message's turn: one traced turn (traceAssistant(): usage rows, spans and
 * metrics) around runAssistantTurn(). Pass it to startTurnInBackground() /
 * backgroundTurnResponse(), which hand over `onTurnStarted`.
 */
export function runChatMessageTurn(
  prepared: PreparedChatMessage,
  ctx: AssistantToolContext,
  onTurnStarted: (turnId: string) => void,
): Promise<void> {
  const { conversation, resolved, userId } = prepared;
  return traceAssistant({ resolved, conversationId: conversation.id, userId, kind: "message" }, (telemetry) =>
    runAssistantTurn({
      conversation,
      text: prepared.text,
      attachments: prepared.attachments,
      model: resolved.model,
      ctx,
      emit: () => {},
      providerId: resolved.provider.id,
      telemetry,
      onTurnStarted,
    }),
  );
}

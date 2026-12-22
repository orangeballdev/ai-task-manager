// Pure: whose assistant chats an MCP call may reach (the chat tools in src/lib/mcp/chat-tools.ts).
//
// Chats belong to an account (AssistantConversation.createdByUserId, null = started while signed
// out with sign-in off; conversationOwnerFilter()). An MCP token acts for the account that
// created it in Settings → MCP or approved its OAuth grant (McpToken.createdByUserId →
// ctx.tokenUserId). The rules:
//   - a task or agent run's per-run token (ctx.callerTaskId) never reaches chats: sending would
//     let a run start assistant turns around the self-approval and agent guards, and a run has
//     no reason to read the user's conversations;
//   - inside the assistant chat (via "the assistant") reads act as the chat's own user, and
//     sending is refused — the chat can't post to itself or start turns in other chats;
//   - with sign-in required, a token whose owner is unknown (an older token, or its account was
//     deleted) is refused with a clear error — never everyone's chats, never the unowned ones;
//   - with sign-in off, a token with an owner reaches that account's chats, one without reaches
//     the chats started while signed out (what a signed-out browser sees on the Chat page).

export interface ChatAccessContext {
  via?: string;
  createdByUserId?: string | null;
  tokenUserId?: string | null;
  callerTaskId?: string | null;
}

export type ChatViewer = { ok: true; userId: string | null } | { ok: false; message: string };

export const ASSISTANT_VIA = "the assistant";

export const RUN_REFUSAL =
  "Assistant chats aren't available to task or agent runs: a run can't read the user's chats or post messages to them.";

export const ASSISTANT_SEND_REFUSAL =
  "The assistant can't send messages to a chat (its own or another one) — the user writes in the chat.";

export const UNKNOWN_OWNER_REFUSAL =
  "This MCP token isn't linked to an account, and sign-in is required, so it can't reach any assistant chat. " +
  "Create a new token in Settings → MCP while signed in, or remove and reconnect the OAuth client (its sign-in links it to your account).";

export function isAssistantContext(ctx: ChatAccessContext): boolean {
  return ctx.via === ASSISTANT_VIA;
}

/**
 * The account whose chats this call reaches, or why it reaches none. `ownerExists` says whether
 * ctx.tokenUserId names an existing account (ignored when it's null).
 */
export function resolveChatViewer(
  ctx: ChatAccessContext,
  opts: { authRequired: boolean; ownerExists: boolean; write?: boolean },
): ChatViewer {
  if (ctx.callerTaskId) return { ok: false, message: RUN_REFUSAL };
  if (isAssistantContext(ctx)) {
    if (opts.write) return { ok: false, message: ASSISTANT_SEND_REFUSAL };
    return { ok: true, userId: ctx.createdByUserId ?? null };
  }
  const owner = ctx.tokenUserId && opts.ownerExists ? ctx.tokenUserId : null;
  if (opts.authRequired && !owner) return { ok: false, message: UNKNOWN_OWNER_REFUSAL };
  return { ok: true, userId: owner };
}

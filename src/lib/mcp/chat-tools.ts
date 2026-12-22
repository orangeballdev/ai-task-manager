// MCP tools for the platform assistant's chats (docs/architecture/assistant.md): list_chats and
// get_chat (read) and send_chat_message (write), so an MCP client given a chat id can open it,
// add a message and read the reply. Same service layer as the Chat page: the conversation
// store (src/lib/assistant-store.ts) and the send path of POST …/[id]/messages
// (src/lib/assistant-send.ts), so a message sent here runs a normal assistant turn and shows
// up on the Chat page.
//
// Whose chats a call reaches: resolveChatViewer() (src/lib/mcp/chat-access.ts). Per-run tokens
// are refused, and send_chat_message is left out of the assistant chat (CHAT_EXCLUDED_TOOLS)
// and refused there too.
import { McpToolError, argNumber, argString, type McpToolDefinition } from "./protocol";
import { prisma } from "@/lib/db";
import { authRequired } from "@/lib/auth/http";
import { conversationDetail, findConversation, listConversations } from "@/lib/assistant-store";
import { chatTranscriptPage, chatTurnState, pendingChatActions, MAX_TRANSCRIPT_LIMIT, DEFAULT_TRANSCRIPT_LIMIT } from "@/lib/chat-transcript";
import { MAX_CHAT_MESSAGE_CHARS } from "@/lib/assistant";
import { resolveChatViewer, type ChatAccessContext } from "./chat-access";

type Ctx = ChatAccessContext & { origin?: string };
type Tool = McpToolDefinition<unknown>;

type ChatRow = { id: string; title: string; source: string; createdAt: string; updatedAt: string; running: boolean; pendingActions: number };

const DEFAULT_CHAT_LIST = 20;
const MAX_CHAT_LIST = 50;
const MAX_SENT_MESSAGE_CHARS = MAX_CHAT_MESSAGE_CHARS;

/** The account whose chats this call reaches; throws McpToolError when it reaches none. */
export async function chatViewer(ctx: unknown, write = false): Promise<string | null> {
  const c = (ctx ?? {}) as Ctx;
  // Refusals that need no lookups first (task runs, the assistant sending).
  const quick = resolveChatViewer(c, { authRequired: false, ownerExists: false, write });
  if (!quick.ok) throw new McpToolError(quick.message);
  if (c.via === "the assistant") return quick.userId;
  const ownerExists = c.tokenUserId ? (await prisma.user.count({ where: { id: c.tokenUserId } })) > 0 : false;
  const viewer = resolveChatViewer(c, { authRequired: await authRequired(), ownerExists, write });
  if (!viewer.ok) throw new McpToolError(viewer.message);
  return viewer.userId;
}

/** The chat if this caller may see it. A missing chat and someone else's get the same error. */
async function requireChat(id: unknown, userId: string | null) {
  const chatId = typeof id === "string" ? id.trim() : "";
  if (!chatId) throw new McpToolError("'id' is required: a chat id from list_chats.");
  const conversation = await findConversation(chatId, userId);
  if (!conversation) throw new McpToolError(`Chat not found: ${chatId}. Use list_chats to see your chats.`);
  return conversation;
}

const listChats: Tool = {
  name: "list_chats",
  title: "List your assistant chats",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Your recent conversations with the app's built-in assistant (the Chat page), most recently active first: id, title, " +
    "source (\"app\", \"slack\" or \"webhook\" — where it was started), createdAt, updatedAt, running (a reply is being " +
    "written right now) and pendingActions (actions waiting for your Approve / Reject). Use an id with get_chat to read a " +
    "chat or send_chat_message to add to it. Only the chats of the account that created this MCP token (or approved the " +
    "OAuth sign-in) are listed; not available to task runs.",
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "number", minimum: 1, maximum: MAX_CHAT_LIST, description: `At most this many (default ${DEFAULT_CHAT_LIST}).` },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const userId = await chatViewer(ctx);
    const limit = (argNumber(args, "limit", { min: 1, max: MAX_CHAT_LIST, integer: true }) ?? DEFAULT_CHAT_LIST);
    const rows: ChatRow[] = await listConversations(userId, limit);
    return {
      chats: rows.map((r) => ({
        id: r.id,
        title: r.title,
        source: r.source,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        running: r.running,
        pendingActions: r.pendingActions,
      })),
      count: rows.length,
      ...(rows.length === limit && { note: `Showing the ${limit} most recent chats; raise limit (max ${MAX_CHAT_LIST}) to see more.` }),
    };
  },
};

const getChat: Tool = {
  name: "get_chat",
  title: "Read an assistant chat",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One assistant chat by id (e.g. the id of a chat the user gave you, or from list_chats): title, source, timestamps, " +
    "turn (state \"running\" while a reply is being written, else how the last reply ended — \"completed\", \"failed\" or " +
    "\"interrupted\" with its error, \"cancelled\" when stopped — or \"idle\"), a readable transcript (user and assistant text; " +
    "each tool the assistant called as a one-line summary: name, short input, outcome ok / error / awaiting_approval, tasks " +
    "it touched), pendingActions (bulk or destructive actions the assistant prepared that wait for the user's Approve / " +
    `Reject on the Chat page or in the Inbox) and attachments (file names only). The transcript is paged: the newest ${DEFAULT_TRANSCRIPT_LIMIT} ` +
    `messages by default (limit, max ${MAX_TRANSCRIPT_LIMIT}); each message has an index (0 = oldest), and when older ones exist, ` +
    "hasOlder is true and olderBefore is the value to pass as before for the previous page; note says what was left out. " +
    "Long messages are cut (textTruncated). Thinking, raw tool results and file contents are never returned. After " +
    "send_chat_message, call this until turn.state is no longer \"running\" to read the reply.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The chat (conversation) id." },
      limit: { type: "number", minimum: 1, maximum: MAX_TRANSCRIPT_LIMIT, description: `Messages per page (default ${DEFAULT_TRANSCRIPT_LIMIT}).` },
      before: { type: "number", minimum: 0, description: "Only messages with an index below this (the previous page's olderBefore)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const userId = await chatViewer(ctx);
    const conversation = await requireChat(args.id, userId);
    const before = argNumber(args, "before", { min: 0, integer: true });
    const detail = await conversationDetail(conversation);
    const page = chatTranscriptPage(detail.messages, { limit: argNumber(args, "limit", { min: 1, max: MAX_TRANSCRIPT_LIMIT, integer: true }), before });
    return {
      id: detail.id,
      title: detail.title,
      source: detail.source,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      turn: chatTurnState({ activeTurn: detail.activeTurn, lastTurn: detail.lastTurn }),
      transcript: page,
      pendingActions: pendingChatActions(detail.actions),
      attachments: detail.attachments.map((a: { name: string; mimeType: string; size: number; sent: boolean }) => ({ name: a.name, mimeType: a.mimeType, size: a.size, sent: a.sent })),
    };
  },
};

const sendChatMessage: Tool = {
  name: "send_chat_message",
  title: "Send a message to an assistant chat",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Adds a user message to an existing assistant chat (by id) and starts the assistant's reply, exactly like sending it " +
    "on the Chat page: it uses the chat's last-used AI connection, model and effort, and the message and reply appear in " +
    `the chat. content is plain text (at most ${MAX_SENT_MESSAGE_CHARS.toLocaleString("en-US")} characters). Returns at once with the chat id and ` +
    "turn id; the reply is written in the background — read it with get_chat (poll until turn.state isn't \"running\"). " +
    "Refused while a reply is already running in that chat (nothing is stored; try again once it finishes). Sending a " +
    "message never approves anything: bulk or destructive actions the assistant prepares still wait for the user's " +
    "Approve / Reject in the app (get_chat lists them as pendingActions). Refused for task runs and from inside the assistant chat.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The chat (conversation) id." },
      content: { type: "string", description: "The message text." },
    },
    required: ["id", "content"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const userId = await chatViewer(ctx, true);
    const conversation = await requireChat(args.id, userId);
    const content = (argString(args, "content") ?? "").trim();
    if (!content) throw new McpToolError("'content' is required: the message text.");
    // Lazy: the send path imports the assistant runtime, whose tools are MCP_TOOLS (a cycle).
    const [{ prepareChatMessage, runChatMessageTurn }, { assistantToolContextFor }, { startTurnInBackground, AssistantBusyError }] = await Promise.all([
      import("@/lib/assistant-send"),
      import("@/lib/assistant-http"),
      import("@/lib/assistant-turns"),
    ]);
    // Same checks as the Chat page (busy, length, provider, text-only connections), on the
    // chat's last-used connection, model and effort.
    const prepared = await prepareChatMessage(conversation, userId, { content }, { defaultModel: conversation.model });
    if (!prepared.ok) {
      throw new McpToolError(
        prepared.code === "busy"
          ? "A reply is already running in this chat, so the message wasn't sent (nothing was stored). Wait for it to finish (get_chat: turn.state) and send again."
          : prepared.message,
      );
    }
    const turnCtx = await assistantToolContextFor((ctx as Ctx | undefined)?.origin ?? "", userId);
    let turnId: string;
    try {
      turnId = await startTurnInBackground((onTurnStarted) => runChatMessageTurn(prepared.value, turnCtx, onTurnStarted));
    } catch (err) {
      if (err instanceof AssistantBusyError) {
        throw new McpToolError("A reply is already running in this chat, so the message wasn't sent. Wait for it to finish and send again.");
      }
      throw err;
    }
    return {
      ok: true,
      chatId: conversation.id,
      turnId,
      status: "running",
      next: "The assistant is replying in the background. Call get_chat with this id until turn.state is no longer \"running\" to read the reply.",
    };
  },
};

export const CHAT_TOOLS: Tool[] = [listChats, getChat, sendChatMessage];

// Platform assistant storage: conversations (full Anthropic history) and the actions
// waiting for the user's confirmation. See src/lib/assistant.ts.
//
// Clearing a conversation's history bumps its `generation`: every write a turn makes
// (saveConversation(), createAction()) and every decision (claimAction()) is tied to the
// generation it started in, so a turn still running when the user cleared, or a
// confirmation card left over from before, can't add to or act on the cleared chat.
import type Anthropic from "@anthropic-ai/sdk";
import { prisma } from "./db";
import { conversationOwnerFilter, transcriptForDisplay, type ActionSummary } from "./assistant";
import { publicAttachment } from "./assistant-attachments-store";
import { actionExpiresAt, chatApprovalsSummary, expiryCutoff, type ChatApprovalsSummary } from "./assistant-approvals";
import type { AssistantAction, AssistantConversation } from "@/generated/prisma/client";

export type ActionStatus = "pending" | "running" | "executed" | "failed" | "rejected";

export const DEFAULT_CONVERSATION_TITLE = "New conversation";

/** The conversation's history was cleared after this turn (or action) started. */
export class ConversationClearedError extends Error {
  constructor() {
    super("This conversation was cleared.");
    this.name = "ConversationClearedError";
  }
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function conversationHistory(c: Pick<AssistantConversation, "messages">): Anthropic.MessageParam[] {
  const parsed = parseJson<unknown>(c.messages, []);
  return Array.isArray(parsed) ? (parsed as Anthropic.MessageParam[]) : [];
}

export function publicAction(a: AssistantAction) {
  return {
    id: a.id,
    toolName: a.toolName,
    status: a.status as ActionStatus,
    summary: parseJson<ActionSummary | null>(a.summary, null),
    input: parseJson<unknown>(a.input, null),
    result: parseJson<unknown>(a.result, null),
    // Approved by a webhook run's guardrails, not by a person (src/lib/webhook-assistant.ts).
    autoApproved: a.autoApproved ?? false,
    createdAt: a.createdAt.toISOString(),
    decidedAt: a.decidedAt?.toISOString() ?? null,
    // A pending action can't be approved after this (src/lib/assistant-approvals.ts): its card says Expired.
    expiresAt: actionExpiresAt(a.createdAt),
  };
}

/**
 * Where a conversation was started: the Chat page / API, a Slack thread
 * (src/integrations/slack.ts) or an assistant-mode webhook delivery (src/lib/webhook-assistant-runtime.ts).
 */
export type ConversationSource = "app" | "slack" | "webhook";

export async function createConversation(userId: string | null, title?: string, source: ConversationSource = "app") {
  // (Without a title, the schema default: DEFAULT_CONVERSATION_TITLE.)
  return prisma.assistantConversation.create({
    data: { createdByUserId: userId, source, ...(title?.trim() && { title: title.trim().slice(0, 200) }) },
  });
}

export async function listConversations(userId: string | null, limit = 50) {
  const rows = await prisma.assistantConversation.findMany({
    where: conversationOwnerFilter(userId),
    orderBy: { updatedAt: "desc" },
    take: limit,
    select: { id: true, title: true, model: true, source: true, createdAt: true, updatedAt: true, _count: { select: { actions: { where: { status: "pending", createdAt: { gte: expiryCutoff() } } } } } },
  });
  return rows.map((r: (typeof rows)[number]) => ({
    id: r.id,
    title: r.title,
    model: r.model,
    source: r.source,
    pendingActions: r._count.actions,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** The conversation if this caller may see it, else null (also when it doesn't exist). */
export async function findConversation(id: string, userId: string | null) {
  return prisma.assistantConversation.findFirst({ where: { id, ...conversationOwnerFilter(userId) } });
}

/** Conversation + display transcript + actions, for GET. */
export async function conversationDetail(c: AssistantConversation) {
  const [actions, attachments] = await Promise.all([
    prisma.assistantAction.findMany({ where: { conversationId: c.id, generation: c.generation }, orderBy: { createdAt: "asc" } }),
    prisma.assistantAttachment.findMany({ where: { conversationId: c.id }, orderBy: { createdAt: "asc" } }),
  ]);
  return {
    id: c.id,
    title: c.title,
    model: c.model,
    providerId: c.providerId,
    effort: c.effort,
    source: c.source,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    messages: transcriptForDisplay(conversationHistory(c)),
    actions: actions.map(publicAction),
    attachments: attachments.map(publicAttachment),
  };
}

/**
 * Saves the history of a turn that started in `generation`. Throws
 * ConversationClearedError (and saves nothing) when the history was cleared since.
 */
export async function saveConversation(
  id: string,
  generation: number,
  history: Anthropic.MessageParam[],
  extra: { title?: string; model?: string | null; providerId?: string | null; effort?: string | null } = {},
) {
  const saved = await prisma.assistantConversation.updateMany({
    where: { id, generation },
    data: { messages: JSON.stringify(history), ...extra },
  });
  if (saved.count === 0) throw new ConversationClearedError();
}

/** Deletes a conversation with its messages (on the row), actions and attachment rows. */
export async function deleteConversation(id: string) {
  // Children explicitly as well as by cascade, so nothing is orphaned whatever the
  // database's foreign-key enforcement.
  await prisma.$transaction([
    prisma.assistantAction.deleteMany({ where: { conversationId: id } }),
    prisma.assistantAttachment.deleteMany({ where: { conversationId: id } }),
    prisma.assistantConversation.deleteMany({ where: { id } }),
  ]);
}

/**
 * Empties a conversation: its history, every action (pending confirmations included) and
 * every attachment row (the caller removes the files: deleteConversationFiles()), and
 * bumps the generation so whatever was still in flight can't write to it. The title goes
 * back to the default, so the next first message names it again. Null if it's gone.
 */
export async function clearConversationHistory(id: string) {
  const [, , , conversation] = await prisma.$transaction([
    prisma.assistantConversation.updateMany({
      where: { id },
      data: { messages: "[]", title: DEFAULT_CONVERSATION_TITLE, generation: { increment: 1 } },
    }),
    prisma.assistantAction.deleteMany({ where: { conversationId: id } }),
    prisma.assistantAttachment.deleteMany({ where: { conversationId: id } }),
    prisma.assistantConversation.findUnique({ where: { id } }),
  ]);
  return conversation;
}

/**
 * Stores an action proposed by a turn that started in `generation`. If the history was
 * cleared meanwhile, the action is removed again and ConversationClearedError thrown, so
 * a confirmation can't appear in (or be approved from) the cleared conversation.
 */
export async function createAction(
  conversationId: string,
  generation: number,
  toolUseId: string,
  toolName: string,
  input: Record<string, unknown>,
  summary: ActionSummary,
) {
  const action = await prisma.assistantAction.create({
    data: { conversationId, generation, toolUseId, toolName, input: JSON.stringify(input), summary: JSON.stringify(summary) },
  });
  const current = await prisma.assistantConversation.findUnique({ where: { id: conversationId }, select: { generation: true } });
  if (current?.generation !== generation) {
    await prisma.assistantAction.deleteMany({ where: { id: action.id } });
    throw new ConversationClearedError();
  }
  return action;
}

/**
 * Atomically moves a pending action to "running" so a double click (or two tabs) can't
 * execute it twice. Returns the action, or null when it isn't pending in this conversation
 * — or belongs to an earlier generation (the history was cleared since it was proposed).
 */
export async function claimAction(conversationId: string, generation: number, actionId: string) {
  const conversation = await prisma.assistantConversation.findUnique({ where: { id: conversationId }, select: { generation: true } });
  if (conversation?.generation !== generation) return null;
  const claimed = await prisma.assistantAction.updateMany({
    // An expired action (proposed more than ACTION_EXPIRY_MS ago) can't be claimed either.
    where: { id: actionId, conversationId, generation, status: "pending", createdAt: { gte: expiryCutoff() } },
    data: { status: "running" },
  });
  if (claimed.count === 0) return null;
  return prisma.assistantAction.findUnique({ where: { id: actionId } });
}

export async function finishAction(actionId: string, status: Exclude<ActionStatus, "pending" | "running">, result?: unknown) {
  return prisma.assistantAction.update({
    where: { id: actionId },
    data: { status, decidedAt: new Date(), ...(result !== undefined && { result: JSON.stringify(result) }) },
  });
}

export async function findAction(conversationId: string, actionId: string) {
  return prisma.assistantAction.findFirst({ where: { id: actionId, conversationId } });
}

/**
 * The caller's chat actions still waiting for Approve / Reject — current generation, not
 * expired — across their conversations, for the app shell's indicator (the Assistant nav
 * badge and the Inbox "needs you" count). Derived from the stored rows, so it's right after
 * a reload and on every page.
 */
export async function loadChatApprovals(userId: string | null, now: Date = new Date()): Promise<ChatApprovalsSummary> {
  const rows = await prisma.assistantAction.findMany({
    where: { status: "pending", createdAt: { gte: expiryCutoff(now) }, conversation: conversationOwnerFilter(userId) },
    select: { conversationId: true, generation: true, conversation: { select: { generation: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return chatApprovalsSummary(
    rows.filter((r: (typeof rows)[number]) => r.generation === r.conversation.generation),
  );
}

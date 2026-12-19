// Platform assistant storage: conversations (full Anthropic history) and the actions
// waiting for the user's confirmation. See src/lib/assistant.ts.
import type Anthropic from "@anthropic-ai/sdk";
import { prisma } from "./db";
import { conversationOwnerFilter, transcriptForDisplay, type ActionSummary } from "./assistant";
import { publicAttachment } from "./assistant-attachments-store";
import type { AssistantAction, AssistantConversation } from "@/generated/prisma/client";

export type ActionStatus = "pending" | "running" | "executed" | "failed" | "rejected";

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
    createdAt: a.createdAt.toISOString(),
    decidedAt: a.decidedAt?.toISOString() ?? null,
  };
}

export async function createConversation(userId: string | null, title?: string) {
  return prisma.assistantConversation.create({
    data: { createdByUserId: userId, ...(title?.trim() && { title: title.trim().slice(0, 200) }) },
  });
}

export async function listConversations(userId: string | null, limit = 50) {
  const rows = await prisma.assistantConversation.findMany({
    where: conversationOwnerFilter(userId),
    orderBy: { updatedAt: "desc" },
    take: limit,
    select: { id: true, title: true, model: true, createdAt: true, updatedAt: true, _count: { select: { actions: { where: { status: "pending" } } } } },
  });
  return rows.map((r: (typeof rows)[number]) => ({
    id: r.id,
    title: r.title,
    model: r.model,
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
    prisma.assistantAction.findMany({ where: { conversationId: c.id }, orderBy: { createdAt: "asc" } }),
    prisma.assistantAttachment.findMany({ where: { conversationId: c.id }, orderBy: { createdAt: "asc" } }),
  ]);
  return {
    id: c.id,
    title: c.title,
    model: c.model,
    providerId: c.providerId,
    effort: c.effort,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    messages: transcriptForDisplay(conversationHistory(c)),
    actions: actions.map(publicAction),
    attachments: attachments.map(publicAttachment),
  };
}

export async function saveConversation(
  id: string,
  history: Anthropic.MessageParam[],
  extra: { title?: string; model?: string | null; providerId?: string | null; effort?: string | null } = {},
) {
  await prisma.assistantConversation.update({
    where: { id },
    data: { messages: JSON.stringify(history), ...extra },
  });
}

export async function deleteConversation(id: string) {
  await prisma.assistantConversation.delete({ where: { id } });
}

export async function createAction(
  conversationId: string,
  toolUseId: string,
  toolName: string,
  input: Record<string, unknown>,
  summary: ActionSummary,
) {
  return prisma.assistantAction.create({
    data: { conversationId, toolUseId, toolName, input: JSON.stringify(input), summary: JSON.stringify(summary) },
  });
}

/**
 * Atomically moves a pending action to "running" so a double click (or two tabs) can't
 * execute it twice. Returns the action, or null when it isn't pending in this conversation.
 */
export async function claimAction(conversationId: string, actionId: string) {
  const claimed = await prisma.assistantAction.updateMany({
    where: { id: actionId, conversationId, status: "pending" },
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

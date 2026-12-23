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
import { STALE_MS, isTurnAlive, sweepStaleTurn, type ConversationTurnInfo, type TurnRow, type TurnStore } from "./assistant-turns";
import { prismaTurnStore } from "./assistant-turns-store";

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

/**
 * Whether a chat may use the connected MCP servers: only one started on the Chat page. Results
 * land in the conversation, and a Slack thread or webhook run is read (or written) by others.
 */
export function chatMayUseConnectedServers(conversation: { source: string }): boolean {
  return conversation.source === "app";
}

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
    select: {
      id: true, title: true, model: true, source: true, createdAt: true, updatedAt: true,
      _count: { select: { actions: { where: { status: "pending", createdAt: { gte: expiryCutoff() } } } } },
      // A reply running now (background turns, src/lib/assistant-turns.ts): the list's spinner.
      turns: { where: { status: "running" }, select: { id: true, conversationId: true, heartbeatAt: true }, take: 1 },
    },
  });
  const now = Date.now();
  return rows.map((r: (typeof rows)[number]) => ({
    id: r.id,
    title: r.title,
    model: r.model,
    source: r.source,
    pendingActions: r._count.actions,
    running: r.turns.some((t: { id: string; conversationId: string; heartbeatAt: Date }) => isTurnAlive(t, now, STALE_MS)),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** The conversation if this caller may see it, else null (also when it doesn't exist). */
export async function findConversation(id: string, userId: string | null) {
  return prisma.assistantConversation.findFirst({ where: { id, ...conversationOwnerFilter(userId) } });
}

/**
 * The conversation's turn state for a client loading it: the running turn and where to
 * resume its events (after the seq the saved history already includes), or else the last
 * finished turn. Returns the conversation re-read after the running turn was looked up, so
 * its history and checkpoint are never older than the turn state (nothing is missed or shown
 * twice). A stale running turn is marked interrupted on the way.
 */
export async function conversationTurnState(
  c: AssistantConversation,
  store: TurnStore = prismaTurnStore,
): Promise<{ conversation: AssistantConversation; turns: ConversationTurnInfo }> {
  let running: TurnRow | null = await sweepStaleTurn(store, c.id);
  const fresh: AssistantConversation = (await prisma.assistantConversation.findUnique({ where: { id: c.id } })) ?? c;
  // A turn that started (and saved) after the first look is the running one.
  if (fresh.turnId && fresh.turnId !== running?.id) {
    const t = await store.find(fresh.turnId);
    if (t?.status === "running") running = t;
  }
  if (running) {
    return {
      conversation: fresh,
      turns: {
        activeTurn: { id: running.id, kind: running.kind, startedAt: running.startedAt.toISOString(), after: fresh.turnId === running.id ? fresh.turnSeq : 0 },
        lastTurn: null,
      },
    };
  }
  const last = await store.latest(c.id);
  return {
    conversation: fresh,
    turns: {
      activeTurn: null,
      lastTurn:
        last && last.status !== "running" && last.generation === fresh.generation
          ? { id: last.id, kind: last.kind, status: last.status, error: last.error, finishedAt: last.finishedAt?.toISOString() ?? null }
          : null,
    },
  };
}

/** Conversation + display transcript + actions + turn state (conversationTurnState()), for GET. */
export async function conversationDetail(conversation: AssistantConversation) {
  const { conversation: c, turns } = await conversationTurnState(conversation);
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
    activeTurn: turns.activeTurn,
    lastTurn: turns.lastTurn,
  };
}

/**
 * Saves the history of a turn that started in `generation` (with `turn`, the turn's id and
 * the seq of its last event the history includes). Throws
 * ConversationClearedError (and saves nothing) when the history was cleared since.
 */
export async function saveConversation(
  id: string,
  generation: number,
  history: Anthropic.MessageParam[],
  extra: { title?: string; model?: string | null; providerId?: string | null; effort?: string | null; turn?: { id: string; seq: number } } = {},
) {
  const { turn, ...fields } = extra;
  // The turn's checkpoint goes in the same write as the history, so a client that loads
  // the conversation mid-turn resumes the event stream exactly where this history ends.
  const saved = await prisma.assistantConversation.updateMany({
    where: { id, generation },
    data: { messages: JSON.stringify(history), ...fields, ...(turn && { turnId: turn.id, turnSeq: turn.seq }) },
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
    prisma.assistantTurnEvent.deleteMany({ where: { turn: { conversationId: id } } }),
    prisma.assistantTurn.deleteMany({ where: { conversationId: id } }),
    prisma.assistantConversation.deleteMany({ where: { id } }),
  ]);
}

/**
 * Empties a conversation: its history, every action (pending confirmations included), its
 * recorded turns and
 * every attachment row (the caller removes the files: deleteConversationFiles()), and
 * bumps the generation so whatever was still in flight can't write to it. The title goes
 * back to the default, so the next first message names it again. Null if it's gone.
 */
export async function clearConversationHistory(id: string) {
  const [, , , , , conversation] = await prisma.$transaction([
    prisma.assistantConversation.updateMany({
      where: { id },
      data: { messages: "[]", title: DEFAULT_CONVERSATION_TITLE, generation: { increment: 1 }, turnId: null, turnSeq: 0 },
    }),
    prisma.assistantAction.deleteMany({ where: { conversationId: id } }),
    prisma.assistantAttachment.deleteMany({ where: { conversationId: id } }),
    // The turns and their recorded events go too (a subscriber still attached sees it end).
    prisma.assistantTurnEvent.deleteMany({ where: { turn: { conversationId: id } } }),
    prisma.assistantTurn.deleteMany({ where: { conversationId: id } }),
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

/**
 * claimAction() for several actions of one conversation, in the order given: each is claimed
 * atomically on its own, and only the ones this call won come back (an action another tab, the
 * Inbox or Slack claimed first is left out). Empty when none could be claimed.
 */
export async function claimActions(conversationId: string, generation: number, actionIds: readonly string[]): Promise<AssistantAction[]> {
  const out: AssistantAction[] = [];
  for (const id of [...new Set(actionIds)]) {
    const a = await claimAction(conversationId, generation, id);
    if (a) out.push(a);
  }
  return out;
}

/** Hands claimed actions back (running → pending) when their decision turn couldn't start. */
export async function releaseActions(actionIds: readonly string[]): Promise<void> {
  if (!actionIds.length) return;
  await prisma.assistantAction.updateMany({ where: { id: { in: [...actionIds] }, status: "running", decidedAt: null }, data: { status: "pending" } });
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

/** A pending chat action as the Inbox lists it (a chat_action item, src/lib/inbox.ts). */
export interface PendingChatActionRow {
  id: string;
  toolName: string;
  input: unknown;
  summary: ActionSummary | null;
  createdAt: Date;
  conversation: { id: string; title: string; source: string };
}

/**
 * The caller's chat actions waiting for Approve / Reject — current generation, not expired —
 * newest first, with their conversation: the Inbox's chat_action items. Same rows as
 * loadChatApprovals(), so the Inbox, the nav badge and the chat agree.
 */
export async function loadPendingChatActions(userId: string | null, now: Date = new Date()): Promise<PendingChatActionRow[]> {
  const rows: (AssistantAction & { conversation: { id: string; title: string; source: string; generation: number } })[] = await prisma.assistantAction.findMany({
    where: { status: "pending", createdAt: { gte: expiryCutoff(now) }, conversation: conversationOwnerFilter(userId) },
    include: { conversation: { select: { id: true, title: true, source: true, generation: true } } },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  return rows
    .filter((r) => r.generation === r.conversation.generation)
    .map((r) => ({
      id: r.id,
      toolName: r.toolName,
      input: parseJson<unknown>(r.input, null),
      summary: parseJson<ActionSummary | null>(r.summary, null),
      createdAt: r.createdAt,
      conversation: { id: r.conversation.id, title: r.conversation.title, source: r.conversation.source },
    }));
}

/**
 * The caller's conversations with a reply running right now (heartbeat fresh), for the app
 * shell: it tells the user when one finishes while they're elsewhere in the app.
 */
export async function loadRunningChats(userId: string | null, now: number = Date.now()): Promise<{ id: string; title: string }[]> {
  const rows: { id: string; conversationId: string; heartbeatAt: Date; conversation: { title: string } }[] = await prisma.assistantTurn.findMany({
    where: { status: "running", conversation: conversationOwnerFilter(userId) },
    select: { id: true, conversationId: true, heartbeatAt: true, conversation: { select: { title: true } } },
    take: 20,
  });
  return rows.filter((r) => isTurnAlive(r, now, STALE_MS)).map((r) => ({ id: r.conversationId, title: r.conversation.title }));
}

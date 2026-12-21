// Chat history management (I/O half of assistant-history.ts): bulk-deleting a user's
// conversations and the per-user auto-delete setting. Every deletion is scoped to the
// caller's own conversations (conversationOwnerFilter()) and removes each conversation's
// messages (stored on the row), actions, attachment rows and attachment files.
import { prisma } from "./db";
import { conversationOwnerFilter } from "./assistant";
import { autoDeleteSettingKey, cutoffForDays, parseAutoDeleteSetting, type BulkDeleteScope } from "./assistant-history";
import { deleteConversationFiles } from "./assistant-attachments-store";
import { cancelAssistantTurn, isAssistantBusy } from "./assistant-runtime";

export interface DeleteConversationsOptions {
  /** Skip conversations with a reply running right now instead of cancelling it (auto-delete). */
  skipBusy?: boolean;
}

/**
 * Deletes the caller's conversations in `scope` ("before" = last active before that
 * moment) and returns their ids. A reply still running in one is cancelled first (or, with
 * `skipBusy`, the conversation is left alone).
 */
export async function deleteConversations(userId: string | null, scope: BulkDeleteScope, opts: DeleteConversationsOptions = {}): Promise<string[]> {
  const rows: { id: string }[] = await prisma.assistantConversation.findMany({
    where: { ...conversationOwnerFilter(userId), ...(scope.kind === "before" && { updatedAt: { lt: scope.before } }) },
    select: { id: true },
  });
  let ids = rows.map((r) => r.id);
  if (opts.skipBusy) ids = ids.filter((id) => !isAssistantBusy(id));
  else await Promise.all(ids.filter(isAssistantBusy).map((id) => cancelAssistantTurn(id, 5_000)));
  if (ids.length === 0) return [];
  // Children explicitly as well as by cascade, so nothing is left behind whatever the
  // database's foreign-key enforcement. The owner filter again guards the final delete.
  await prisma.$transaction([
    prisma.assistantAction.deleteMany({ where: { conversationId: { in: ids } } }),
    prisma.assistantAttachment.deleteMany({ where: { conversationId: { in: ids } } }),
    prisma.assistantTurnEvent.deleteMany({ where: { turn: { conversationId: { in: ids } } } }),
    prisma.assistantTurn.deleteMany({ where: { conversationId: { in: ids } } }),
    prisma.assistantConversation.deleteMany({ where: { id: { in: ids }, ...conversationOwnerFilter(userId) } }),
  ]);
  await Promise.all(ids.map((id) => deleteConversationFiles(id)));
  return ids;
}

/** The caller's auto-delete setting: days, or null for never. */
export async function getAutoDeleteDays(userId: string | null): Promise<number | null> {
  const row = await prisma.setting.findUnique({ where: { key: autoDeleteSettingKey(userId) } });
  return parseAutoDeleteSetting(row?.value);
}

export async function setAutoDeleteDays(userId: string | null, days: number | null): Promise<void> {
  const key = autoDeleteSettingKey(userId);
  if (days === null) await prisma.setting.deleteMany({ where: { key } });
  else await prisma.setting.upsert({ where: { key }, create: { key, value: String(days) }, update: { value: String(days) } });
}

/**
 * Applies the caller's auto-delete setting (when loading the chat list): removes their
 * conversations not active for that many days, leaving any with a reply running.
 * Returns the setting and the deleted ids.
 */
export async function applyAutoDelete(userId: string | null, now: Date = new Date()): Promise<{ autoDeleteDays: number | null; deleted: string[] }> {
  const autoDeleteDays = await getAutoDeleteDays(userId);
  if (autoDeleteDays === null) return { autoDeleteDays, deleted: [] };
  const deleted = await deleteConversations(userId, { kind: "before", before: cutoffForDays(autoDeleteDays, now) }, { skipBusy: true });
  return { autoDeleteDays, deleted };
}

// Pure: chat history management for the platform assistant (the Chat page's "Manage
// history" menu). Bulk deletion requests (all chats, or chats older than a cutoff), the
// per-user auto-delete setting and its key in the Setting table. I/O lives in
// assistant-history-store.ts. Unit-tested in assistant-history.test.ts.

/** The "Delete chats older than…" choices offered in the sidebar menu, in days. */
export const HISTORY_AGE_CHOICES = [7, 30, 90] as const;

/** The auto-delete choices: null = never (the default), else days. */
export const AUTO_DELETE_CHOICES: readonly (number | null)[] = [null, 7, 30, 90, 180, 365];

/** The longest age accepted for "older than" / auto-delete (about ten years). */
export const MAX_HISTORY_DAYS = 3650;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a bulk delete removes: every chat of the caller, or those not updated since `before`. */
export type BulkDeleteScope = { kind: "all" } | { kind: "before"; before: Date };

/** A whole number of days in 1..MAX_HISTORY_DAYS, else null. */
export function parseHistoryDays(raw: unknown): number | null {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_HISTORY_DAYS) return null;
  return n;
}

/** The moment a chat must have been last active before to count as "older than `days`". */
export function cutoffForDays(days: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * Reads a bulk delete request body: `{ all: true }`, `{ olderThanDays: n }` or
 * `{ before: "<ISO date>" }` (exactly one). An empty body is refused, so a stray request
 * can't wipe the history by accident.
 */
export function parseBulkDelete(body: unknown, now: Date = new Date()): { ok: true; scope: BulkDeleteScope } | { ok: false; error: string } {
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const given = ["all", "olderThanDays", "before"].filter((k) => input[k] !== undefined);
  if (given.length !== 1) {
    return { ok: false, error: "Send exactly one of 'all: true', 'olderThanDays' (days) or 'before' (an ISO date)." };
  }
  if (given[0] === "all") {
    if (input.all !== true) return { ok: false, error: "'all' must be true." };
    return { ok: true, scope: { kind: "all" } };
  }
  if (given[0] === "olderThanDays") {
    const days = parseHistoryDays(input.olderThanDays);
    if (days === null) return { ok: false, error: `'olderThanDays' must be a whole number from 1 to ${MAX_HISTORY_DAYS}.` };
    return { ok: true, scope: { kind: "before", before: cutoffForDays(days, now) } };
  }
  const before = typeof input.before === "string" ? new Date(input.before) : null;
  if (!before || Number.isNaN(before.getTime())) return { ok: false, error: "'before' must be an ISO date." };
  return { ok: true, scope: { kind: "before", before } };
}

/**
 * The Setting key holding a user's auto-delete choice. Chats belong to an account (or,
 * while sign-in is off, to signed-out callers), so the setting does too.
 */
export function autoDeleteSettingKey(userId: string | null): string {
  return userId ? `chat_auto_delete_days:${userId}` : "chat_auto_delete_days";
}

/** The stored auto-delete value: days, or null for never (missing, "never", "0" or junk). */
export function parseAutoDeleteSetting(value: string | null | undefined): number | null {
  if (!value || value === "never") return null;
  return parseHistoryDays(value);
}

/**
 * Reads `{ autoDeleteDays }` from a request: null / "never" / 0 turn it off, else a
 * number of days. `undefined` result = invalid.
 */
export function parseAutoDeleteInput(raw: unknown): number | null | undefined {
  if (raw === null || raw === "never" || raw === 0 || raw === "0") return null;
  return parseHistoryDays(raw) ?? undefined;
}

/** "7 days", "1 day", "never". */
export function describeDays(days: number | null): string {
  if (days === null) return "never";
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * The sidebar after a deletion: the list without the deleted conversations, and whether
 * the open one went with them (the page then switches to a new chat).
 */
export function afterDeletion<T extends { id: string }>(
  conversations: T[],
  deletedIds: readonly string[],
  activeId: string | null,
): { conversations: T[]; activeDeleted: boolean } {
  const gone = new Set(deletedIds);
  return { conversations: conversations.filter((c) => !gone.has(c.id)), activeDeleted: activeId !== null && gone.has(activeId) };
}

/** The listed conversations a "Delete chats older than `days`" would remove (last active before the cutoff). */
export function conversationsOlderThan<T extends { updatedAt: string }>(conversations: T[], days: number, now: Date = new Date()): T[] {
  const cutoff = cutoffForDays(days, now).getTime();
  return conversations.filter((c) => new Date(c.updatedAt).getTime() < cutoff);
}

/** The confirmation shown before a bulk delete (`matching`: how many listed chats it covers). */
export function bulkDeleteConfirmation(
  scope: { kind: "all" } | { kind: "olderThan"; days: number },
  matching: number,
): { title: string; description: string; confirmLabel: string } {
  const tail = "Their messages, pending approvals and attached files are removed too. Tasks they created are kept. This can't be undone.";
  if (scope.kind === "all") {
    return { title: "Delete all chats?", description: `Every chat in your history will be deleted. ${tail}`, confirmLabel: "Delete all" };
  }
  const what = matching === 1 ? "1 chat" : `${matching} chats`;
  return {
    title: `Delete chats older than ${describeDays(scope.days)}?`,
    description: `Chats you haven't used in the last ${describeDays(scope.days)} (${what}) will be deleted. ${tail}`,
    confirmLabel: "Delete",
  };
}

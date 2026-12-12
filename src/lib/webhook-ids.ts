/**
 * Webhook trigger URLs and ownership (pure; the routes under src/app/api/webhooks do the I/O).
 *
 * Every webhook is triggered at /api/webhooks/receive/<publicId>, where publicId is a random
 * UUID v4 generated here — never chosen by the user, so the URL can't be guessed. Webhooks
 * created before UUIDs keep their old slug in `legacySlug`; the receiver still accepts it
 * (with a Deprecation header) until the owner retires the old URL on the Webhooks page.
 *
 * Each webhook belongs to the account that created it (`createdByUserId`): only that account
 * sees and manages it, and the tasks it creates are owned by — and clone with the SSH keys
 * of — that account. Webhooks with no owner (created while signed out, or before owners
 * existed) are visible to everyone and adopted by the first signed-in account that edits them.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The old slug field held slugify() output or any user-typed value, so anything non-empty
// may match; the length bound just keeps junk path segments away from the DB.
const LEGACY_SLUG_MAX = 200;

/** A random UUID v4 (Web Crypto, so this module is also safe to import from client components). */
export function newWebhookPublicId(): string {
  return globalThis.crypto.randomUUID();
}

export function isWebhookPublicId(value: string): boolean {
  return UUID_RE.test(value);
}

/** The DB lookup for an incoming /api/webhooks/receive/<key>, or null when the key can't match. */
export function webhookLookup(
  key: string,
): { publicId: string } | { legacySlug: string } | null {
  if (isWebhookPublicId(key)) return { publicId: key.toLowerCase() };
  if (key.length > 0 && key.length <= LEGACY_SLUG_MAX) return { legacySlug: key };
  return null;
}

export function webhookTriggerPath(publicId: string): string {
  return `/api/webhooks/receive/${encodeURIComponent(publicId)}`;
}

/** Prisma `where` for the webhooks the given account (null = signed out) may see and manage. */
export function webhookOwnerFilter(userId: string | null): {
  OR: Array<{ createdByUserId: string | null }>;
} {
  return userId
    ? { OR: [{ createdByUserId: userId }, { createdByUserId: null }] }
    : { OR: [{ createdByUserId: null }] };
}

export function canManageWebhook(ownerId: string | null, userId: string | null): boolean {
  return ownerId === null || ownerId === userId;
}

// Webhook management shared by the session routes (/api/webhooks, the Webhooks page) and the
// public API (/api/v1/webhooks). Ownership: an account sees and manages its own webhooks
// plus unowned ones (src/lib/webhook-ids.ts). The secret is write-only.
import { prisma } from "@/lib/db";
import { normalizeWebhookMode } from "@/lib/pr-webhook";
import { canManageWebhook, newWebhookPublicId, webhookOwnerFilter, webhookTriggerPath } from "@/lib/webhook-ids";
import { assistantWriteToolNames } from "@/lib/assistant-tools";
import { MAX_BULK_TASKS } from "@/lib/assistant";
import {
  DEFAULT_MAX_TASKS_PER_EVENT,
  DEFAULT_RATE_LIMIT_PER_HOUR,
  DEFAULT_WEBHOOK_ALLOWED_ACTIONS,
  DESTRUCTIVE_WEBHOOK_ACTIONS,
  MAX_RATE_LIMIT_PER_HOUR,
  normalizeAllowedActions,
  parseAllowedActions,
} from "@/lib/webhook-assistant";
import type { Webhook, WebhookEvent } from "@/generated/prisma/client";

export type WebhookResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

const MAX_INSTRUCTIONS_CHARS = 10_000;

function fail(status: number, message: string): { ok: false; status: number; message: string } {
  return { ok: false, status, message };
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** API shape: the secret is never returned; the allowlist is an array (null = the defaults). */
export function publicWebhook(w: Webhook, origin?: string) {
  return {
    ...w,
    secretToken: "***",
    triggerPath: webhookTriggerPath(w.publicId),
    ...(origin && { triggerUrl: `${origin}${webhookTriggerPath(w.publicId)}` }),
    allowedActions: w.allowedActions === null ? null : parseAllowedActions(w.allowedActions),
    effectiveAllowedActions: parseAllowedActions(w.allowedActions),
  };
}

export function publicWebhookEvent(e: WebhookEvent) {
  return {
    ...e,
    payload: parseJson<unknown>(e.payload, null),
    log: parseJson<unknown[]>(e.log, []),
    taskIds: parseJson<string[]>(e.taskIds, e.taskId ? [e.taskId] : []),
  };
}

/** The guardrail options the UI and docs offer. */
export function webhookActionOptions() {
  return {
    actions: assistantWriteToolNames(),
    defaults: [...DEFAULT_WEBHOOK_ALLOWED_ACTIONS],
    destructive: [...DESTRUCTIVE_WEBHOOK_ACTIONS],
    defaultMaxTasksPerEvent: DEFAULT_MAX_TASKS_PER_EVENT,
    defaultRateLimitPerHour: DEFAULT_RATE_LIMIT_PER_HOUR,
  };
}

function intField(body: Record<string, unknown>, key: string, min: number, max: number): WebhookResult<number | undefined> {
  const v = body[key];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return fail(400, `'${key}' must be a whole number from ${min} to ${max}.`);
  return { ok: true, value: v };
}

/** The assistant-mode fields of a create/update body, validated. Only keys present in the body are returned. */
type AssistantFields = Partial<Pick<Webhook, "assistantInstructions" | "runAsUserId" | "allowedActions" | "maxTasksPerEvent" | "rateLimitPerHour">>;

async function assistantFields(body: Record<string, unknown>): Promise<WebhookResult<AssistantFields>> {
  const data: AssistantFields = {};
  if (body.assistantInstructions !== undefined) {
    const v = body.assistantInstructions;
    if (v !== null && typeof v !== "string") return fail(400, "'assistantInstructions' must be a string or null.");
    if (typeof v === "string" && v.length > MAX_INSTRUCTIONS_CHARS) return fail(400, `'assistantInstructions' is limited to ${MAX_INSTRUCTIONS_CHARS} characters.`);
    data.assistantInstructions = typeof v === "string" && v.trim() ? v : null;
  }
  if (body.runAsUserId !== undefined) {
    const v = body.runAsUserId;
    if (v !== null && (typeof v !== "string" || !v)) return fail(400, "'runAsUserId' must be a user id, or null for the webhook's owner.");
    if (typeof v === "string" && !(await prisma.user.findUnique({ where: { id: v }, select: { id: true } }))) {
      return fail(400, `No user with id '${v}'.`);
    }
    data.runAsUserId = v;
  }
  if (body.allowedActions !== undefined) {
    const r = normalizeAllowedActions(body.allowedActions, assistantWriteToolNames());
    if (!r.ok) return fail(400, r.message);
    data.allowedActions = r.value;
  }
  const maxTasks = intField(body, "maxTasksPerEvent", 0, MAX_BULK_TASKS);
  if (!maxTasks.ok) return maxTasks;
  if (maxTasks.value !== undefined) data.maxTasksPerEvent = maxTasks.value;
  const rate = intField(body, "rateLimitPerHour", 1, MAX_RATE_LIMIT_PER_HOUR);
  if (!rate.ok) return rate;
  if (rate.value !== undefined) data.rateLimitPerHour = rate.value;
  return { ok: true, value: data };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function strOrNull(v: unknown): string | null | undefined {
  return v === null ? null : typeof v === "string" ? v : undefined;
}

export async function listWebhooks(userId: string | null): Promise<Webhook[]> {
  return prisma.webhook.findMany({ where: webhookOwnerFilter(userId), orderBy: { createdAt: "asc" } });
}

/** The webhook if the given account may manage it; null when it doesn't exist or isn't theirs. */
export async function findManageableWebhook(id: string, userId: string | null): Promise<Webhook | null> {
  const webhook = await prisma.webhook.findUnique({ where: { id } });
  if (!webhook || !canManageWebhook(webhook.createdByUserId, userId)) return null;
  return webhook;
}

export async function createWebhook(body: Record<string, unknown>, userId: string | null): Promise<WebhookResult<Webhook>> {
  const mode = normalizeWebhookMode(body.mode);
  const name = str(body.name)?.trim();
  const secretToken = str(body.secretToken)?.trim();
  const taskTitle = str(body.taskTitle);
  const taskDescription = str(body.taskDescription);
  // A pull request review webhook builds its title and description from the PR when left
  // blank; an assistant webhook has no templates.
  if (!name || !secretToken || (mode === "task" && (!taskTitle || !taskDescription))) {
    return fail(400, mode === "task" ? "name, secretToken, taskTitle, and taskDescription are required" : "name and secretToken are required");
  }
  const extra = await assistantFields(body);
  if (!extra.ok) return extra;
  const webhook = await prisma.webhook.create({
    data: {
      name,
      // The trigger URL is always a generated UUID; a "slug" in the body is ignored.
      publicId: newWebhookPublicId(),
      secretToken,
      secretHeader: str(body.secretHeader) ?? "X-Webhook-Secret",
      taskTitle: taskTitle ?? "",
      taskDescription: taskDescription ?? "",
      taskContext: strOrNull(body.taskContext) ?? null,
      repoUrl: strOrNull(body.repoUrl) ?? null,
      repoAlias: strOrNull(body.repoAlias) ?? null,
      repoBranch: strOrNull(body.repoBranch) ?? null,
      mode,
      reviewOnUpdate: body.reviewOnUpdate !== false,
      // The owner: only it manages the webhook, and its tasks clone with this account's SSH keys.
      createdByUserId: userId,
      isEnabled: body.isEnabled !== false,
      ...extra.value,
    },
  });
  return { ok: true, value: webhook };
}

export async function updateWebhook(id: string, body: Record<string, unknown>, userId: string | null): Promise<WebhookResult<Webhook>> {
  const existing = await findManageableWebhook(id, userId);
  if (!existing) return fail(404, "Not found");
  const extra = await assistantFields(body);
  if (!extra.ok) return extra;
  // Template fields are stored as given (strings, or null where the column allows it).
  const b = body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const updated = await prisma.webhook.update({
    where: { id },
    data: {
      ...(b.name !== undefined && { name: b.name }),
      ...(typeof body.secretToken === "string" && body.secretToken.trim() && { secretToken: body.secretToken.trim() }),
      ...(b.secretHeader !== undefined && { secretHeader: b.secretHeader }),
      ...(b.taskTitle !== undefined && { taskTitle: b.taskTitle }),
      ...(b.taskDescription !== undefined && { taskDescription: b.taskDescription }),
      ...(b.taskContext !== undefined && { taskContext: b.taskContext }),
      ...(b.repoUrl !== undefined && { repoUrl: b.repoUrl }),
      ...(b.repoAlias !== undefined && { repoAlias: b.repoAlias }),
      ...(b.repoBranch !== undefined && { repoBranch: b.repoBranch }),
      ...(body.mode !== undefined && { mode: normalizeWebhookMode(body.mode) }),
      ...(typeof body.reviewOnUpdate === "boolean" && { reviewOnUpdate: body.reviewOnUpdate }),
      // Stops accepting the pre-UUID slug URL (see the webhook_uuid_owner migration).
      ...(body.retireLegacySlug === true && { legacySlug: null }),
      // A new trigger URL, e.g. after the old one leaked; the old one stops working at once.
      ...(body.regeneratePublicId === true && { publicId: newWebhookPublicId() }),
      // An unowned webhook is adopted by whoever edits it next.
      ...(!existing.createdByUserId && !!userId && { createdByUserId: userId }),
      ...(typeof body.isEnabled === "boolean" && { isEnabled: body.isEnabled }),
      ...extra.value,
    },
  });
  return { ok: true, value: updated };
}

export async function deleteWebhook(id: string, userId: string | null): Promise<WebhookResult<{ id: string }>> {
  if (!(await findManageableWebhook(id, userId))) return fail(404, "Not found");
  await prisma.webhook.delete({ where: { id } });
  return { ok: true, value: { id } };
}

export async function listWebhookEvents(id: string, userId: string | null, limit = 50): Promise<WebhookResult<WebhookEvent[]>> {
  if (!(await findManageableWebhook(id, userId))) return fail(404, "Not found");
  const events = await prisma.webhookEvent.findMany({ where: { webhookId: id }, orderBy: { createdAt: "desc" }, take: Math.min(Math.max(limit, 1), 200) });
  return { ok: true, value: events };
}

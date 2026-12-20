// Assistant-mode webhooks: I/O half (see src/lib/webhook-assistant.ts for the design).
//
// acceptAssistantDelivery() is the receiver's part (POST /api/webhooks/receive/<id>): it
// checks the signature, deduplicates retried deliveries by their delivery id header,
// applies the webhook's rate limit, records a WebhookEvent, creates the conversation
// (source "webhook", owned by the run-as account) and answers 202 straight away while
// runWebhookDelivery() runs it in the background.
//
// runWebhookDelivery() is a non-interactive chat: the existing runAssistantTurn() with the
// payload as the user message, then — in place of a person clicking Approve — every pending
// action is approved through the existing decideAssistantAction(), round after round, until
// nothing is pending. The guardrails (allowlist, task cap) are checked by the assistant's
// own tool layer through AssistantToolContext.reviewWrite before anything runs or is queued.
import { prisma } from "./db";
import { decideAssistantAction, runAssistantTurn, type AssistantModel } from "./assistant-runtime";
import { createConversation } from "./assistant-store";
import { resolveAssistantModel, traceAssistant, type ResolvedAssistantModel } from "./assistant-http";
import type { AssistantToolContext } from "./assistant-tools";
import type { ActionSummary } from "./assistant";
import { getEnabledPlugins } from "./workload-settings";
import type { ChatTurnTelemetry } from "./chat-telemetry";
import {
  MAX_AUTO_APPROVAL_ROUNDS,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMITED_STATUSES,
  WebhookRunGuard,
  WebhookRunLog,
  buildWebhookPrompt,
  ignoredEventReason,
  rateLimitAllows,
  sanitizeHeaders,
  sanitizePayload,
  verifyAssistantSignature,
  webhookConversationTitle,
  webhookDeliveryId,
  webhookEventType,
  webhookPolicy,
  webhookTaskLabels,
  type Headers,
} from "./webhook-assistant";
import type { Webhook } from "@/generated/prisma/client";

/** What the receiver answers. */
export interface DeliveryResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface AssistantDeliveryOptions {
  /** This deployment's origin, for links in the response and tool results. */
  origin: string;
  /** Runs the conversation; the default starts it in the background (not awaited). Tests await it. */
  background?: (run: () => Promise<void>) => void;
  /** A model to use instead of resolveAssistantModel() (tests script one). */
  model?: AssistantModel;
  now?: () => Date;
}

/** The account the conversation runs as. */
export function webhookRunAsUserId(webhook: Pick<Webhook, "runAsUserId" | "createdByUserId">): string | null {
  return webhook.runAsUserId ?? webhook.createdByUserId ?? null;
}

function defaultBackground(run: () => Promise<void>) {
  void run().catch((err) => console.error("[webhook] assistant run failed", err));
}

function isUniqueViolation(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === "P2002";
}

async function logEvent(webhookId: string, data: { status: string; errorMessage?: string; dedupeKey?: string | null; eventType?: string | null }) {
  try {
    await prisma.webhookEvent.create({ data: { webhookId, status: data.status, errorMessage: data.errorMessage ?? null, dedupeKey: data.dedupeKey ?? null, eventType: data.eventType ?? null } });
  } catch {
    // event logging must never prevent a response
  }
}

function duplicateResponse(existing: { id: string; conversationId: string | null; status: string }, origin: string): DeliveryResponse {
  return {
    status: 200,
    body: {
      duplicate: true,
      eventId: existing.id,
      conversationId: existing.conversationId,
      status: existing.status,
      ...(existing.conversationId && { conversationUrl: `${origin}/chat?c=${existing.conversationId}` }),
    },
  };
}

/** The "accepted" event, or the existing one when a copy of this delivery got there first. */
async function recordAcceptedEvent(
  webhookId: string,
  data: { deliveryKey: string | null; eventType: string | null; payload: string },
): Promise<{ ok: true; event: { id: string } } | { ok: false; existing: { id: string; conversationId: string | null; status: string } }> {
  try {
    const event = await prisma.webhookEvent.create({ data: { webhookId, status: "accepted", dedupeKey: data.deliveryKey, ...data } });
    return { ok: true, event };
  } catch (err) {
    if (data.deliveryKey && isUniqueViolation(err)) {
      const existing = await prisma.webhookEvent.findUnique({ where: { webhookId_deliveryKey: { webhookId, deliveryKey: data.deliveryKey } } });
      if (existing) return { ok: false, existing };
    }
    throw err;
  }
}

/** The receiver's half: verify, deduplicate, rate-limit, record, start the run, answer 202. */
export async function acceptAssistantDelivery(
  webhook: Webhook,
  request: { headers: Headers; rawBody: string },
  opts: AssistantDeliveryOptions,
): Promise<DeliveryResponse> {
  const { headers, rawBody } = request;
  const now = opts.now ?? (() => new Date());

  const signature = verifyAssistantSignature({ headers, rawBody, secret: webhook.secretToken });
  if (!signature.ok) {
    await logEvent(webhook.id, { status: "unauthorized", errorMessage: signature.reason });
    return { status: 401, body: { error: "Unauthorized", reason: signature.reason } };
  }

  let parsed: unknown = null;
  try {
    parsed = rawBody.trim() ? JSON.parse(rawBody) : {};
  } catch {
    // non-JSON bodies are passed on as text
  }
  const eventType = webhookEventType(headers, parsed);
  const ignored = ignoredEventReason(headers);
  if (ignored) {
    await logEvent(webhook.id, { status: "ignored", errorMessage: ignored, eventType });
    return { status: 200, body: { ignored: true, reason: ignored } };
  }

  const deliveryId = webhookDeliveryId(headers);
  if (deliveryId) {
    const existing = await prisma.webhookEvent.findUnique({ where: { webhookId_deliveryKey: { webhookId: webhook.id, deliveryKey: deliveryId } } });
    if (existing) {
      await logEvent(webhook.id, { status: "duplicate", dedupeKey: deliveryId, eventType, errorMessage: `Retry of event ${existing.id}; not run again.` });
      return duplicateResponse(existing, opts.origin);
    }
  }

  const since = new Date(now().getTime() - RATE_LIMIT_WINDOW_MS);
  const started = await prisma.webhookEvent.count({
    where: { webhookId: webhook.id, createdAt: { gte: since }, status: { in: [...RATE_LIMITED_STATUSES] } },
  });
  if (!rateLimitAllows(started, webhook.rateLimitPerHour)) {
    const reason = `Rate limit: this webhook accepts ${webhook.rateLimitPerHour} deliveries per hour.`;
    await logEvent(webhook.id, { status: "rate_limited", dedupeKey: deliveryId, eventType, errorMessage: reason });
    return { status: 429, body: { error: reason }, headers: { "Retry-After": "600" } };
  }

  const payload = sanitizePayload(rawBody);
  const safeHeaders = sanitizeHeaders(headers);
  const recorded = await recordAcceptedEvent(webhook.id, {
    deliveryKey: deliveryId,
    eventType,
    payload: JSON.stringify({ headers: safeHeaders, body: payload.text, truncated: payload.truncated }),
  });
  // Two copies of the same delivery at once: the other one won.
  if (!recorded.ok) return duplicateResponse(recorded.existing, opts.origin);
  const event = recorded.event;

  const userId = webhookRunAsUserId(webhook);
  const conversation = await createConversation(userId, webhookConversationTitle(webhook.name, eventType), "webhook");
  await prisma.webhookEvent.update({ where: { id: event.id }, data: { conversationId: conversation.id } });

  const prompt = buildWebhookPrompt({
    webhookName: webhook.name,
    instructions: webhook.assistantInstructions,
    eventType,
    deliveryId,
    headers: safeHeaders,
    payload,
    policy: webhookPolicy(webhook),
  });
  (opts.background ?? defaultBackground)(() => runWebhookDelivery(event.id, prompt, opts));

  return {
    status: 202,
    body: {
      accepted: true,
      eventId: event.id,
      conversationId: conversation.id,
      conversationUrl: `${opts.origin}/chat?c=${conversation.id}`,
    },
  };
}

async function finishEvent(eventId: string, log: WebhookRunLog, status: "success" | "error", errorMessage?: string) {
  const taskIds = [...log.createdTaskIds];
  await prisma.webhookEvent.update({
    where: { id: eventId },
    data: {
      status,
      errorMessage: errorMessage?.slice(0, 2_000) ?? null,
      log: JSON.stringify(log.entries),
      taskIds: JSON.stringify(taskIds),
      taskId: taskIds[0] ?? null,
      finishedAt: new Date(),
    },
  });
}

/** Marks every task the run created as coming from this webhook (labels "webhook" and "webhook:<name>"). */
async function labelTasks(taskIds: Iterable<string>, webhookName: string) {
  for (const id of taskIds) {
    try {
      const task = await prisma.task.findUnique({ where: { id }, select: { labels: true } });
      if (task) await prisma.task.update({ where: { id }, data: { labels: webhookTaskLabels(task.labels, webhookName) } });
    } catch (err) {
      console.error(`[webhook] couldn't label task ${id}`, err);
    }
  }
}

/**
 * Runs one accepted delivery: the assistant's turn on the prompt, then auto-approval of
 * whatever it queued for confirmation, through the assistant's own decision flow.
 */
export async function runWebhookDelivery(eventId: string, prompt: string, opts: Pick<AssistantDeliveryOptions, "origin" | "model">): Promise<void> {
  const event = await prisma.webhookEvent.findUnique({ where: { id: eventId }, include: { webhook: true } });
  if (!event?.conversationId) return;
  const { webhook } = event;
  const conversationId = event.conversationId;
  const log = new WebhookRunLog();
  await prisma.webhookEvent.update({ where: { id: eventId }, data: { status: "running" } });

  try {
    let resolved: ResolvedAssistantModel | null = null;
    let model: AssistantModel;
    if (opts.model) {
      model = opts.model;
    } else {
      const r = await resolveAssistantModel();
      if (!r.ok) {
        log.error(r.message);
        await finishEvent(eventId, log, "error", r.message);
        return;
      }
      resolved = r.value;
      model = r.value.model;
    }
    const providerId = resolved?.provider.id ?? null;
    const userId = webhookRunAsUserId(webhook);
    const guard = new WebhookRunGuard(webhookPolicy(webhook), webhook.name);
    const ctx: AssistantToolContext = {
      userId,
      origin: opts.origin,
      enabledPlugins: await getEnabledPlugins(prisma),
      reviewWrite: (call) => guard.review(call),
    };
    // Usage tracking like any chat turn (skipped for a scripted test model).
    const traced = (kind: "message" | "decision", fn: (telemetry?: ChatTurnTelemetry) => Promise<void>) =>
      resolved ? traceAssistant({ resolved, conversationId, userId, kind }, fn) : fn(undefined);
    const load = async () => {
      const c = await prisma.assistantConversation.findUnique({ where: { id: conversationId } });
      if (!c) throw new Error("The webhook's conversation was deleted.");
      return c;
    };

    const conversation = await load();
    await traced("message", (telemetry) => runAssistantTurn({ conversation, text: prompt, model, ctx, emit: log.emit, providerId, telemetry }));

    for (let round = 0; round < MAX_AUTO_APPROVAL_ROUNDS; round++) {
      const current = await load();
      const pending = await prisma.assistantAction.findMany({
        where: { conversationId, status: "pending", generation: current.generation },
        orderBy: { createdAt: "asc" },
      });
      if (!pending.length) break;
      for (const action of pending) {
        const summary = JSON.parse(action.summary) as ActionSummary;
        log.autoApproved({ id: action.id, toolName: action.toolName, title: summary.title });
        await prisma.assistantAction.update({ where: { id: action.id }, data: { autoApproved: true } });
        // Each decision appends to the history, so it runs on the conversation as it is now.
        const fresh = await load();
        await traced("decision", (telemetry) =>
          decideAssistantAction({ conversation: fresh, actionId: action.id, decision: "approve", model, ctx, emit: log.emit, providerId, telemetry }),
        );
      }
    }
    const left = await prisma.assistantAction.findMany({ where: { conversationId, status: "pending" } });
    for (const a of left) log.leftPending({ id: a.id, toolName: a.toolName }, `Still pending after ${MAX_AUTO_APPROVAL_ROUNDS} rounds of auto-approval; decide it on the Chat page.`);

    await labelTasks(log.createdTaskIds, webhook.name);
    await finishEvent(eventId, log, log.errors.length ? "error" : "success", log.errors[0]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(message);
    await labelTasks(log.createdTaskIds, webhook.name).catch(() => {});
    await finishEvent(eventId, log, "error", message).catch((e) => console.error("[webhook] couldn't record the run", e));
  }
}

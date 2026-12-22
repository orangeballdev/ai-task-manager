// The Slack bot: Slack messages are answered by the platform assistant — the same engine,
// system prompt, tools and Approve/Reject flow as the Chat page (src/lib/assistant-runtime.ts).
// A Slack thread is one assistant conversation (SlackThread → AssistantConversation with
// source "slack"), so it also shows on the Chat page of the account it runs as.
//
// This file is the I/O: Bolt listeners, Slack Web API calls, the DB rows and the model. The
// flow lives in src/lib/slack-assistant-bridge.ts and the pure rules (which events, who may
// act, mrkdwn, Block Kit) in src/lib/slack-assistant.ts — both unit-tested. See
// src/integrations/CLAUDE.md.
import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { prisma } from "../lib/db";
import { DEFAULT_APP_HOST } from "../lib/app-host";
import { hasOpenFlag, runFlagNotice } from "../lib/run-flags";
import { openRunFlagForTask } from "../lib/run-flags-store";
import { AUTH_REQUIRED_SETTING_KEY, normalizeEmail, parseAuthRequired } from "../lib/auth/policy";
import { getEnabledPlugins } from "../lib/workload-settings";
import { resolveAssistantModel, traceAssistant } from "../lib/assistant-http";
import { decideAssistantAction, isAssistantBusy, runAssistantTurn } from "../lib/assistant-runtime";
import { createConversation, findAction, publicAction } from "../lib/assistant-store";
import type { AssistantToolContext } from "../lib/assistant-tools";
import type { AssistantConversation } from "@/generated/prisma/client";
import {
  APPROVE_ACTION_ID,
  REJECT_ACTION_ID,
  RecentKeys,
  appBaseUrl,
  chooseAppUser,
  escapeMrkdwn,
  parseIncoming,
  parseSlackConfig,
  type AppUserChoice,
  type SlackAssistantConfig,
  type SlackMessageEvent,
} from "../lib/slack-assistant";
import { handleDecision, handleMessage, type BridgeDeps, type SlackPoster, type ThreadRow } from "../lib/slack-assistant-bridge";

const log = (msg: string, err?: unknown) => console.error(msg, err instanceof Error ? err.message : (err ?? ""));

async function settingValue(key: string): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value ?? null;
}

async function getAppUrl(): Promise<string> {
  return appBaseUrl((await settingValue("app_host")) || DEFAULT_APP_HOST);
}

async function getSlackConfig(): Promise<SlackAssistantConfig> {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: "slack" } });
    return parseSlackConfig(integration?.config ?? null);
  } catch (err) {
    log("[slack] Failed to read integration config:", err);
    return parseSlackConfig(null);
  }
}

// Slack profile emails change rarely; a short cache saves a users.info call per message.
const EMAIL_TTL_MS = 10 * 60 * 1000;
const emailCache = new Map<string, { email: string | null; expiresAt: number }>();

async function slackUserEmail(client: WebClient, slackUserId: string): Promise<string | null> {
  const cached = emailCache.get(slackUserId);
  if (cached && cached.expiresAt > Date.now()) return cached.email;
  let email: string | null = null;
  try {
    const res = await client.users.info({ user: slackUserId });
    const raw = res.user?.profile?.email;
    email = raw ? normalizeEmail(raw) : null;
  } catch (err) {
    // missing_scope (users:read / users:read.email) or a transient error: treated as unknown.
    log(`[slack] users.info failed for ${slackUserId}:`, err);
  }
  emailCache.set(slackUserId, { email, expiresAt: Date.now() + EMAIL_TTL_MS });
  return email;
}

async function userIdByEmail(email: string | null | undefined): Promise<string | null> {
  if (!email) return null;
  const user = await prisma.user.findUnique({ where: { email: normalizeEmail(email) }, select: { id: true } });
  return user?.id ?? null;
}

async function resolveSlackUser(client: WebClient, slackUserId: string): Promise<AppUserChoice> {
  const authRequired = parseAuthRequired(await settingValue(AUTH_REQUIRED_SETTING_KEY));
  if (!authRequired) return chooseAppUser({ authRequired, email: null, emailUserId: null, defaultUserId: null });
  const [email, config] = await Promise.all([slackUserEmail(client, slackUserId), getSlackConfig()]);
  const [emailUserId, defaultUserId] = await Promise.all([userIdByEmail(email), userIdByEmail(config.defaultUserEmail)]);
  return chooseAppUser({ authRequired, email, emailUserId, defaultUserId });
}

async function toolContext(userId: string | null): Promise<AssistantToolContext> {
  // Links in tool results (download URLs) point at the app, not at this process.
  return { userId, origin: await getAppUrl(), enabledPlugins: await getEnabledPlugins(prisma) };
}

function slackPoster(client: WebClient): SlackPoster {
  return {
    async post(channel, threadTs, m) {
      const res = await client.chat.postMessage({ channel, thread_ts: threadTs, text: m.text, blocks: m.blocks, unfurl_links: false });
      return (res.ts as string | undefined) ?? null;
    },
    async update(channel, ts, m) {
      await client.chat.update({ channel, ts, text: m.text, blocks: m.blocks });
    },
    async ephemeral(channel, user, threadTs, text) {
      await client.chat.postEphemeral({ channel, user, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
    },
    async react(channel, ts, name) {
      await client.reactions.add({ channel, timestamp: ts, name });
    },
    async unreact(channel, ts, name) {
      await client.reactions.remove({ channel, timestamp: ts, name });
    },
  };
}

function threadRow(r: ThreadRow): ThreadRow {
  return { id: r.id, channelId: r.channelId, threadTs: r.threadTs, conversationId: r.conversationId, slackUserId: r.slackUserId, appUserId: r.appUserId ?? null };
}

/** The real dependencies of the Slack ↔ assistant flow (src/lib/slack-assistant-bridge.ts). */
export function slackBridgeDeps(client: WebClient): BridgeDeps<AssistantConversation> {
  return {
    slack: slackPoster(client),
    config: getSlackConfig,
    appUrl: getAppUrl,
    resolveUser: (slackUserId) => resolveSlackUser(client, slackUserId),
    async findThread(channelId, threadTs) {
      const r = await prisma.slackThread.findUnique({ where: { channelId_threadTs: { channelId, threadTs } } });
      return r ? threadRow(r) : null;
    },
    async findThreadByConversation(conversationId) {
      const r = await prisma.slackThread.findFirst({ where: { conversationId } });
      return r ? threadRow(r) : null;
    },
    async startConversation(t) {
      const conversation = await createConversation(t.appUserId, undefined, "slack");
      const r = await prisma.slackThread.upsert({
        where: { channelId_threadTs: { channelId: t.channelId, threadTs: t.threadTs } },
        create: { ...t, conversationId: conversation.id },
        update: { conversationId: conversation.id },
      });
      return threadRow(r);
    },
    loadConversation: (id) => prisma.assistantConversation.findUnique({ where: { id } }),
    isBusy: isAssistantBusy,
    async runTurn(conversation, text, emit) {
      const config = await getSlackConfig();
      // The conversation's own provider/model once it has one; Settings → Integrations → Slack's
      // pick for its first turn. resolveAssistantModel() skips a disabled or rate-limited pin.
      const resolved = await resolveAssistantModel(
        conversation.providerId ?? config.aiProviderId ?? null,
        conversation.model ?? config.model ?? null,
        conversation.effort,
      );
      if (!resolved.ok) throw new Error(resolved.message);
      const userId = conversation.createdByUserId;
      const ctx = await toolContext(userId);
      await traceAssistant({ resolved: resolved.value, conversationId: conversation.id, userId, kind: "message" }, (telemetry) =>
        runAssistantTurn({ conversation, text, model: resolved.value.model, ctx, emit, providerId: resolved.value.provider.id, telemetry }),
      );
    },
    async decide(conversation, actionId, decision, emit) {
      // As on the Chat page: the decision goes through even when no model is available (no reply then).
      const resolved = await resolveAssistantModel(conversation.providerId, conversation.model, conversation.effort);
      const model = resolved.ok ? resolved.value : null;
      const userId = conversation.createdByUserId;
      const ctx = await toolContext(userId);
      await traceAssistant({ resolved: model, conversationId: conversation.id, userId, kind: "decision" }, (telemetry) =>
        decideAssistantAction({ conversation, actionId, decision, model: model?.model ?? null, ctx, emit, providerId: model?.provider.id ?? conversation.providerId, telemetry }),
      );
    },
    async findAction(conversationId, actionId) {
      const a = await findAction(conversationId, actionId);
      return a ? { ...publicAction(a), generation: a.generation } : null;
    },
    async watchTasks(channelId, threadTs, taskIds) {
      for (const taskId of taskIds) {
        await prisma.slackTaskWatch.upsert({
          where: { channelId_threadTs_taskId: { channelId, threadTs, taskId } },
          create: { channelId, threadTs, taskId },
          update: {},
        });
      }
    },
    log,
  };
}

// --- Bolt listeners ---

export function registerSlackHandlers(app: App) {
  // Slack redelivers events it thinks weren't acknowledged; answer each message once.
  const seen = new RecentKeys();

  async function onMessage(source: "app_mention" | "message", event: SlackMessageEvent, client: WebClient, botUserId?: string) {
    const msg = parseIncoming(source, event, botUserId);
    if (!msg || !seen.add(`${msg.channelId}:${msg.messageTs}`)) return;
    try {
      await handleMessage(slackBridgeDeps(client), msg);
    } catch (err) {
      log("[slack] message handling failed:", err);
      const text = `:warning: ${escapeMrkdwn(err instanceof Error ? err.message : "Something went wrong.")}`;
      await client.chat.postMessage({ channel: msg.channelId, thread_ts: msg.threadTs, text }).catch(() => {});
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.event("app_mention", async ({ event, client, context }: any) => {
    await onMessage("app_mention", event as SlackMessageEvent, client, context?.botUserId);
  });

  // DMs, and replies in threads the bot is part of.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.message(async ({ message, client, context }: any) => {
    await onMessage("message", message as SlackMessageEvent, client, context?.botUserId);
  });

  // Approve / Reject on a confirmation card.
  for (const [actionId, decision] of [[APPROVE_ACTION_ID, "approve"], [REJECT_ACTION_ID, "reject"]] as const) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.action(actionId, async ({ ack, body, action, client }: any) => {
      await ack();
      const channelId: string | undefined = body.channel?.id ?? body.container?.channel_id;
      const clicker: string | undefined = body.user?.id;
      if (!channelId || !clicker) return;
      try {
        await handleDecision(slackBridgeDeps(client), {
          decision,
          value: action?.value,
          clickerSlackUserId: clicker,
          channelId,
          messageTs: body.message?.ts ?? body.container?.message_ts ?? null,
        });
      } catch (err) {
        log("[slack] decision handling failed:", err);
        await client.chat
          .postEphemeral({ channel: channelId, user: clicker, text: `:warning: ${escapeMrkdwn(err instanceof Error ? err.message : "Something went wrong.")}` })
          .catch(() => {});
      }
    });
  }
}

// --- Task notifications ---

function truncateForSlack(text: string, limit = 2900): string {
  if (text.length <= limit) return text;
  return `…(truncated)\n${text.slice(text.length - limit)}`;
}

const FINISHED = new Set(["completed", "no_changes", "failed", "timedout", "killed"]);
/** Tasks created from Slack but never run stop being watched after this long. */
const WATCH_DAYS = 30;

/** Posts in the thread when a task the assistant created or started there finishes. */
export function startNotificationPoller(client: WebClient): () => void {
  let cancelled = false;

  async function poll() {
    if (cancelled) return;
    try {
      const pending = await prisma.slackTaskWatch.findMany({
        where: { notified: false, createdAt: { gte: new Date(Date.now() - WATCH_DAYS * 24 * 60 * 60 * 1000) } },
        orderBy: { createdAt: "asc" },
        take: 100,
      });

      for (const watch of pending) {
        const task = await prisma.task.findUnique({
          where: { id: watch.taskId },
          include: { logs: { where: { level: "info" }, orderBy: { createdAt: "asc" } } },
        });
        if (!task) {
          await prisma.slackTaskWatch.update({ where: { id: watch.id }, data: { notified: true } });
          continue;
        }
        if (!FINISHED.has(task.status)) continue;

        const isDone = task.status === "completed" || task.status === "no_changes";
        const emoji = task.status === "no_changes" ? ":information_source:" : isDone ? ":white_check_mark:" : ":x:";
        const label = task.status === "no_changes" ? "finished with no code changes" : isDone ? "completed" : task.status === "killed" ? "was cancelled" : task.status === "timedout" ? "timed out" : "failed";
        const outputText = (task.logs as { content: string }[]).map((l) => l.content.trim()).filter(Boolean).join("\n\n");
        const appUrl = await getAppUrl();
        // The run flagged its result for the user (src/lib/run-flags.ts): say so first.
        const flag = hasOpenFlag(task) ? await openRunFlagForTask(prisma, task.id) : null;
        const flagEmoji = flag ? (flag.level === "urgent" ? ":rotating_light:" : ":warning:") : "";

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const blocks: any[] = [];
        if (flag) blocks.push({ type: "section", text: { type: "mrkdwn", text: `${flagEmoji} *${escapeMrkdwn(runFlagNotice(flag))}*\n_It's in your Inbox until you mark it as dealt with._` } });
        blocks.push({ type: "section", text: { type: "mrkdwn", text: `${emoji} *${escapeMrkdwn(task.title)}* ${label}.` } });
        if (outputText) blocks.push({ type: "section", text: { type: "mrkdwn", text: escapeMrkdwn(truncateForSlack(outputText)) } });
        blocks.push({ type: "divider" });
        blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `<${appUrl}/tasks/${task.id}|View full task →>` }] });

        await client.chat.postMessage({
          channel: watch.channelId,
          // Rows carried over from the old bot's DMs have the channel id as their "thread".
          ...(watch.threadTs !== watch.channelId ? { thread_ts: watch.threadTs } : {}),
          text: flag ? `${flagEmoji} ${runFlagNotice(flag)} (task ${task.title} ${label})` : `${emoji} Task ${task.title} ${label}.`,
          blocks,
        });
        await prisma.slackTaskWatch.update({ where: { id: watch.id }, data: { notified: true } });
      }
    } catch (err) {
      console.error("[integrations] notification poll error:", err);
    }

    if (!cancelled) setTimeout(poll, 10_000);
  }

  setTimeout(poll, 10_000);
  return () => {
    cancelled = true;
  };
}

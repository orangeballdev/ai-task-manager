// Slack ↔ platform assistant — pure half.
//
// Slack messages are answered by the platform assistant itself (src/lib/assistant-runtime.ts:
// same system prompt, tools and confirmation flow as the Chat page). src/integrations/slack.ts
// owns the I/O: Bolt handlers, the SlackThread ↔ AssistantConversation mapping, user lookup
// and posting. Everything here is free of the DB and the network so it's unit-tested
// directly (src/lib/__tests__/slack-assistant.test.ts):
//
// - which Slack events the bot answers, and the thread each one belongs to
// - who may continue a thread or decide its confirmations, and which app account a Slack
//   user runs as
// - the assistant's markdown → Slack mrkdwn (with app-relative links made absolute)
// - the Block Kit for replies and Approve/Reject cards, and the buttons' payloads
// - collecting a turn's streamed AssistantEvents into what gets posted
import type { AssistantEvent } from "./assistant-runtime";
import { tasksInResult, toolResultView, type ActionSummary } from "./assistant";

// ---------------------------------------------------------------------------
// Config (Settings → Integrations → Slack; Integration.config JSON)
// ---------------------------------------------------------------------------

export interface SlackAssistantConfig {
  /** Provider / model new Slack conversations start on (the conversation's own pick wins afterwards). */
  aiProviderId?: string;
  model?: string;
  /** App account that unmatched Slack users run as while sign-in is required (else they're refused). */
  defaultUserEmail?: string;
  /** Slack user ids allowed to approve or reject any thread's confirmations. */
  approverIds: string[];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Slack user ids from a comma/space-separated string or an array ("U123, <@U456>"). */
export function parseSlackUserIds(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.join(",") : typeof v === "string" ? v : "";
  const ids = raw
    .split(/[\s,]+/)
    .map((s) => s.replace(/^<@/, "").replace(/(\|[^>]*)?>$/, "").trim().toUpperCase())
    .filter((s) => /^[UW][A-Z0-9]+$/.test(s));
  return [...new Set(ids)];
}

/** The Slack integration's config row (JSON), with the assistant's settings normalised. Unknown keys are ignored. */
export function parseSlackConfig(raw: string | null | undefined): SlackAssistantConfig {
  let c: Record<string, unknown> = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") c = parsed as Record<string, unknown>;
  } catch {
    // a broken row behaves like an empty one
  }
  return {
    aiProviderId: str(c.aiProviderId),
    model: str(c.model),
    defaultUserEmail: str(c.defaultUserEmail)?.toLowerCase(),
    approverIds: parseSlackUserIds(c.approvers),
  };
}

// ---------------------------------------------------------------------------
// Incoming events → which thread (conversation) they belong to
// ---------------------------------------------------------------------------

/** The subset of Slack `message` / `app_mention` event fields the bot reads. */
export interface SlackMessageEvent {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
}

export interface IncomingMessage {
  /** dm: a direct message to the bot; mention: an @mention in a channel; thread_reply: a reply without a mention in a channel thread. */
  kind: "dm" | "mention" | "thread_reply";
  channelId: string;
  /** The thread the reply goes in, and the key of its conversation: the root message's ts. */
  threadTs: string;
  /** This message's own ts (the "thinking" reaction goes on it). */
  messageTs: string;
  slackUserId: string;
  text: string;
  /** Only an existing thread may be continued (a thread_reply never starts a conversation). */
  mustExist: boolean;
}

/** Removes mentions of the bot (`<@U123>` / `<@U123|name>`); without its id, just a leading mention. */
export function stripBotMention(text: string, botUserId?: string | null): string {
  const out = botUserId
    ? text.replace(new RegExp(`<@${botUserId}(\\|[^>]*)?>`, "g"), "")
    : text.replace(/^\s*<@[A-Z0-9]+(\|[^>]*)?>/, "");
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

/**
 * What to do with a Slack event: null when the bot ignores it (its own or another bot's
 * messages, edits/joins/other subtypes, top-level channel chatter, and channel messages that
 * mention the bot — the `app_mention` event for the same message handles those).
 *
 * A DM is threaded like a channel: a top-level DM starts a conversation (the bot replies in
 * its thread), a reply in that thread continues it.
 */
export function parseIncoming(source: "app_mention" | "message", e: SlackMessageEvent, botUserId?: string | null): IncomingMessage | null {
  if (!e.channel || !e.ts || !e.user || e.bot_id) return null;
  if (botUserId && e.user === botUserId) return null;
  // file_share carries the user's text alongside a file (files aren't passed on, the text is).
  if (e.subtype && e.subtype !== "file_share") return null;
  const raw = e.text ?? "";
  const text = stripBotMention(raw, botUserId);
  const threadTs = e.thread_ts ?? e.ts;
  const base = { channelId: e.channel, threadTs, messageTs: e.ts, slackUserId: e.user, text };

  if (source === "app_mention") {
    // Mentions in DMs arrive as `message` events too; answer those there only.
    if (e.channel_type === "im" || e.channel.startsWith("D")) return null;
    return { kind: "mention", ...base, mustExist: false };
  }
  if (e.channel_type === "im" || (!e.channel_type && e.channel.startsWith("D"))) {
    return { kind: "dm", ...base, mustExist: false };
  }
  // A channel (or group DM) message: only replies in a thread the bot is already part of.
  if (!e.thread_ts) return null;
  if (botUserId ? raw.includes(`<@${botUserId}`) : /<@[A-Z0-9]+/.test(raw)) return null;
  return { kind: "thread_reply", ...base, mustExist: true };
}

/** Slack redelivers an event it thinks wasn't acknowledged; remember recent ones so it's answered once. */
export class RecentKeys {
  private keys = new Set<string>();
  constructor(private readonly limit = 1000) {}
  /** True the first time a key is seen. */
  add(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    if (this.keys.size > this.limit) this.keys.delete(this.keys.values().next().value as string);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Identity and permissions
// ---------------------------------------------------------------------------

export type AppUserChoice = { ok: true; userId: string | null; via: "signed_out" | "email" | "default" } | { ok: false; message: string };

/**
 * Which app account a Slack user's requests run as (the conversation's createdByUserId:
 * it owns the tasks they create and the conversation shows on that account's Chat page).
 *
 * While sign-in is off every conversation in the app is unowned, so Slack's are too (that's
 * the only way they show on the Chat page). With sign-in required: the account with the
 * Slack profile's email, else the configured fallback account, else nobody — refused with a
 * message the user can act on.
 */
export function chooseAppUser(input: {
  authRequired: boolean;
  email: string | null;
  emailUserId: string | null;
  defaultUserId: string | null;
}): AppUserChoice {
  if (!input.authRequired) return { ok: true, userId: null, via: "signed_out" };
  if (input.emailUserId) return { ok: true, userId: input.emailUserId, via: "email" };
  if (input.defaultUserId) return { ok: true, userId: input.defaultUserId, via: "default" };
  return {
    ok: false,
    message: input.email
      ? `Your Slack account (${input.email}) doesn't match an account in AI Task Manager, so I can't act for you. Ask an admin to create an account with that email, or to set a fallback account in Settings → Integrations → Slack.`
      : "I couldn't read your Slack account's email address, so I can't tell which AI Task Manager account to act for. The Slack app needs the users:read.email scope (or an admin can set a fallback account in Settings → Integrations → Slack).",
  };
}

export interface ThreadOwner {
  /** The Slack user who started the thread's conversation. */
  slackUserId: string;
  /** The app account it runs as (null while sign-in is off). */
  appUserId: string | null;
}

export interface SlackActor {
  slackUserId: string;
  /** Their app account, when known (a failed lookup is null). */
  appUserId: string | null;
}

/**
 * Whether `actor` may act in a thread started by `owner`: post follow-ups (`continue`) or
 * approve/reject its confirmations (`decide`). The starter always may, and so may another
 * Slack user mapped to the same (real) app account — they'd be acting as themselves. While
 * sign-in is off everyone maps to "no account", which proves nothing, so then only the
 * starter (or an approver) may. Configured approvers may decide in any thread, but not post
 * in it as someone else.
 */
export function canActInThread(owner: ThreadOwner, actor: SlackActor, purpose: "continue" | "decide", approverIds: readonly string[] = []): boolean {
  if (actor.slackUserId === owner.slackUserId) return true;
  if (owner.appUserId && actor.appUserId === owner.appUserId) return true;
  return purpose === "decide" && approverIds.includes(actor.slackUserId);
}

export function notAllowedText(owner: ThreadOwner, purpose: "continue" | "decide"): string {
  return purpose === "decide"
    ? `Only <@${owner.slackUserId}> (who asked for this) or a Slack approver can approve or reject it.`
    : `This conversation belongs to <@${owner.slackUserId}>, so I only take instructions in it from them. Mention me in a new message to start your own.`;
}

// ---------------------------------------------------------------------------
// Links and markdown → mrkdwn
// ---------------------------------------------------------------------------

/** The app's base URL from Settings → App Host ("tasks.example.com", or with a scheme). */
export function appBaseUrl(appHost: string): string {
  const host = appHost.trim() || "localhost:3000";
  return (/^https?:\/\//i.test(host) ? host : `http://${host}`).replace(/\/+$/, "");
}

/** An href the assistant wrote, absolute: app paths (/tasks/<id>, /api/v1/downloads/…) get the app's base URL. */
export function absoluteUrl(href: string, base: string): string {
  const h = href.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return h; // https:, mailto:, slack:…
  if (h.startsWith("//")) return `https:${h}`;
  if (h.startsWith("/")) return `${base}${h}`;
  if (h.startsWith("#")) return `${base}/${h}`;
  return `${base}/${h.replace(/^\.\//, "")}`;
}

/** Slack's three control characters. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function slackLink(url: string, label?: string): string {
  const safeUrl = url.replace(/\|/g, "%7C").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/ /g, "%20");
  const text = label?.replace(/\*\*|__|`/g, "").trim();
  return text && text !== url ? `<${safeUrl}|${escapeMrkdwn(text)}>` : `<${safeUrl}>`;
}

/** App pages a reply may mention bare (outside a markdown link), linked as absolute URLs. */
const BARE_APP_PATH = /(^|[\s(["'])(\/(?:tasks|files|chat|repositories|teams|api\/v1\/downloads)\/[^\s)\]"'<>]+)/g;

const PH = "\u0000";

/**
 * The assistant's GitHub-flavoured markdown as Slack mrkdwn: **bold** → *bold*, *italic* →
 * _italic_, ~~strike~~ → ~strike~, headings → bold lines, bullets → •, tables → a code
 * block, [text](href) → <url|text> (app-relative hrefs and bare /tasks/<id> paths become
 * absolute links to `base`), and &, <, > escaped. Code is left as code.
 */
export function markdownToMrkdwn(md: string, base: string): string {
  const slots: string[] = [];
  const hold = (s: string) => `${PH}${slots.push(s) - 1}${PH}`;
  let text = md.replace(/\r\n/g, "\n");

  // Fenced code (language tag dropped: Slack doesn't use it).
  text = text.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, code: string) => hold("```\n" + escapeMrkdwn(code.replace(/\n$/, "")) + "\n```"));
  // Tables → a code block (Slack has no tables), without the |---| separator row.
  text = text.replace(/(^|\n)((?:[ \t]*\|.*\|[ \t]*(?:\n|$)){2,})/g, (_m, lead: string, table: string) => {
    const rows = table
      .trimEnd()
      .split("\n")
      .filter((r) => !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(r))
      .map((r) => r.trim());
    return `${lead}${hold("```\n" + escapeMrkdwn(rows.join("\n")) + "\n```")}\n`;
  });
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => hold("`" + escapeMrkdwn(code) + "`"));
  // Links and images; then <https://…> autolinks; then bare app paths.
  text = text.replace(/!?\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_m, label: string, href: string) => hold(slackLink(absoluteUrl(href, base), label)));
  text = text.replace(/<((?:https?|mailto):[^>\s]+)>/g, (_m, url: string) => hold(slackLink(url)));
  text = text.replace(BARE_APP_PATH, (_m, lead: string, p: string) => {
    const trail = p.match(/[.,;:!?]+$/)?.[0] ?? "";
    const pathOnly = trail ? p.slice(0, -trail.length) : p;
    return `${lead}${hold(slackLink(absoluteUrl(pathOnly, base), pathOnly))}${trail}`;
  });

  const lines = text.split("\n").map((line) => {
    // Block quotes keep their literal ">" (escaped, Slack wouldn't render a quote).
    const quote = line.match(/^(\s*>+\s?)/)?.[0] ?? "";
    let body = line.slice(quote.length);
    let heading = false;
    const h = body.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if (h) {
      body = h[1].replace(/\*\*|__/g, "");
      heading = true;
    } else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(body)) {
      body = "──────────";
    } else {
      body = body.replace(/^(\s*)[-*+]\s+\[( |x|X)\]\s+/, (_m, ind: string, c: string) => `${ind}${c === " " ? "☐" : "☑"} `);
      body = body.replace(/^(\s*)[-*+]\s+/, (_m, ind: string) => `${ind.replace(/ {2}/g, "    ")}• `);
    }
    body = escapeMrkdwn(body);
    body = body.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, `${PH}B$1${PH}B`).replace(/__(?=\S)([\s\S]*?\S)__/g, `${PH}B$1${PH}B`);
    body = body.replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, "$1_$2_");
    body = body.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "~$1~");
    body = body.replace(new RegExp(`${PH}B`, "g"), "*");
    if (heading && body) body = `*${body.replace(/^\*(.*)\*$/, "$1")}*`;
    return quote + body;
  });
  text = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  return text.replace(new RegExp(`${PH}(\\d+)${PH}`, "g"), (_m, i: string) => slots[Number(i)]).trim();
}

/** Room under Slack's 3,000-character limit for a section block's text. */
export const SECTION_LIMIT = 2900;

/**
 * Splits mrkdwn into pieces that fit a section block, at paragraph then line breaks. A code
 * block cut in two is closed and reopened, so each piece renders on its own.
 */
export function splitMrkdwn(text: string, limit = SECTION_LIMIT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit / 3) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 3) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 3) cut = limit - 4;
    let piece = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).replace(/^\s*\n/, "").trimStart();
    if ((piece.match(/```/g)?.length ?? 0) % 2 === 1) {
      piece += "\n```";
      rest = "```\n" + rest;
    }
    out.push(piece);
  }
  if (rest) out.push(rest);
  return out;
}

/** Slack allows 50 blocks per message; replies longer than this are posted as several messages. */
const MAX_SECTIONS_PER_MESSAGE = 40;

export interface SlackMessagePayload {
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  blocks: any[];
}

/** An assistant reply (markdown) as one or more Slack messages of section blocks. */
export function replyMessages(markdown: string, base: string): SlackMessagePayload[] {
  const pieces = splitMrkdwn(markdownToMrkdwn(markdown, base));
  const out: SlackMessagePayload[] = [];
  for (let i = 0; i < pieces.length; i += MAX_SECTIONS_PER_MESSAGE) {
    const group = pieces.slice(i, i + MAX_SECTIONS_PER_MESSAGE);
    out.push({
      text: group[0].slice(0, 3000),
      blocks: group.map((p) => ({ type: "section", text: { type: "mrkdwn", text: p } })),
    });
  }
  return out;
}

/** An error as a Slack message the user can read (no stack, no JSON). */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "Something went wrong.";
  const msg = raw.trim() || "Something went wrong.";
  return `:warning: ${escapeMrkdwn(msg.length > 1500 ? `${msg.slice(0, 1497)}…` : msg)}`;
}

export const THINKING_TEXT = ":hourglass_flowing_sand: Thinking…";
export const THINKING_REACTION = "hourglass_flowing_sand";

// ---------------------------------------------------------------------------
// Confirmation cards (Approve / Reject)
// ---------------------------------------------------------------------------

export const APPROVE_ACTION_ID = "assistant_action_approve";
export const REJECT_ACTION_ID = "assistant_action_reject";

/** The pending action as the card shows it (publicAction() in assistant-store.ts). */
export interface CardAction {
  id: string;
  toolName: string;
  status: string;
  summary: ActionSummary | null;
  result?: unknown;
}

export interface ButtonValue {
  conversationId: string;
  actionId: string;
}

export function encodeButtonValue(v: ButtonValue): string {
  return JSON.stringify({ c: v.conversationId, a: v.actionId });
}

export function decodeButtonValue(raw: unknown): ButtonValue | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as { c?: unknown; a?: unknown };
    return typeof v.c === "string" && v.c && typeof v.a === "string" && v.a ? { conversationId: v.c, actionId: v.a } : null;
  } catch {
    return null;
  }
}

/** Lines of a summary shown on a card before "…and N more". */
const MAX_CARD_LINES = 15;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function summaryBlocks(action: CardAction, base: string): any[] {
  const s = action.summary;
  const title = s?.title ?? action.toolName;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const blocks: any[] = [{ type: "section", text: { type: "mrkdwn", text: `${s?.destructive ? ":warning: " : ""}*${escapeMrkdwn(title)}*` } }];
  const lines = s?.lines ?? [];
  if (lines.length) {
    const shown = lines.slice(0, MAX_CARD_LINES).map((l) => `• ${markdownToMrkdwn(l, base)}`);
    if (lines.length > MAX_CARD_LINES) shown.push(`_…and ${lines.length - MAX_CARD_LINES} more_`);
    for (const piece of splitMrkdwn(shown.join("\n"))) blocks.push({ type: "section", text: { type: "mrkdwn", text: piece } });
  }
  return blocks;
}

/** The Approve/Reject card for a pending action: the same summary as the Chat page's card. */
export function confirmationCard(action: CardAction, conversationId: string, requesterSlackUserId: string, base: string): SlackMessagePayload {
  const value = encodeButtonValue({ conversationId, actionId: action.id });
  const destructive = action.summary?.destructive === true;
  return {
    text: `Approval needed: ${action.summary?.title ?? action.toolName}`,
    blocks: [
      ...summaryBlocks(action, base),
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `Waiting for <@${requesterSlackUserId}> to approve or reject. Nothing happens until then.` }],
      },
      {
        type: "actions",
        block_id: `assistant_action__${action.id}`,
        elements: [
          {
            type: "button",
            action_id: APPROVE_ACTION_ID,
            text: { type: "plain_text", text: "Approve" },
            style: destructive ? "danger" : "primary",
            value,
            ...(destructive && {
              confirm: {
                title: { type: "plain_text", text: "Are you sure?" },
                text: { type: "mrkdwn", text: `*${escapeMrkdwn(action.summary?.title ?? action.toolName)}*\nThis can't be undone.` },
                confirm: { type: "plain_text", text: "Approve" },
                deny: { type: "plain_text", text: "Cancel" },
                style: "danger",
              },
            }),
          },
          { type: "button", action_id: REJECT_ACTION_ID, text: { type: "plain_text", text: "Reject" }, value },
        ],
      },
    ],
  };
}

function resultError(result: unknown): string | null {
  if (result && typeof result === "object" && typeof (result as { error?: unknown }).error === "string") return (result as { error: string }).error;
  return null;
}

/** The card once a decision is in flight or made: the buttons are replaced by who decided and how it went. */
export function decidedCard(action: CardAction, deciderSlackUserId: string | null, base: string): SlackMessagePayload {
  const by = deciderSlackUserId ? ` by <@${deciderSlackUserId}>` : "";
  const err = resultError(action.result);
  const status =
    action.status === "running"
      ? `:hourglass_flowing_sand: Approved${by}, running…`
      : action.status === "executed"
        ? `:white_check_mark: Approved${by} and done.`
        : action.status === "failed"
          ? `:x: Approved${by}, but it failed${err ? `: ${escapeMrkdwn(err)}` : "."}`
          : action.status === "rejected"
            ? `:no_entry_sign: Rejected${by}. Nothing was changed.`
            : `Waiting for a decision.`;
  return {
    text: `${action.summary?.title ?? action.toolName}: ${action.status}`,
    blocks: [...summaryBlocks(action, base), { type: "context", elements: [{ type: "mrkdwn", text: status }] }],
  };
}

// ---------------------------------------------------------------------------
// A turn's streamed events → what gets posted
// ---------------------------------------------------------------------------

/** Tasks a tool's result names that the thread should hear about when they finish (not ones it cancelled or deleted). */
export function watchesTasks(toolName: string): boolean {
  return !/^(get|list|search|read|cancel|delete|remove)_/.test(toolName);
}

/**
 * Collects the AssistantEvents of one turn (a message, or a decision and the reply after it):
 * the reply text (the text between tool calls joined into paragraphs), the confirmations it
 * asked for, the tasks it created or changed (so the thread hears when they finish) and
 * any error.
 */
export class TurnCollector {
  private segments: string[] = [];
  private current = "";
  readonly confirmations: CardAction[] = [];
  readonly actionResults: CardAction[] = [];
  readonly taskIds = new Set<string>();
  readonly errors: string[] = [];

  push = (e: AssistantEvent): void => {
    switch (e.type) {
      case "text":
        this.current += e.text;
        break;
      case "tool_call":
        this.flush();
        break;
      case "tool_result":
        if (watchesTasks(e.name)) for (const t of toolResultView(e.name, e.result, e.isError).tasks) this.taskIds.add(t.id);
        break;
      case "confirmation_required":
        this.confirmations.push(e.action);
        break;
      case "action_result":
        this.actionResults.push(e.action);
        if (watchesTasks(e.action.toolName)) for (const t of tasksInResult(e.action.result)) this.taskIds.add(t.id);
        break;
      case "error":
        this.errors.push(e.message);
        break;
      case "done":
        this.flush();
        break;
    }
  };

  private flush() {
    const t = this.current.trim();
    if (t) this.segments.push(t);
    this.current = "";
  }

  /** The reply so far, as markdown. */
  replyText(): string {
    this.flush();
    return this.segments.join("\n\n");
  }
}

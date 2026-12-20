/** Gmail tools (Gmail API v1). Sending is a separate, explicitly enabled capability. */
import { McpToolError } from "@/lib/mcp/protocol";
import { clampPageSize, contentWindow, decodeBase64Url, htmlToText, snippet, DEFAULT_CONTENT_CHARS, MAX_CONTENT_CHARS } from "../limits";
import { FULL_SCHEMA, MAX_CHARS_SCHEMA, OFFSET_SCHEMA, q, type ConnectorToolDef } from "./types";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const MAX_SEARCH_PAGE = 25;
const MAX_THREAD_MESSAGES = 20;

interface GPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GPart[];
}

interface GMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GPart;
}

export function header(msg: GMessage, name: string): string | undefined {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}

/** The message body as text: the text/plain part, else the HTML part converted. */
export function messageBodyText(payload: GPart | undefined): string {
  if (!payload) return "";
  let plain = "";
  let html = "";
  const walk = (p: GPart) => {
    if (p.filename) return; // attachments
    const data = p.body?.data ? decodeBase64Url(p.body.data) : "";
    if (p.mimeType === "text/plain" && data && !plain) plain = data;
    else if (p.mimeType === "text/html" && data && !html) html = data;
    p.parts?.forEach(walk);
  };
  walk(payload);
  return (plain || (html ? htmlToText(html) : "")).replace(/\r\n/g, "\n").trim();
}

export function attachmentsOf(payload: GPart | undefined): { filename: string; mimeType?: string; size?: number }[] {
  const out: { filename: string; mimeType?: string; size?: number }[] = [];
  const walk = (p: GPart) => {
    if (p.filename) out.push({ filename: p.filename, mimeType: p.mimeType, size: p.body?.size });
    p.parts?.forEach(walk);
  };
  if (payload) walk(payload);
  return out;
}

function messageHeaders(m: GMessage) {
  return {
    id: m.id,
    threadId: m.threadId,
    from: header(m, "From"),
    to: header(m, "To") ? snippet(header(m, "To"), 200) : undefined,
    subject: header(m, "Subject") ?? "(no subject)",
    date: header(m, "Date") ?? (m.internalDate ? new Date(Number(m.internalDate)).toISOString() : undefined),
    labels: m.labelIds,
  };
}

/** Strip CR/LF so a value can't inject extra headers. */
function headerValue(v: string): string {
  return v.replace(/[\r\n]+/g, " ").trim();
}

/** RFC 2047 encoding for a non-ASCII header value. */
function encodeHeader(v: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7F]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

function addressList(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
  if (!list || !list.every((a) => typeof a === "string")) throw new McpToolError(`'${name}' must be an email address or a list of them.`);
  const clean = list.map((a) => headerValue(a)).filter(Boolean);
  if (clean.some((a) => !a.includes("@"))) throw new McpToolError(`'${name}' has an entry that isn't an email address.`);
  return clean.length ? clean.join(", ") : undefined;
}

/** A plain-text RFC 2822 message, base64url-encoded for the Gmail API's `raw`. */
export function buildRawEmail(opts: { to?: string; cc?: string; bcc?: string; subject: string; body: string; inReplyTo?: string }): string {
  const lines = [
    ...(opts.to ? [`To: ${opts.to}`] : []),
    ...(opts.cc ? [`Cc: ${opts.cc}`] : []),
    ...(opts.bcc ? [`Bcc: ${opts.bcc}`] : []),
    `Subject: ${encodeHeader(headerValue(opts.subject))}`,
    ...(opts.inReplyTo ? [`In-Reply-To: ${headerValue(opts.inReplyTo)}`, `References: ${headerValue(opts.inReplyTo)}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(opts.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n"),
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const COMPOSE_PROPS = {
  to: { type: ["string", "array"], items: { type: "string" }, description: "Recipient address(es)." },
  cc: { type: ["string", "array"], items: { type: "string" } },
  bcc: { type: ["string", "array"], items: { type: "string" } },
  subject: { type: "string" },
  body: { type: "string", description: "Plain-text body." },
  threadId: { type: "string", description: "Thread to add the message to (a reply)." },
  replyToMessageId: { type: "string", description: "Message id being replied to (sets In-Reply-To)." },
};

async function composeRaw(args: Record<string, unknown>, ctx: Parameters<ConnectorToolDef["handler"]>[1], requireTo: boolean) {
  const to = addressList(args.to, "to");
  if (requireTo && !to) throw new McpToolError("'to' is required.");
  const subject = typeof args.subject === "string" ? args.subject : "";
  const body = typeof args.body === "string" ? args.body : "";
  if (!subject.trim() && !body.trim()) throw new McpToolError("Give the message a 'subject' or a 'body'.");
  let inReplyTo: string | undefined;
  if (typeof args.replyToMessageId === "string" && args.replyToMessageId.trim()) {
    const orig = await ctx.api.json<GMessage>(`${BASE}/messages/${encodeURIComponent(args.replyToMessageId.trim())}`, {
      query: { format: "metadata", metadataHeaders: ["Message-ID"] },
    });
    inReplyTo = header(orig, "Message-ID");
  }
  return {
    to,
    raw: buildRawEmail({ to, cc: addressList(args.cc, "cc"), bcc: addressList(args.bcc, "bcc"), subject, body, inReplyTo }),
    threadId: typeof args.threadId === "string" && args.threadId.trim() ? args.threadId.trim() : undefined,
  };
}

function recipientCount(to: string | undefined): number {
  return to ? to.split(",").length : 0;
}

export const GMAIL_TOOLS: ConnectorToolDef[] = [
  {
    name: "gmail_search_messages",
    connector: "gmail",
    action: "search_messages",
    title: "Search Gmail",
    description:
      "Search messages with Gmail search syntax (e.g. 'from:news@example.com newer_than:7d', 'label:newsletters is:unread'). " +
      "Returns headers and a short snippet per message, newest first; read one with gmail_read_message. Paginated (max 25 per call).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Gmail search query. Empty = the whole mailbox (newest first)." },
        pageSize: { type: "integer", minimum: 1, maximum: MAX_SEARCH_PAGE, description: "Messages per page (default 10, max 25)." },
        pageToken: { type: "string", description: "nextPageToken from the previous call." },
        includeSpamTrash: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const pageSize = clampPageSize(args.pageSize, 10, MAX_SEARCH_PAGE);
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const list = await ctx.api.json<{ messages?: { id: string; threadId: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(
        `${BASE}/messages`,
        {
          query: {
            q: query || undefined,
            maxResults: pageSize,
            pageToken: typeof args.pageToken === "string" ? args.pageToken : undefined,
            includeSpamTrash: args.includeSpamTrash === true ? true : undefined,
          },
        },
      );
      const ids = list.messages ?? [];
      const messages = await Promise.all(
        ids.map(async ({ id }) => {
          const m = await ctx.api.json<GMessage>(`${BASE}/messages/${encodeURIComponent(id)}`, {
            query: { format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"] },
          });
          return { ...messageHeaders(m), snippet: snippet(m.snippet) };
        }),
      );
      return {
        result: {
          query,
          count: messages.length,
          resultSizeEstimate: list.resultSizeEstimate,
          messages,
          ...(list.nextPageToken && { nextPageToken: list.nextPageToken }),
        },
        summary: `query ${q(query || "(all)")} → ${messages.length} messages`,
      };
    },
  },
  {
    name: "gmail_read_message",
    connector: "gmail",
    action: "read_message",
    title: "Read a Gmail message",
    description: "Read one message: headers, attachment names and the body as text. Default: an excerpt; pass full: true (and offset) for the rest.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Message id. Required." }, full: FULL_SCHEMA, offset: OFFSET_SCHEMA, maxChars: MAX_CHARS_SCHEMA },
      required: ["id"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) throw new McpToolError("'id' is required.");
      const m = await ctx.api.json<GMessage>(`${BASE}/messages/${encodeURIComponent(id)}`, { query: { format: "full" } });
      const body = contentWindow(messageBodyText(m.payload), { full: args.full === true, offset: args.offset, maxChars: args.maxChars });
      const attachments = attachmentsOf(m.payload);
      return {
        result: { ...messageHeaders(m), ...(attachments.length && { attachments }), body },
        summary: `message ${id} (${body.content.length}/${body.totalChars} chars)`,
      };
    },
  },
  {
    name: "gmail_read_thread",
    connector: "gmail",
    action: "read_thread",
    title: "Read a Gmail thread",
    description: "Read a conversation: each message's headers and body. Default: a short excerpt per message; pass full: true for longer bodies. Max 20 messages per call (startIndex for more).",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread id. Required." },
        full: FULL_SCHEMA,
        startIndex: { type: "integer", minimum: 0, description: "First message to return (for long threads)." },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      if (!threadId) throw new McpToolError("'threadId' is required.");
      const t = await ctx.api.json<{ id: string; messages?: GMessage[] }>(`${BASE}/threads/${encodeURIComponent(threadId)}`, { query: { format: "full" } });
      const all = t.messages ?? [];
      const start = Math.max(0, Math.min(all.length, Number(args.startIndex) || 0));
      const slice = all.slice(start, start + MAX_THREAD_MESSAGES);
      const per = Math.max(400, Math.floor((args.full === true ? MAX_CONTENT_CHARS : DEFAULT_CONTENT_CHARS * 2) / Math.max(1, slice.length)));
      const messages = slice.map((m) => ({
        ...messageHeaders(m),
        body: contentWindow(messageBodyText(m.payload), { full: true, maxChars: per }),
      }));
      const next = start + slice.length;
      return {
        result: { threadId, messageCount: all.length, messages, ...(next < all.length && { nextStartIndex: next }) },
        summary: `thread ${threadId} (${slice.length} of ${all.length} messages)`,
      };
    },
  },
  {
    name: "gmail_create_draft",
    connector: "gmail",
    action: "create_draft",
    capability: "drafts",
    title: "Create a Gmail draft",
    description: "Save a plain-text draft in the mailbox for the user to review and send. It is NOT sent.",
    inputSchema: { type: "object", properties: COMPOSE_PROPS, additionalProperties: false },
    async handler(args, ctx) {
      const { to, raw, threadId } = await composeRaw(args, ctx, false);
      const draft = await ctx.api.json<{ id: string; message?: { id: string; threadId?: string } }>(`${BASE}/drafts`, {
        method: "POST",
        body: { message: { raw, ...(threadId && { threadId }) } },
      });
      return {
        result: { created: true, draftId: draft.id, messageId: draft.message?.id, threadId: draft.message?.threadId, note: "Saved as a draft; not sent." },
        summary: `draft ${draft.id} for ${recipientCount(to)} recipient(s)`,
      };
    },
  },
  {
    name: "gmail_send_message",
    connector: "gmail",
    action: "send_message",
    capability: "send",
    title: "Send an email",
    description: "Send an email as the user — either an existing draft (draftId) or a new plain-text message. Only send when the task explicitly asks you to.",
    inputSchema: {
      type: "object",
      properties: { draftId: { type: "string", description: "Send this draft instead of composing a new message." }, ...COMPOSE_PROPS },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      if (typeof args.draftId === "string" && args.draftId.trim()) {
        const sent = await ctx.api.json<{ id: string; threadId?: string }>(`${BASE}/drafts/send`, { method: "POST", body: { id: args.draftId.trim() } });
        return { result: { sent: true, messageId: sent.id, threadId: sent.threadId }, summary: `sent draft ${args.draftId} as message ${sent.id}` };
      }
      const { to, raw, threadId } = await composeRaw(args, ctx, true);
      const sent = await ctx.api.json<{ id: string; threadId?: string }>(`${BASE}/messages/send`, {
        method: "POST",
        body: { raw, ...(threadId && { threadId }) },
      });
      return { result: { sent: true, messageId: sent.id, threadId: sent.threadId }, summary: `sent message ${sent.id} to ${recipientCount(to)} recipient(s)` };
    },
  },
];

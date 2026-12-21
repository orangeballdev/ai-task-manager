/**
 * Usage tracking for the in-app assistant chat (/chat, src/lib/assistant-runtime.ts) — the
 * pure half: what a chat turn records, as `LlmGatewayUsage` rows with source "chat" (the same
 * table the LLM gateway's usage lives in, so chat spend is queried alongside it and next to
 * task runs) and as OpenTelemetry attributes tagged `ctm.source = "chat"`; plus the
 * aggregation behind the Analytics → Chat tab. No SDK or DB imports, so it is unit-tested
 * (__tests__/chat-telemetry.test.ts); the I/O is src/lib/chat-usage-runtime.ts.
 *
 * Privacy: only counts, sizes, names, durations and outcomes are recorded — never message
 * text, prompts, tool arguments or results. Users are identified by account id, never email.
 * Content goes to telemetry only with Settings → Observability → "Record chat content"
 * (`otel_chat_content`, off by default), and then only to OTel, never to the database.
 *
 * Row kinds (all source "chat"):
 *  - `model`        one model call: tokens, cache tokens, cost, latency, time to first token,
 *                   error type, the number of messages sent. The only kind carrying tokens.
 *  - `tool`         one tool call: tool name, outcome (ok / error / awaiting_confirmation), duration.
 *  - `confirmation` a confirmation card: prepared, then approved or rejected, per tool.
 *  - `turn`         one turn — a user message or an approve/reject decision — with its
 *                   duration, error type and the history length it ended with.
 */
import type { Attributes } from "@opentelemetry/api";
import { errorTypeOf, genAiProviderName, usageAttributes, type GenAiUsage } from "./gen-ai-telemetry";
import { calculateCost, isSubscriptionProvider, requestCost, type TokenUsage } from "./token-cost";
import { parseCustomPricing, type CustomPricing } from "./custom-pricing";
import { buildGatewayAnalytics, type GatewayBucket, type GatewayModelRow, type GatewayUsageRow } from "./gateway-analytics";

/** The `source` of chat rows and the `ctm.source` attribute of every chat span and metric. */
export const CHAT_SOURCE = "chat";
/** `ctm.llm.feature` of the chat's model calls (the value the assistant has always used). */
export const CHAT_FEATURE = "assistant";
/** `gen_ai.agent.name` of a chat turn's `invoke_agent` span. */
export const CHAT_AGENT_NAME = "assistant";

export type ChatTurnKind = "message" | "decision";
export type ChatEventKind = "model" | "tool" | "confirmation" | "turn";
export type ChatToolOutcome = "ok" | "error" | "awaiting_confirmation";
export type ChatConfirmationOutcome = "prepared" | "approved" | "rejected";

/** OTel metric names (all tagged `ctm.source = "chat"`). */
export const CHAT_METRICS = {
  turns: "ctm.chat.turns",
  turnDuration: "ctm.chat.turn.duration",
  requests: "ctm.chat.requests",
  requestDuration: "ctm.chat.request.duration",
  timeToFirstToken: "ctm.chat.time_to_first_token",
  tokens: "ctm.chat.tokens",
  cost: "ctm.chat.cost",
  toolCalls: "ctm.chat.tool_calls",
  toolCallDuration: "ctm.chat.tool_call.duration",
  confirmations: "ctm.chat.confirmations",
  errors: "ctm.chat.errors",
} as const;

/** The connection a turn runs on (`customPricing`: its stored custom prices, JSON). */
export interface ChatProviderInfo {
  id: string;
  name: string;
  type: string;
  model?: string | null;
  customPricing?: string | null;
}

/** What every event of one turn shares. */
export interface ChatTurnMeta {
  turnId: string;
  turnKind: ChatTurnKind;
  conversationId: string;
  /** The signed-in account (null while sign-in is off). */
  userId: string | null;
  /** Null when a decision runs without a model (no provider available). */
  provider: ChatProviderInfo | null;
  /** The model asked for ("default" = the connection's own). */
  model: string | null;
}

export interface ChatModelCallEvent {
  kind: "model";
  usage: GenAiUsage;
  durationMs: number;
  /** Until the first streamed token; the whole call when the reply arrives in one piece. */
  timeToFirstTokenMs: number | null;
  /** Messages in the history sent with the call. */
  messageCount: number;
  errorType?: string;
}

export interface ChatToolCallEvent {
  kind: "tool";
  toolName: string;
  outcome: ChatToolOutcome;
  durationMs: number;
  errorType?: string;
}

export interface ChatConfirmationEvent {
  kind: "confirmation";
  toolName: string;
  outcome: ChatConfirmationOutcome;
  /** Approved: how long executing it took. */
  durationMs?: number;
  /** Approved but the execution failed. */
  errorType?: string;
}

export interface ChatTurnEvent {
  kind: "turn";
  durationMs: number;
  /** History length at the end of the turn. */
  messageCount: number | null;
  errorType?: string;
}

export type ChatEvent = ChatModelCallEvent | ChatToolCallEvent | ChatConfirmationEvent | ChatTurnEvent;

/** A chat row as written to `LlmGatewayUsage` (Prisma create data). */
export interface ChatUsageRowData {
  source: typeof CHAT_SOURCE;
  kind: ChatEventKind;
  format: "anthropic";
  providerId: string | null;
  providerName: string | null;
  providerType: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number | null;
  errorType: string | null;
  durationMs: number;
  userId: string | null;
  conversationId: string;
  turnId: string;
  turnKind: ChatTurnKind | null;
  toolName: string | null;
  outcome: string | null;
  messageCount: number | null;
  timeToFirstTokenMs: number | null;
}

/** The Messages API's usage in the app's convention: uncached input, cache reads/writes apart. */
export function chatTokenUsage(u: GenAiUsage): TokenUsage {
  return {
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    cacheReadTokens: u.cacheReadTokens ?? 0,
    cacheCreationTokens: u.cacheCreationTokens ?? 0,
    cacheCreation1hTokens: u.cacheCreation1hTokens ?? 0,
  };
}

/** The model a call is attributed to: the one that answered, else the one asked for. */
export function chatCallModel(meta: Pick<ChatTurnMeta, "model" | "provider">, usage: GenAiUsage): string | null {
  const asked = meta.model && meta.model !== "default" ? meta.model : meta.provider?.model?.trim() || null;
  return usage.responseModel ?? asked ?? null;
}

/**
 * Estimated cost of one chat model call — the same rules as tasks and the gateway: a metered
 * connection's call is priced per request (long-context tiers apply), custom prices beat the
 * built-in table, and a subscription CLI's has no cost (null; Analytics estimates it at API
 * prices separately). Null for an unpriced model.
 */
export function chatCallCost(provider: ChatProviderInfo | null, model: string | null, usage: GenAiUsage): number | null {
  if (!provider || !model) return null;
  const custom = parseCustomPricing(provider.customPricing);
  const tokens = chatTokenUsage(usage);
  return isSubscriptionProvider(provider.type) ? calculateCost(model, provider.type, tokens, custom) : requestCost(model, tokens, custom);
}

const ms = (n: number | undefined | null) => (n == null ? 0 : Math.max(0, Math.round(n)));

/** The `LlmGatewayUsage` row for one chat event. Holds no content. */
export function chatUsageRow(meta: ChatTurnMeta, event: ChatEvent): ChatUsageRowData {
  const base: ChatUsageRowData = {
    source: CHAT_SOURCE,
    kind: event.kind,
    format: "anthropic",
    providerId: meta.provider?.id ?? null,
    providerName: meta.provider?.name ?? null,
    providerType: meta.provider?.type ?? null,
    model: chatCallModel(meta, {}),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    estimatedCost: null,
    errorType: event.errorType ?? null,
    durationMs: ms(event.durationMs),
    userId: meta.userId,
    conversationId: meta.conversationId,
    turnId: meta.turnId,
    turnKind: null,
    toolName: null,
    outcome: null,
    messageCount: null,
    timeToFirstTokenMs: null,
  };
  switch (event.kind) {
    case "model": {
      const model = chatCallModel(meta, event.usage);
      const tokens = chatTokenUsage(event.usage);
      return {
        ...base,
        model,
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadTokens: tokens.cacheReadTokens ?? 0,
        cacheCreationTokens: tokens.cacheCreationTokens ?? 0,
        estimatedCost: chatCallCost(meta.provider, model, event.usage),
        messageCount: event.messageCount,
        timeToFirstTokenMs: event.timeToFirstTokenMs == null ? null : ms(event.timeToFirstTokenMs),
      };
    }
    case "tool":
    case "confirmation":
      return { ...base, toolName: event.toolName, outcome: event.outcome };
    case "turn":
      return { ...base, turnKind: meta.turnKind, messageCount: event.messageCount };
  }
}

/**
 * `error.type` of a failed chat turn or model call: a low-cardinality class, never the message.
 * The assistant's own errors get readable names; anything else falls back to errorTypeOf()
 * (an HTTP status, else the error's class).
 */
export function chatErrorType(err: unknown): string {
  const name = err && typeof err === "object" ? (err as { name?: unknown }).name : undefined;
  switch (name) {
    case "ModelRefusalError": return "refusal";
    case "ConversationClearedError": return "cancelled";
    case "AbortError": case "APIUserAbortError": return "cancelled";
    case "AssistantBusyError": return "busy";
    case "ActionNotPendingError": return "action_not_pending";
  }
  return errorTypeOf(err);
}

/**
 * What the assistant's loop reports while a turn runs (src/lib/assistant-runtime.ts). The
 * runtime implementation (ChatTurnRecorder, src/lib/chat-usage-runtime.ts) turns each call
 * into a span, metrics and a usage row; the loop uses a no-op one when nothing is recording.
 */
export interface ChatTurnTelemetry {
  /** Wraps one model call; `call` reports its first streamed token through `onFirstToken`. */
  modelCall<M extends { usage?: unknown; model?: string; stop_reason?: string | null }>(
    messageCount: number,
    call: (onFirstToken: () => void) => Promise<M>,
  ): Promise<M>;
  /** Wraps one tool call (or the execution of an approved action); `classify` reads its outcome. */
  toolCall<T>(
    call: { id?: string; name: string; input?: unknown },
    run: () => Promise<T>,
    classify: (result: T) => { outcome: ChatToolOutcome; errorType?: string; confirmation?: ChatConfirmationOutcome },
  ): Promise<T>;
  /** A confirmation card was prepared, approved or rejected. */
  confirmation(toolName: string, outcome: ChatConfirmationOutcome, extra?: { durationMs?: number; errorType?: string }): void;
  /** The history length the turn has reached (each save). */
  setMessageCount(count: number): void;
  /** The turn ended with an error event without throwing (e.g. too many tool rounds). */
  markError(errorType: string): void;
}

/** Records nothing: used when a turn runs outside traceChatTurn() (tests, scripts). */
export const NOOP_CHAT_TELEMETRY: ChatTurnTelemetry = {
  modelCall: (_count, call) => call(() => {}),
  toolCall: (_call, run) => run(),
  confirmation: () => {},
  setMessageCount: () => {},
  markError: () => {},
};

// ---------------------------------------------------------------------------
// OpenTelemetry attributes
// ---------------------------------------------------------------------------

/**
 * Attributes every chat span and metric carries. Low-cardinality only (no conversation or
 * user ids — those go on spans), so they are safe as metric dimensions.
 */
export function chatCommonAttributes(meta: Pick<ChatTurnMeta, "provider" | "model">): Attributes {
  const model = chatCallModel(meta, {});
  return {
    "ctm.source": CHAT_SOURCE,
    "ctm.llm.feature": CHAT_FEATURE,
    "gen_ai.provider.name": genAiProviderName(meta.provider?.type),
    ...(meta.provider ? { "ctm.provider.type": meta.provider.type, "ctm.provider.name": meta.provider.name } : {}),
    ...(model ? { "gen_ai.request.model": model } : {}),
  };
}

/** Span-only identity: the conversation and the account (by id, never email). */
function chatIdentityAttributes(meta: ChatTurnMeta): Attributes {
  return {
    "gen_ai.conversation.id": meta.conversationId,
    "ctm.chat.turn.id": meta.turnId,
    ...(meta.userId ? { "user.id": meta.userId } : {}),
  };
}

/** The turn's `invoke_agent assistant` span. It carries no usage: its `chat` children do. */
export function chatTurnSpanAttributes(meta: ChatTurnMeta): Attributes {
  return {
    ...chatCommonAttributes(meta),
    ...chatIdentityAttributes(meta),
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": CHAT_AGENT_NAME,
    "ctm.chat.turn.kind": meta.turnKind,
  };
}

/** What the turn span adds when it ends. */
export function chatTurnEndAttributes(e: { messageCount: number | null; modelCalls: number; toolCalls: number; errorType?: string }): Attributes {
  return {
    ...(e.messageCount != null ? { "ctm.chat.message_count": e.messageCount } : {}),
    "ctm.chat.model_calls": e.modelCalls,
    "ctm.chat.tool_calls": e.toolCalls,
    ...(e.errorType ? { "error.type": e.errorType } : {}),
  };
}

/** A model call's `chat <model>` span, once it has ended: usage, cost, latency. */
export function chatModelCallSpanAttributes(meta: ChatTurnMeta, e: ChatModelCallEvent): Attributes {
  const model = chatCallModel(meta, e.usage);
  const cost = chatCallCost(meta.provider, model, e.usage);
  return {
    ...chatCommonAttributes(meta),
    ...chatIdentityAttributes(meta),
    "gen_ai.operation.name": "chat",
    ...usageAttributes(e.usage),
    "ctm.chat.message_count": e.messageCount,
    ...(e.timeToFirstTokenMs != null ? { "ctm.chat.time_to_first_token_ms": ms(e.timeToFirstTokenMs) } : {}),
    ...(cost != null ? { "ctm.ai.cost.usd": cost } : {}),
    ...(e.errorType ? { "error.type": e.errorType } : {}),
  };
}

/** A tool call's `execute_tool <tool>` span. */
export function chatToolSpanAttributes(
  meta: ChatTurnMeta,
  call: { id?: string; name: string; outcome?: ChatToolOutcome; confirmation?: ChatConfirmationOutcome; errorType?: string },
): Attributes {
  return {
    ...chatCommonAttributes(meta),
    ...chatIdentityAttributes(meta),
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": call.name,
    "gen_ai.tool.type": "function",
    ...(call.id ? { "gen_ai.tool.call.id": call.id } : {}),
    ...(call.outcome ? { "ctm.chat.tool.outcome": call.outcome } : {}),
    ...(call.confirmation ? { "ctm.chat.confirmation.outcome": call.confirmation } : {}),
    ...(call.errorType ? { "error.type": call.errorType } : {}),
  };
}

/** Classifies a tool result for `ctm.chat.tool.outcome` (and `error.type` when it failed). */
export function chatToolOutcome(prepared: { kind: "confirm" } | { kind: "result"; isError: boolean }): { outcome: ChatToolOutcome; errorType?: string } {
  if (prepared.kind === "confirm") return { outcome: "awaiting_confirmation" };
  return prepared.isError ? { outcome: "error", errorType: "tool_error" } : { outcome: "ok" };
}

// ---------------------------------------------------------------------------
// Analytics (/analytics/chat)
// ---------------------------------------------------------------------------

/** A chat row as the Analytics page selects it. */
export interface ChatUsageRow {
  createdAt: Date;
  kind: string;
  providerId: string | null;
  providerName: string | null;
  providerType: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number | null;
  errorType: string | null;
  durationMs: number;
  userId: string | null;
  conversationId: string | null;
  turnId: string | null;
  turnKind: string | null;
  toolName: string | null;
  outcome: string | null;
  messageCount: number | null;
  timeToFirstTokenMs: number | null;
}

export interface ChatToolRow {
  toolName: string;
  calls: number;
  errors: number;
  /** Calls that stopped for a confirmation card. */
  awaitingConfirmation: number;
  avgDurationMs: number | null;
  prepared: number;
  approved: number;
  rejected: number;
  /** approved / (approved + rejected); null before any decision. */
  approvalRate: number | null;
}

export interface ChatUserRow {
  /** Null = requests made while sign-in was off. */
  userId: string | null;
  name: string;
  conversations: number;
  messages: number;
  modelCalls: number;
  tokens: number;
  cost: number;
}

export interface ChatActivityBucket {
  key: string;
  label: string;
  conversations: number;
  messages: number;
  toolCalls: number;
  errors: number;
}

export interface ChatTotals {
  conversations: number;
  /** User messages sent (message turns). */
  messages: number;
  /** Approve/reject decisions that ran a turn. */
  decisions: number;
  turns: number;
  turnErrors: number;
  /** turnErrors / turns; null with no turns. */
  errorRate: number | null;
  modelCalls: number;
  modelCallErrors: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  billedCost: number;
  /** Billed plus subscription usage priced at API rates (see gateway-analytics.ts). */
  estimatedCost: number;
  subscriptionEquivalentCost: number;
  avgTurnDurationMs: number | null;
  p95TurnDurationMs: number | null;
  avgModelDurationMs: number | null;
  avgTimeToFirstTokenMs: number | null;
  p95TimeToFirstTokenMs: number | null;
  toolCalls: number;
  toolErrors: number;
  confirmationsPrepared: number;
  confirmationsApproved: number;
  confirmationsRejected: number;
  approvalRate: number | null;
}

export interface ChatAnalytics {
  totals: ChatTotals;
  /** Model calls per day: tokens, cost, errors (the gateway's bucket shape, so its charts fit). */
  daily: GatewayBucket[];
  /** Conversations, messages, tool calls and failed turns per day. */
  activity: ChatActivityBucket[];
  /** By provider connection and model. */
  byModel: GatewayModelRow[];
  byTool: ChatToolRow[];
  byUser: ChatUserRow[];
  /** Failed turns by error type, most frequent first. */
  errorsByType: { errorType: string; count: number }[];
}

/** Nearest-rank percentile (`p` in 0–1) of unsorted values; null when empty. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1];
}

const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const pad = (n: number) => n.toString().padStart(2, "0");

/**
 * Aggregates chat rows (source "chat") for the Analytics → Chat tab. Tokens and cost come
 * from model rows only, through buildGatewayAnalytics() so subscription usage gets the same
 * API-price estimate as gateway traffic. `userNames` labels accounts (id → display name).
 */
export function buildChatAnalytics(
  rows: ChatUsageRow[],
  now: Date = new Date(),
  pricingByProvider?: ReadonlyMap<string, CustomPricing>,
  userNames?: ReadonlyMap<string, string>,
): ChatAnalytics {
  const modelRows = rows.filter((r) => r.kind === "model");
  // Reuse the gateway's aggregation for tokens/cost/model breakdowns; the user takes the API key's place.
  const g = buildGatewayAnalytics(
    modelRows.map<GatewayUsageRow>((r) => ({
      ...r,
      apiKeyId: r.userId ?? "",
      apiKeyName: r.userId ? userNames?.get(r.userId) ?? r.userId : "Signed out",
      format: "anthropic",
    })),
    now,
    pricingByProvider,
  );
  const costByUser = new Map(g.byApiKey.map((k) => [k.apiKeyId, k]));

  const conversations = new Set<string>();
  const turnDurations: number[] = [];
  const ttfts: number[] = [];
  const errorTypes = new Map<string, number>();
  const tools = new Map<string, ChatToolRow & { durationSum: number; durationCount: number }>();
  const users = new Map<string, ChatUserRow & { convs: Set<string> }>();
  const activity = new Map<string, ChatActivityBucket & { convs: Set<string> }>();
  let messages = 0, decisions = 0, turns = 0, turnErrors = 0, toolCalls = 0, toolErrors = 0;
  let prepared = 0, approved = 0, rejected = 0;

  const toolRow = (name: string) => {
    let t = tools.get(name);
    if (!t) {
      t = { toolName: name, calls: 0, errors: 0, awaitingConfirmation: 0, avgDurationMs: null, prepared: 0, approved: 0, rejected: 0, approvalRate: null, durationSum: 0, durationCount: 0 };
      tools.set(name, t);
    }
    return t;
  };
  const userRow = (userId: string | null) => {
    const key = userId ?? "";
    let u = users.get(key);
    if (!u) {
      u = { userId, name: userId ? userNames?.get(userId) ?? userId : "Signed out", conversations: 0, messages: 0, modelCalls: 0, tokens: 0, cost: 0, convs: new Set() };
      users.set(key, u);
    }
    return u;
  };
  const dayRow = (d: Date) => {
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    let b = activity.get(key);
    if (!b) {
      b = { key, label: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`, conversations: 0, messages: 0, toolCalls: 0, errors: 0, convs: new Set() };
      activity.set(key, b);
    }
    return b;
  };

  for (const r of rows) {
    const created = new Date(r.createdAt);
    const day = dayRow(created);
    const user = userRow(r.userId);
    if (r.conversationId) {
      conversations.add(r.conversationId);
      day.convs.add(r.conversationId);
      user.convs.add(r.conversationId);
    }
    switch (r.kind) {
      case "turn":
        turns += 1;
        if (r.turnKind === "decision") decisions += 1;
        else {
          messages += 1;
          day.messages += 1;
          user.messages += 1;
        }
        turnDurations.push(r.durationMs);
        if (r.errorType) {
          turnErrors += 1;
          day.errors += 1;
          errorTypes.set(r.errorType, (errorTypes.get(r.errorType) ?? 0) + 1);
        }
        break;
      case "model":
        user.modelCalls += 1;
        user.tokens += r.inputTokens + r.outputTokens;
        if (r.timeToFirstTokenMs != null && !r.errorType) ttfts.push(r.timeToFirstTokenMs);
        break;
      case "tool": {
        const t = toolRow(r.toolName ?? "unknown");
        t.calls += 1;
        toolCalls += 1;
        day.toolCalls += 1;
        if (r.outcome === "error" || r.errorType) {
          t.errors += 1;
          toolErrors += 1;
        }
        if (r.outcome === "awaiting_confirmation") t.awaitingConfirmation += 1;
        t.durationSum += r.durationMs;
        t.durationCount += 1;
        break;
      }
      case "confirmation": {
        const t = toolRow(r.toolName ?? "unknown");
        if (r.outcome === "prepared") { t.prepared += 1; prepared += 1; }
        else if (r.outcome === "approved") { t.approved += 1; approved += 1; }
        else if (r.outcome === "rejected") { t.rejected += 1; rejected += 1; }
        break;
      }
    }
  }

  for (const u of users.values()) {
    u.conversations = u.convs.size;
    u.cost = costByUser.get(u.userId ?? "")?.cost ?? 0;
  }

  const gt = g.totals;
  return {
    totals: {
      conversations: conversations.size,
      messages,
      decisions,
      turns,
      turnErrors,
      errorRate: turns ? turnErrors / turns : null,
      modelCalls: gt.requests,
      modelCallErrors: gt.errors,
      inputTokens: gt.inputTokens,
      outputTokens: gt.outputTokens,
      tokens: gt.tokens,
      cacheReadTokens: gt.cacheReadTokens,
      cacheCreationTokens: gt.cacheCreationTokens,
      billedCost: gt.billedCost,
      estimatedCost: gt.estimatedCost,
      subscriptionEquivalentCost: gt.subscriptionEquivalentCost,
      avgTurnDurationMs: avg(turnDurations),
      p95TurnDurationMs: percentile(turnDurations, 0.95),
      avgModelDurationMs: gt.avgDurationMs,
      avgTimeToFirstTokenMs: avg(ttfts),
      p95TimeToFirstTokenMs: percentile(ttfts, 0.95),
      toolCalls,
      toolErrors,
      confirmationsPrepared: prepared,
      confirmationsApproved: approved,
      confirmationsRejected: rejected,
      approvalRate: approved + rejected ? approved / (approved + rejected) : null,
    },
    daily: g.daily,
    activity: Array.from(activity.values())
      .map(({ convs, ...b }) => ({ ...b, conversations: convs.size }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    byModel: g.byModel,
    byTool: Array.from(tools.values())
      .map(({ durationSum, durationCount, ...t }) => ({
        ...t,
        avgDurationMs: durationCount ? durationSum / durationCount : null,
        approvalRate: t.approved + t.rejected ? t.approved / (t.approved + t.rejected) : null,
      }))
      .sort((a, b) => b.calls - a.calls || b.prepared - a.prepared || a.toolName.localeCompare(b.toolName)),
    byUser: Array.from(users.values())
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- drops the internal set
      .map(({ convs: _convs, ...u }) => u)
      .filter((u) => u.conversations > 0 || u.modelCalls > 0)
      .sort((a, b) => b.tokens - a.tokens || b.messages - a.messages),
    errorsByType: Array.from(errorTypes.entries())
      .map(([errorType, count]) => ({ errorType, count }))
      .sort((a, b) => b.count - a.count),
  };
}

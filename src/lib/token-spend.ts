/**
 * "Token spend by source" for /analytics: tokens and estimated cost spent by task runs
 * (the `Task` row totals the worker writes) versus requests through the OpenAI /
 * Anthropic-compatible LLM gateway (`LlmGatewayUsage` rows, source "gateway") versus the
 * in-app assistant chat (`LlmGatewayUsage` model-call rows, source "chat"). Pure — the page does the
 * queries and hands the rows in — so it's unit-tested in __tests__/token-spend.test.ts.
 *
 * Tokens are input + output for every source; gateway and chat cache reads/writes are reported
 * separately because task totals don't carry them, so mixing them in would skew the split.
 */

export type SpendSource = "tasks" | "gateway" | "chat";

export interface TaskSpendRow {
  createdAt: Date;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCost: number | null;
}

export interface GatewaySpendRow {
  createdAt: Date;
  apiKeyId: string;
  apiKeyName: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number | null;
  errorType: string | null;
}

/** One chat model call (an `LlmGatewayUsage` row with source "chat", kind "model"). */
export interface ChatSpendRow {
  createdAt: Date;
  conversationId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number | null;
}

export interface SourceTotals {
  source: SpendSource;
  label: string;
  /** Tasks run / gateway requests made / chat model calls made. */
  count: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cost: number;
  /** Share of all tokens in range, 0–1 (0 when nothing was spent). */
  share: number;
}

export interface DailySpendRow {
  /** Sortable YYYY-MM-DD (local time). */
  day: string;
  /** MM/DD, matching the page's other daily charts. */
  date: string;
  tasks: number;
  gateway: number;
  chat: number;
  tasksCost: number;
  gatewayCost: number;
  chatCost: number;
}

export interface ApiKeySpendRow {
  apiKeyId: string;
  name: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  tokens: number;
  cost: number;
}

export interface TokenSpendBreakdown {
  /** Task runs, LLM gateway, chat — always in this order. */
  sources: [SourceTotals, SourceTotals, SourceTotals];
  totalTokens: number;
  totalCost: number;
  gatewayCacheReadTokens: number;
  gatewayCacheCreationTokens: number;
  chatCacheReadTokens: number;
  chatCacheCreationTokens: number;
  /** Distinct chat conversations with at least one model call in range. */
  chatConversations: number;
  daily: DailySpendRow[];
  byApiKey: ApiKeySpendRow[];
}

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

function dayKey(d: Date): { day: string; date: string } {
  const date = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return { day: `${d.getFullYear()}-${date.replace("/", "-")}`, date };
}

export function buildTokenSpendBreakdown(tasks: TaskSpendRow[], gateway: GatewaySpendRow[], chat: ChatSpendRow[] = []): TokenSpendBreakdown {
  const tasksTotals: SourceTotals = { source: "tasks", label: "Task runs", count: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cost: 0, share: 0 };
  const gatewayTotals: SourceTotals = { source: "gateway", label: "LLM gateway", count: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cost: 0, share: 0 };
  const chatTotals: SourceTotals = { source: "chat", label: "Chat", count: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cost: 0, share: 0 };
  const conversations = new Set<string>();
  let chatCacheRead = 0;
  let chatCacheCreation = 0;
  const daily = new Map<string, DailySpendRow>();
  const keys = new Map<string, ApiKeySpendRow>();
  let cacheRead = 0;
  let cacheCreation = 0;

  const dayRow = (d: Date): DailySpendRow => {
    const { day, date } = dayKey(new Date(d));
    let row = daily.get(day);
    if (!row) {
      row = { day, date, tasks: 0, gateway: 0, chat: 0, tasksCost: 0, gatewayCost: 0, chatCost: 0 };
      daily.set(day, row);
    }
    return row;
  };

  for (const t of tasks) {
    const input = t.inputTokens ?? 0;
    const output = t.outputTokens ?? 0;
    const cost = t.estimatedCost ?? 0;
    tasksTotals.count += 1;
    tasksTotals.inputTokens += input;
    tasksTotals.outputTokens += output;
    tasksTotals.cost += cost;
    const row = dayRow(t.createdAt);
    row.tasks += input + output;
    row.tasksCost += cost;
  }

  for (const g of gateway) {
    const cost = g.estimatedCost ?? 0;
    const tokens = g.inputTokens + g.outputTokens;
    gatewayTotals.count += 1;
    gatewayTotals.inputTokens += g.inputTokens;
    gatewayTotals.outputTokens += g.outputTokens;
    gatewayTotals.cost += cost;
    cacheRead += g.cacheReadTokens;
    cacheCreation += g.cacheCreationTokens;
    const row = dayRow(g.createdAt);
    row.gateway += tokens;
    row.gatewayCost += cost;

    let k = keys.get(g.apiKeyId);
    if (!k) {
      k = { apiKeyId: g.apiKeyId, name: g.apiKeyName, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, tokens: 0, cost: 0 };
      keys.set(g.apiKeyId, k);
    }
    k.name = g.apiKeyName; // newest snapshot wins when rows arrive oldest-first
    k.requests += 1;
    if (g.errorType) k.errors += 1;
    k.inputTokens += g.inputTokens;
    k.outputTokens += g.outputTokens;
    k.cacheReadTokens += g.cacheReadTokens;
    k.cacheCreationTokens += g.cacheCreationTokens;
    k.tokens += tokens;
    k.cost += cost;
  }

  for (const c of chat) {
    const cost = c.estimatedCost ?? 0;
    chatTotals.count += 1;
    chatTotals.inputTokens += c.inputTokens;
    chatTotals.outputTokens += c.outputTokens;
    chatTotals.cost += cost;
    chatCacheRead += c.cacheReadTokens;
    chatCacheCreation += c.cacheCreationTokens;
    if (c.conversationId) conversations.add(c.conversationId);
    const row = dayRow(c.createdAt);
    row.chat += c.inputTokens + c.outputTokens;
    row.chatCost += cost;
  }

  const sources: [SourceTotals, SourceTotals, SourceTotals] = [tasksTotals, gatewayTotals, chatTotals];
  for (const s of sources) s.tokens = s.inputTokens + s.outputTokens;
  const totalTokens = sources.reduce((n, s) => n + s.tokens, 0);
  if (totalTokens > 0) for (const s of sources) s.share = s.tokens / totalTokens;

  return {
    sources,
    totalTokens,
    totalCost: sources.reduce((n, s) => n + s.cost, 0),
    gatewayCacheReadTokens: cacheRead,
    gatewayCacheCreationTokens: cacheCreation,
    chatCacheReadTokens: chatCacheRead,
    chatCacheCreationTokens: chatCacheCreation,
    chatConversations: conversations.size,
    daily: Array.from(daily.values()).sort((a, b) => a.day.localeCompare(b.day)),
    byApiKey: Array.from(keys.values()).sort((a, b) => b.tokens - a.tokens || b.requests - a.requests),
  };
}

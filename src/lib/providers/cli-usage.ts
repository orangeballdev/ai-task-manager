/**
 * Token usage and cost of a Claude CLI (`claude -p --output-format stream-json`) run.
 * Pure, unit-tested in __tests__/cli-usage.test.ts.
 *
 * What the stream reports (checked against Claude Code 2.1):
 * - One `assistant` event per *content block*, each repeating the whole response's usage,
 *   so summing events counts a response once per block. Responses are deduplicated by
 *   `message.id`. Their `output_tokens` is only what had streamed so far, so the live
 *   figure runs a little low until the result arrives.
 * - The final `result` event's `usage` covers the main conversation only. `modelUsage`
 *   covers every model call the CLI made (background housekeeping calls and subagents
 *   too), per model, with the 5-minute / 1-hour cache-write split and the CLI's own
 *   `costUSD`. That is the complete figure, so it wins whenever it is there.
 * - Claude Code writes its prompt cache with the 1-hour TTL (2x input, not 1.25x).
 */
import { CostMeter, addUsage, findPricing, usageCost, ZERO_USAGE, type TokenUsage } from "../token-cost";
import { findCustomPrice, type CustomPricing } from "../custom-pricing";

export interface CliApiUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null;
}

export interface CliModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreationEphemeral1hInputTokens?: number;
  costUSD?: number;
}

export function fromCliApiUsage(u: CliApiUsage | null | undefined): TokenUsage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheCreationTokens: u?.cache_creation_input_tokens ?? 0,
    cacheCreation1hTokens: u?.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  };
}

function fromModelUsage(m: CliModelUsage): TokenUsage {
  return {
    inputTokens: m.inputTokens ?? 0,
    outputTokens: m.outputTokens ?? 0,
    cacheReadTokens: m.cacheReadInputTokens ?? 0,
    cacheCreationTokens: m.cacheCreationInputTokens ?? 0,
    cacheCreation1hTokens: m.cacheCreationEphemeral1hInputTokens ?? 0,
  };
}

/** `result.modelUsage` per model, in our field names (telemetry's background-usage remainder). */
export function cliModelUsageByModel(modelUsage: Record<string, CliModelUsage>): Record<string, TokenUsage> {
  const out: Record<string, TokenUsage> = {};
  for (const [model, m] of Object.entries(modelUsage)) if (m) out[model] = fromModelUsage(m);
  return out;
}

/**
 * Totals and API-price cost from `result.modelUsage`. Each model is priced from our own
 * table, except where only the CLI can price it right: a model with a long-context tier
 * (decided per request, which a per-model sum can't show) or one we have no row for —
 * there the CLI's own `costUSD` is used. Null cost when neither can price a model.
 * A provider's custom price (`custom`) always wins, since it is what the user says they pay.
 */
export function modelUsageTotals(modelUsage: Record<string, CliModelUsage>, custom?: CustomPricing | null): { usage: TokenUsage; costUsd: number | null } {
  let usage: TokenUsage = { ...ZERO_USAGE };
  let cost: number | null = 0;
  for (const [model, m] of Object.entries(modelUsage)) {
    if (!m) continue;
    const u = fromModelUsage(m);
    usage = addUsage(usage, u);
    if (findCustomPrice(custom, model)) {
      const own = usageCost(model, u, custom);
      cost = cost == null || own == null ? null : cost + own;
      continue;
    }
    const pricing = findPricing(model);
    const cliCost = typeof m.costUSD === "number" && Number.isFinite(m.costUSD) ? m.costUSD : null;
    const ours = pricing && !pricing.longContext ? usageCost(model, u) : null;
    const modelCost = ours ?? cliCost ?? (pricing ? usageCost(model, u) : null);
    cost = cost == null || modelCost == null ? null : cost + modelCost;
  }
  return { usage, costUsd: cost };
}

/** Follows a CLI run's stream and answers "what has this run used / cost so far". */
export class CliUsageTracker {
  /** Latest usage per response id (max of each field — later events of a response only grow). */
  private responses = new Map<string, { model?: string; usage: TokenUsage }>();
  private anonymous = 0;
  private final: { usage: TokenUsage; costUsd: number | null } | null = null;

  constructor(private readonly fallbackModel?: string, private readonly custom?: CustomPricing | null) {}

  /** Records an `assistant` event. Returns true when it changed the totals. */
  assistant(id: string | undefined, model: string | undefined, raw: CliApiUsage | undefined): boolean {
    if (!raw) return false;
    const key = id ?? `anon-${this.anonymous++}`;
    const next = fromCliApiUsage(raw);
    const prev = this.responses.get(key);
    if (prev) {
      const merged: TokenUsage = {
        inputTokens: Math.max(prev.usage.inputTokens, next.inputTokens),
        outputTokens: Math.max(prev.usage.outputTokens, next.outputTokens),
        cacheReadTokens: Math.max(prev.usage.cacheReadTokens ?? 0, next.cacheReadTokens ?? 0),
        cacheCreationTokens: Math.max(prev.usage.cacheCreationTokens ?? 0, next.cacheCreationTokens ?? 0),
        cacheCreation1hTokens: Math.max(prev.usage.cacheCreation1hTokens ?? 0, next.cacheCreation1hTokens ?? 0),
      };
      const changed = (Object.keys(merged) as (keyof TokenUsage)[]).some((k) => merged[k] !== prev.usage[k]);
      this.responses.set(key, { model: model ?? prev.model, usage: merged });
      return changed;
    }
    this.responses.set(key, { model, usage: next });
    return true;
  }

  /** Records the final `result` event. */
  result(usage: CliApiUsage | undefined, modelUsage: Record<string, CliModelUsage> | undefined, model?: string): void {
    if (modelUsage && Object.keys(modelUsage).length > 0) {
      this.final = modelUsageTotals(modelUsage, this.custom);
    } else if (usage) {
      // No per-model breakdown (older CLI): the main conversation's totals, priced as a sum.
      const u = fromCliApiUsage(usage);
      this.final = { usage: u, costUsd: usageCost(model ?? this.fallbackModel, u, this.custom) };
    }
  }

  private streamed(): { usage: TokenUsage; costUsd: number | null } {
    const meter = new CostMeter(this.custom);
    for (const r of this.responses.values()) meter.add(r.model ?? this.fallbackModel, r.usage);
    return { usage: meter.usage, costUsd: meter.cost };
  }

  /** The best figure available now: the result's once it has arrived, else what has streamed. */
  current(): { usage: TokenUsage; costUsd: number | null } {
    return this.final ?? this.streamed();
  }

  get hasUsage(): boolean {
    return this.final !== null || this.responses.size > 0;
  }
}

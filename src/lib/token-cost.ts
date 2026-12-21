// Token pricing and cost accounting, in USD per million tokens (MTok).
//
// Current models only, matching the dropdown in src/lib/models.ts. When a model is
// replaced, replace its row here too. An ID with no row (an older model) gets no
// price at all rather than a guessed one; costs already stored on finished tasks are
// unaffected.
//
// Sources (checked 2026-12-01): https://platform.claude.com/docs/en/about-claude/pricing
// and https://developers.openai.com/api/docs/pricing (standard tier).
//
// Usage everywhere in the app follows Anthropic's convention: `inputTokens` is the
// *uncached* part of the prompt, and cache reads/writes are counted separately. OpenAI
// reports `prompt_tokens` with the cached part included; the OpenAI-side code subtracts
// it before usage gets here (see `fromOpenAIUsage()`).
//
// A provider can override any model's price (`AIProvider.customPricing`, see
// custom-pricing.ts). Every pricing function here takes that map as an optional last
// argument; a custom price beats the table, and a model without one is priced as before.

import { findCustomPrice, type CustomModelPrice, type CustomPricing } from "./custom-pricing";

/** Per-MTok rates for one pricing tier. */
export interface PriceRates {
  input: number;
  output: number;
  /** Cache hits / refreshes. */
  cacheRead: number;
  /** Cache writes with the default 5-minute TTL (Anthropic: 1.25x input). */
  cacheWrite5m: number;
  /** Cache writes with the 1-hour TTL (Anthropic: 2x input). Claude Code writes with this one. */
  cacheWrite1h: number;
}

export interface ModelPricing extends PriceRates {
  /**
   * A higher tier for requests whose prompt (uncached input + cache reads + cache writes)
   * is over `abovePromptTokens`. It is decided per request, so it can only be applied
   * exactly where per-request usage is known (see `requestCost()`).
   */
  longContext?: { abovePromptTokens: number } & PriceRates;
}

export interface TokenUsage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  /** All cache writes (5-minute and 1-hour). */
  cacheCreationTokens?: number;
  /** The part of `cacheCreationTokens` written with the 1-hour TTL; the rest is 5-minute. */
  cacheCreation1hTokens?: number;
}

/** Anthropic rates: cache writes are 1.25x (5m) / 2x (1h) input; cache reads vary by model. */
function anthropic(input: number, output: number, cacheRead: number): PriceRates {
  return { input, output, cacheRead, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2 };
}

/** OpenAI rates: caching is automatic and writes cost nothing extra. */
function openai(input: number, cachedInput: number, output: number): PriceRates {
  return { input, output, cacheRead: cachedInput, cacheWrite5m: input, cacheWrite1h: input };
}

const MODEL_PRICING: Record<string, ModelPricing> = {
  // Anthropic Claude models
  "claude-fable-5-2": anthropic(8, 40, 0.2),
  "claude-mythos-5-2": anthropic(8, 40, 0.2),
  "claude-opus-5-6": anthropic(4, 20, 0.2),
  "claude-sonnet-5-6": anthropic(2, 10, 0.1),
  "claude-opus-5-5": anthropic(4, 20, 0.2),
  "claude-sonnet-5-5": anthropic(2, 10, 0.1),
  "claude-haiku-5-5": {
    ...anthropic(0.1, 0.5, 0.01),
    longContext: { abovePromptTokens: 100_000, ...anthropic(0.5, 2.5, 0.05) },
  },
  // OpenAI models
  "gpt-4o": openai(2.5, 1.25, 10),
  "gpt-4o-mini": openai(0.15, 0.075, 0.6),
  "gpt-4.1": openai(2, 0.5, 8),
  "gpt-4.1-mini": openai(0.4, 0.1, 1.6),
  "o3": openai(2, 0.5, 8),
  // o4-mini is no longer on OpenAI's price list, so it has no row.
  "gpt-5.6-sol": { ...openai(5, 0.5, 30), longContext: { abovePromptTokens: 272_000, ...openai(10, 1, 45) } },
  "gpt-5.6-terra": { ...openai(2, 0.2, 12), longContext: { abovePromptTokens: 272_000, ...openai(4, 0.4, 18) } },
  "gpt-5.6-luna": { ...openai(0.2, 0.02, 1.2), longContext: { abovePromptTokens: 272_000, ...openai(0.4, 0.04, 1.8) } },
  "gpt-5.5": { ...openai(5, 0.5, 30), longContext: { abovePromptTokens: 272_000, ...openai(10, 1, 45) } },
  "gpt-5.4": { ...openai(2.5, 0.25, 15), longContext: { abovePromptTokens: 272_000, ...openai(5, 0.5, 22.5) } },
  "gpt-5.3-codex": openai(1.75, 0.175, 14),
};

/** A custom price as table-shaped rates: flat (no long-context tier), cache rates default to input. */
function customRates(p: CustomModelPrice): ModelPricing {
  const write = p.cacheWrite ?? p.input;
  return { input: p.input, output: p.output, cacheRead: p.cacheRead ?? p.input, cacheWrite5m: write, cacheWrite1h: write };
}

/**
 * The price for a model: the provider's custom price when `custom` has one, else the
 * built-in table. Null when neither knows the model.
 */
export function findPricing(model: string | null | undefined, custom?: CustomPricing | null): ModelPricing | null {
  if (!model) return null;
  const own = findCustomPrice(custom, model);
  if (own) return customRates(own);
  // "claude-opus-5-5[1m]" (Claude Code's context-window suffix) prices like the base ID.
  const normalized = model.toLowerCase().replace(/\[[^\]]*\]$/, "").trim();
  if (MODEL_PRICING[normalized]) return MODEL_PRICING[normalized];
  // A dated or suffixed form of a listed ID (e.g. "gpt-4o-2024-08-06"). Only this
  // direction: a shorter, older ID such as "claude-opus-5" must not borrow the price of
  // "claude-opus-5-5". Longest key first so "gpt-4o-mini" wins over "gpt-4o".
  const keys = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(`${key}-`)) return MODEL_PRICING[key];
  }
  return null;
}

/** Everything the model read for one request: uncached input plus cache reads and writes. */
export function promptTokens(u: TokenUsage): number {
  return u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0);
}

function priceWith(rates: PriceRates, u: TokenUsage): number {
  const write = Math.max(u.cacheCreationTokens ?? 0, 0);
  const write1h = Math.min(Math.max(u.cacheCreation1hTokens ?? 0, 0), write);
  return (
    u.inputTokens * rates.input +
    u.outputTokens * rates.output +
    (u.cacheReadTokens ?? 0) * rates.cacheRead +
    (write - write1h) * rates.cacheWrite5m +
    write1h * rates.cacheWrite1h
  ) / 1_000_000;
}

/**
 * Cost of ONE model request at API prices, using the long-context tier when this
 * request's prompt is over the model's threshold. Null when the model has no price.
 */
export function requestCost(model: string | null | undefined, u: TokenUsage, custom?: CustomPricing | null): number | null {
  const pricing = findPricing(model, custom);
  if (!pricing) return null;
  const tier = pricing.longContext && promptTokens(u) > pricing.longContext.abovePromptTokens
    ? pricing.longContext
    : pricing;
  return priceWith(tier, u);
}

/**
 * Cost of usage summed over many requests, at API prices. The long-context tier can't be
 * told apart in a sum, so this uses the base rates; prefer `requestCost()` per request
 * (or a `CostMeter`) wherever per-request usage is available.
 */
export function usageCost(model: string | null | undefined, u: TokenUsage, custom?: CustomPricing | null): number | null {
  const pricing = findPricing(model, custom);
  return pricing ? priceWith(pricing, u) : null;
}

/** Subscription CLIs (Claude, Codex): no per-token billing, so their cost is an API-price estimate. */
export function isSubscriptionProvider(providerType: string | null | undefined): boolean {
  return providerType === "cli" || providerType === "codex-cli";
}

/**
 * What a metered provider actually bills for this usage (summed, base tier). Null for
 * subscription CLIs — any price there would be fiction — and for unpriced models.
 */
export function calculateCost(model: string, provider: string, u: TokenUsage, custom?: CustomPricing | null): number | null {
  if (isSubscriptionProvider(provider)) return null;
  return usageCost(model, u, custom);
}

/**
 * Cost of a run (or part of one, e.g. a team stage) the way the task page reports it:
 * metered providers are priced directly, subscription CLIs (Claude, Codex) are an
 * estimate at API prices, and an unknown model is null. `knownCost` is a cost the run
 * already worked out per request (stored on a team stage), which beats re-pricing the sum.
 */
export function estimateRunCost(
  model: string | null,
  providerType: string | null,
  u: TokenUsage,
  knownCost?: number | null,
  custom?: CustomPricing | null,
): { cost: number; atApiPricing: boolean } | null {
  if (!providerType) return null;
  const cost = knownCost ?? usageCost(model, u, custom);
  return cost == null ? null : { cost, atApiPricing: isSubscriptionProvider(providerType) };
}

export function addUsage(a: TokenUsage, b: Partial<TokenUsage>): TokenUsage {
  return {
    inputTokens: a.inputTokens + (b.inputTokens ?? 0),
    outputTokens: a.outputTokens + (b.outputTokens ?? 0),
    cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
    cacheCreationTokens: (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0),
    cacheCreation1hTokens: (a.cacheCreation1hTokens ?? 0) + (b.cacheCreation1hTokens ?? 0),
  };
}

export const ZERO_USAGE: TokenUsage = Object.freeze({
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0,
}) as TokenUsage;

/** OpenAI `prompt_tokens` includes the cached part; split it into the app's convention. */
export function fromOpenAIUsage(promptTokensIncludingCached: number, cachedTokens: number, completionTokens: number): TokenUsage {
  const cached = Math.max(0, Math.min(cachedTokens, promptTokensIncludingCached));
  return {
    inputTokens: promptTokensIncludingCached - cached,
    outputTokens: completionTokens,
    cacheReadTokens: cached,
  };
}

/**
 * Accumulates usage and API-price cost request by request, so the long-context tier is
 * applied per request. `cost` is null when any request used a model with no price —
 * a partial sum would read as the whole cost.
 */
export class CostMeter {
  private total: TokenUsage = { ...ZERO_USAGE };
  private costSum = 0;
  private unpriced = false;

  /** `custom`: the provider's custom prices, which beat the built-in table. */
  constructor(private readonly custom?: CustomPricing | null) {}

  add(model: string | null | undefined, u: TokenUsage): void {
    this.total = addUsage(this.total, u);
    const c = requestCost(model, u, this.custom);
    if (c == null) {
      if (u.inputTokens || u.outputTokens || u.cacheReadTokens || u.cacheCreationTokens) this.unpriced = true;
    } else {
      this.costSum += c;
    }
  }

  get usage(): TokenUsage {
    return { ...this.total };
  }

  get cost(): number | null {
    return this.unpriced ? null : this.costSum;
  }
}

export function formatCost(cost: number): string {
  if (cost < 0.01) return `$${cost.toFixed(5)}`;
  if (cost < 1) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

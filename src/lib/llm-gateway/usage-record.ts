/**
 * Persists one LLM gateway request's token usage as an `LlmGatewayUsage` row, so /analytics
 * can compare gateway spend with task-run spend (see src/lib/token-spend.ts). Called by
 * `GatewayCall` when a request ends. Fire-and-forget: a DB error is logged, never thrown,
 * because bookkeeping must not break a response the client is already reading.
 */
import { prisma } from "@/lib/db";
import { calculateCost, fromOpenAIUsage, requestCost, isSubscriptionProvider, type TokenUsage } from "@/lib/token-cost";
import { parseCustomPricing } from "@/lib/custom-pricing";
import type { GenAiUsage } from "@/lib/gen-ai-telemetry";

export interface GatewayUsageRecord {
  apiKey: { id: string; name: string };
  format: string;
  /** `customPricing`: the provider's stored custom prices (JSON), which beat the built-in table. */
  provider: { id: string; name: string; type: string; customPricing?: string | null };
  model?: string;
  usage: GenAiUsage;
  errorType?: string;
  durationMs: number;
}

/**
 * The request's usage in the app's convention (src/lib/token-cost.ts): uncached input, with
 * cache reads/writes apart. The OpenAI format's `prompt_tokens` includes the cached part, so
 * it is split out here; Anthropic's `input_tokens` already excludes it.
 */
export function gatewayTokenUsage(format: string, u: GatewayUsageRecord["usage"]): TokenUsage {
  if (format === "openai") {
    return fromOpenAIUsage(u.inputTokens ?? 0, u.cacheReadTokens ?? 0, u.outputTokens ?? 0);
  }
  return {
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    cacheReadTokens: u.cacheReadTokens ?? 0,
    cacheCreationTokens: u.cacheCreationTokens ?? 0,
    cacheCreation1hTokens: u.cacheCreation1hTokens ?? 0,
  };
}

export function recordGatewayUsage(r: GatewayUsageRecord): void {
  const usage = gatewayTokenUsage(r.format, r.usage);
  const model = r.usage.responseModel ?? r.model ?? null;
  // Same rule as tasks: subscription CLIs have no per-token billing (calculateCost → null).
  // A metered request is one model call, so it is priced per request (long-context tiers).
  const custom = parseCustomPricing(r.provider.customPricing);
  const estimatedCost = model && !isSubscriptionProvider(r.provider.type)
    ? requestCost(model, usage, custom)
    : model ? calculateCost(model, r.provider.type, usage, custom) : null;
  prisma.llmGatewayUsage
    .create({
      data: {
        apiKeyId: r.apiKey.id,
        apiKeyName: r.apiKey.name,
        format: r.format,
        providerId: r.provider.id,
        providerName: r.provider.name,
        providerType: r.provider.type,
        model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheCreationTokens: usage.cacheCreationTokens ?? 0,
        estimatedCost,
        errorType: r.errorType ?? null,
        durationMs: Math.max(0, Math.round(r.durationMs)),
      },
    })
    .catch((err: unknown) => {
      console.error("[llm-gateway] failed to record usage:", err instanceof Error ? err.message : err);
    });
}

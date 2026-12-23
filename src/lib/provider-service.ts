// Updating an AI provider connection (Settings → AI). Shared by PATCH /api/providers/[id] (the
// Settings page) and the MCP / assistant-chat `update_provider` tool, so validation, the
// "setting a default unsets the previous one" rule and the "can't un-default the only default"
// rule behave the same everywhere. Also holds the credential-free public shape list_providers
// and update_provider return.
import { prisma } from "@/lib/db";
import { parseMaxUsagePercentInput } from "@/lib/usage-cap";
import { serializeCustomPricing, validateCustomPricing } from "@/lib/custom-pricing";
import { effectiveTierModels, serializeTierModels, validateTierModels } from "@/lib/model-tiers";
import { revalidateProviderThrottle } from "@/lib/provider-throttle";
import { getModelsForProviderType } from "@/lib/models";
import type { AIProvider } from "@/generated/prisma/client";

export const PROVIDER_TYPES = ["cli", "api", "openai", "claude-pki", "codex-cli"];

/** The fields PATCH /api/providers/[id] accepts. Omitted = unchanged. */
export interface ProviderUpdateInput {
  name?: string;
  type?: string;
  isDefault?: boolean;
  isEnabled?: boolean;
  excludeFromSmartPicker?: boolean;
  maxUsagePercent?: unknown;
  configDir?: string | null;
  apiKey?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  proxyUrl?: string | null;
  customPricing?: unknown;
  tierModels?: unknown;
}

export type ProviderServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: "provider_not_found" | "invalid_input" | "default_required"; message: string };

const invalid = (message: string) => ({ ok: false as const, status: 400, code: "invalid_input" as const, message });

/**
 * Applies `body` to the provider `id`. Everything is validated before anything is written, then
 * the old default is unset (when `isDefault: true` moves it here) and the row updated together.
 */
export async function updateProviderSettings(id: string, body: ProviderUpdateInput): Promise<ProviderServiceResult<AIProvider>> {
  const existing = await prisma.aIProvider.findUnique({ where: { id } });
  if (!existing) return { ok: false, status: 404, code: "provider_not_found", message: `No AI provider connection with id '${id}'.` };

  if (body.type !== undefined && !PROVIDER_TYPES.includes(body.type)) {
    return invalid(`type must be one of: ${PROVIDER_TYPES.join(", ")}`);
  }
  if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) {
    return invalid("name can't be empty");
  }

  const maxUsagePercent = parseMaxUsagePercentInput(body.maxUsagePercent);
  if (maxUsagePercent === null) return invalid("maxUsagePercent must be a whole number from 1 to 100");

  const customPricing = "customPricing" in body ? validateCustomPricing(body.customPricing) : null;
  if (customPricing && !customPricing.ok) return invalid(customPricing.error);

  const tierModels = "tierModels" in body ? validateTierModels(body.tierModels) : null;
  if (tierModels && !tierModels.ok) return invalid(tierModels.error);

  // Can't un-default the only default (must set another first)
  if (body.isDefault === false && existing.isDefault) {
    const otherDefault = await prisma.aIProvider.count({ where: { isDefault: true, id: { not: id } } });
    if (otherDefault === 0) {
      return { ok: false, status: 400, code: "default_required", message: "Cannot remove default, set another provider as default first" };
    }
  }

  const apiKeyUpdate = body.apiKey === null ? null
    : body.apiKey === "***" ? existing.apiKey  // unchanged masked value
    : body.apiKey?.trim() || null;

  const update = prisma.aIProvider.update({
    where: { id },
    data: {
      ...(body.name !== undefined && { name: body.name.trim() }),
      ...(body.type !== undefined && { type: body.type }),
      ...(body.isDefault !== undefined && { isDefault: body.isDefault }),
      ...(body.isEnabled !== undefined && { isEnabled: body.isEnabled }),
      ...(body.excludeFromSmartPicker !== undefined && { excludeFromSmartPicker: body.excludeFromSmartPicker }),
      ...(maxUsagePercent !== undefined && { maxUsagePercent }),
      ...(body.configDir !== undefined && { configDir: body.configDir?.trim() || null }),
      ...("apiKey" in body && { apiKey: apiKeyUpdate }),
      ...(body.baseUrl !== undefined && { baseUrl: body.baseUrl?.trim() || null }),
      ...(body.model !== undefined && { model: body.model?.trim() || null }),
      ...(body.proxyUrl !== undefined && { proxyUrl: body.proxyUrl?.trim() || null }),
      ...(customPricing?.ok && { customPricing: serializeCustomPricing(customPricing.pricing) }),
      ...(tierModels?.ok && { tierModels: serializeTierModels(tierModels.map) }),
      // New credentials (a different API key or config dir) may fix a dead login: let the smart
      // picker try the connection again.
      ...((("apiKey" in body && apiKeyUpdate !== existing.apiKey) ||
        (body.configDir !== undefined && (body.configDir?.trim() || null) !== existing.configDir)) && { authFailedAt: null }),
    },
  });

  // When setting a new default, unset the old one
  const provider = body.isDefault === true && !existing.isDefault
    ? (await prisma.$transaction([
        prisma.aIProvider.updateMany({ where: { isDefault: true, id: { not: id } }, data: { isDefault: false } }),
        update,
      ]))[1]
    : await update;

  // A changed usage cap can change whether a recorded throttle still holds (raising it can free a
  // provider that was only held back by the old cap). Re-check against live usage now rather
  // than leaving it parked until the window resets.
  if (maxUsagePercent !== undefined && maxUsagePercent !== existing.maxUsagePercent && provider.throttledUntil) {
    await revalidateProviderThrottle(provider).catch(() => {});
  }

  return { ok: true, value: provider };
}

/** The columns publicProvider() reads — select exactly these: the table also holds API keys, OAuth credentials and certificates. */
export const PUBLIC_PROVIDER_SELECT = {
  id: true, name: true, type: true, isDefault: true, isEnabled: true, excludeFromSmartPicker: true,
  maxUsagePercent: true, model: true, throttledUntil: true, tierModels: true, baseUrl: true,
} as const;

export interface PublicProviderSource {
  id: string;
  name: string;
  type: string;
  isDefault: boolean;
  isEnabled: boolean;
  excludeFromSmartPicker: boolean;
  maxUsagePercent: number;
  model: string | null;
  throttledUntil: Date | null;
  tierModels: string | null;
  baseUrl: string | null;
}

/** The model ids a connection offers (list_providers' `models`). */
export function offeredModels(type: string): string[] {
  return getModelsForProviderType(type).map((m) => m.id);
}

/** A provider connection as list_providers / update_provider return it: never any credentials. */
export function publicProvider(p: PublicProviderSource, now = new Date()) {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    enabled: p.isEnabled,
    isDefault: p.isDefault,
    inSmartPicker: p.isEnabled && !p.excludeFromSmartPicker,
    usageCapPercent: p.maxUsagePercent < 100 ? p.maxUsagePercent : null,
    rateLimitedUntil: p.throttledUntil && p.throttledUntil > now ? p.throttledUntil.toISOString() : null,
    defaultModel: p.model,
    models: offeredModels(p.type),
    // Which model each team-stage tier (fast / balanced / strong) runs on this connection.
    tierModels: effectiveTierModels(p).map,
  };
}

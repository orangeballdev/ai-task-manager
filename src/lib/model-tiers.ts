/**
 * Provider-agnostic model tiers for team stages (TeamMember.modelTier) and each AI provider
 * connection's tier → model mapping (AIProvider.tierModels).
 *
 * A team never stores a model id — the same team may run on a Claude, OpenAI or Codex
 * connection. A stage says how much capability it needs (`fast` | `balanced` | `strong`) and the
 * connection running the task turns that into one of its own model ids. Pure and client-safe:
 * the Teams page and Settings → AI import it too.
 */

import { TIER_MODELS, canSwapModel, vendorForProvider } from "./smart-model";

export const MODEL_TIERS = ["fast", "balanced", "strong"] as const;
export type StageModelTier = (typeof MODEL_TIERS)[number];

export const MODEL_TIER_LABELS: Record<StageModelTier, string> = {
  fast: "Fast",
  balanced: "Balanced",
  strong: "Strong",
};

export const MODEL_TIER_HINTS: Record<StageModelTier, string> = {
  fast: "Cheapest, quickest model — mechanical work (scripts, transcription, formatting)",
  balanced: "Mid-size model — everyday implementation",
  strong: "Most capable model — planning, design, hard debugging",
};

export function isModelTier(v: unknown): v is StageModelTier {
  return typeof v === "string" && (MODEL_TIERS as readonly string[]).includes(v);
}

export function normalizeModelTier(v: unknown): StageModelTier | null {
  return isModelTier(v) ? v : null;
}

/** A connection's tier → model id mapping. A missing tier = no mapping for it. */
export type TierModelMap = Partial<Record<StageModelTier, string>>;

/** The smart picker's tier names, lightest first, keyed by our stage tiers. */
const SMART_TIER: Record<StageModelTier, "light" | "balanced" | "strong"> = {
  fast: "light",
  balanced: "balanced",
  strong: "strong",
};

/**
 * Suggested mapping for a connection type: the same stock model ids the Smart Model Picker
 * uses (src/lib/smart-model.ts TIER_MODELS), so there's one table of "which model is which tier".
 * Settings → AI prefills the editor with these.
 */
export function defaultTierModels(providerType: string | null | undefined): TierModelMap {
  const row = TIER_MODELS[vendorForProvider(providerType)];
  return { fast: row[SMART_TIER.fast], balanced: row[SMART_TIER.balanced], strong: row[SMART_TIER.strong] };
}

/** Lenient parse of the stored JSON — unknown tiers and blank ids are dropped, junk yields null. */
export function parseTierModels(raw: string | null | undefined): TierModelMap | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const out: TierModelMap = {};
  for (const tier of MODEL_TIERS) {
    const v = (data as Record<string, unknown>)[tier];
    if (typeof v === "string" && v.trim()) out[tier] = v.trim();
  }
  return out;
}

/** For storage: null when nothing is mapped (so "unset" stays distinguishable from "{}" only by intent). */
export function serializeTierModels(map: TierModelMap | null | undefined): string | null {
  if (!map) return null;
  const clean: TierModelMap = {};
  for (const tier of MODEL_TIERS) {
    const v = map[tier]?.trim();
    if (v) clean[tier] = v;
  }
  return Object.keys(clean).length ? JSON.stringify(clean) : null;
}

/** Validates a request body's `tierModels` (object of tier → model id, or null to clear). */
export function validateTierModels(v: unknown): { ok: true; map: TierModelMap | null } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, map: null };
  if (typeof v !== "object" || Array.isArray(v)) {
    return { ok: false, error: `tierModels must be an object mapping ${MODEL_TIERS.join(" / ")} to a model id, or null.` };
  }
  const map: TierModelMap = {};
  for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
    if (!isModelTier(key)) return { ok: false, error: `Unknown model tier '${key}' in tierModels. Tiers: ${MODEL_TIERS.join(", ")}.` };
    if (value === null || value === undefined || value === "") continue;
    if (typeof value !== "string") return { ok: false, error: `tierModels.${key} must be a model id string.` };
    if (value.trim()) map[key] = value.trim();
  }
  return { ok: true, map };
}

export type TierMapSource = "connection" | "built-in";

/**
 * The mapping a connection actually uses. Its own saved mapping always wins. With none saved,
 * the built-in suggestion applies — but only to a connection talking to the vendor's stock
 * endpoint with a stock (or no) pinned model: a gateway / self-hosted endpoint (custom base URL
 * or custom pinned model) may serve none of those ids, so it gets no mapping until the user
 * sets one, and stages with a tier fall back to its default model.
 */
export function effectiveTierModels(provider: {
  type: string;
  tierModels?: string | null;
  baseUrl?: string | null;
  model?: string | null;
}): { map: TierModelMap; source: TierMapSource | null } {
  const saved = parseTierModels(provider.tierModels);
  if (saved) return { map: saved, source: "connection" };
  if (provider.baseUrl?.trim() || !canSwapModel(provider.type, provider.model)) return { map: {}, source: null };
  return { map: defaultTierModels(provider.type), source: "built-in" };
}

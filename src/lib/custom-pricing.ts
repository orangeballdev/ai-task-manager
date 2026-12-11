// Per-provider custom model prices (Settings → AI → a provider → "Custom pricing").
//
// A provider can carry its own price for any model ID, in USD per million tokens. Wherever
// usage on that provider is priced (task runs, live usage, team stages, the LLM gateway),
// a custom price beats the built-in table in token-cost.ts. Models without one keep the
// built-in price — or none, as before. A custom price is flat: it has no long-context tier.
//
// Stored as JSON in `AIProvider.customPricing`. Pure (no I/O), unit-tested.

/** One model's custom price, USD per million tokens. Omitted cache rates default to `input`. */
export interface CustomModelPrice {
  input: number;
  output: number;
  /** Cache hits. Defaults to the input price. */
  cacheRead?: number;
  /** Cache writes (any TTL). Defaults to the input price. */
  cacheWrite?: number;
}

/** Model ID (lower-case, as normalised by `normalizeModelId()`) → price. */
export type CustomPricing = Record<string, CustomModelPrice>;

/** "claude-opus-5-5[1m]" / " GPT-4o " → "claude-opus-5-5" / "gpt-4o". */
export function normalizeModelId(model: string): string {
  return model.trim().toLowerCase().replace(/\[[^\]]*\]$/, "").trim();
}

const MAX_PRICE = 1_000_000;

function readRate(value: unknown): number | undefined | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return undefined;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > MAX_PRICE) return null;
  return n;
}

export type CustomPricingValidation =
  | { ok: true; pricing: CustomPricing | null }
  | { ok: false; error: string };

/**
 * Validates custom pricing coming from the API or the form. Accepts the map form
 * (`{ model: { input, output, … } }`) or a list of `{ model, input, output, … }` rows.
 * Rates may be numbers or numeric strings. An empty input is `pricing: null` (= cleared).
 */
export function validateCustomPricing(input: unknown): CustomPricingValidation {
  if (input === null || input === undefined || input === "") return { ok: true, pricing: null };
  let raw: unknown = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ok: false, error: "customPricing must be valid JSON" };
    }
  }
  let rows: Array<{ model: unknown } & Record<string, unknown>>;
  if (Array.isArray(raw)) {
    rows = raw.map((r) => (r && typeof r === "object" ? r : { model: undefined }) as { model: unknown } & Record<string, unknown>);
  } else if (raw && typeof raw === "object") {
    rows = Object.entries(raw as Record<string, unknown>).map(([model, r]) => ({
      ...(r && typeof r === "object" ? r as Record<string, unknown> : {}),
      model,
    }));
  } else {
    return { ok: false, error: "customPricing must be an object of model → price" };
  }

  const pricing: CustomPricing = {};
  for (const row of rows) {
    const model = typeof row.model === "string" ? normalizeModelId(row.model) : "";
    if (!model) return { ok: false, error: "Every custom price needs a model ID" };
    if (pricing[model]) return { ok: false, error: `Model "${model}" has more than one custom price` };
    const input = readRate(row.input);
    const output = readRate(row.output);
    const cacheRead = readRate(row.cacheRead);
    const cacheWrite = readRate(row.cacheWrite);
    if (input === undefined || output === undefined) {
      return { ok: false, error: `Custom price for "${model}" needs both an input and an output price` };
    }
    if (input === null || output === null || cacheRead === null || cacheWrite === null) {
      return { ok: false, error: `Custom prices for "${model}" must be numbers from 0 to ${MAX_PRICE.toLocaleString("en-US")} (USD per million tokens)` };
    }
    pricing[model] = {
      input,
      output,
      ...(cacheRead !== undefined && { cacheRead }),
      ...(cacheWrite !== undefined && { cacheWrite }),
    };
  }
  return { ok: true, pricing: Object.keys(pricing).length ? pricing : null };
}

/** Reads the stored column. Anything malformed reads as "no custom pricing", never throws. */
export function parseCustomPricing(stored: string | null | undefined): CustomPricing | null {
  if (!stored) return null;
  const result = validateCustomPricing(stored);
  return result.ok ? result.pricing : null;
}

/** For the DB column: null when there is nothing to store. */
export function serializeCustomPricing(pricing: CustomPricing | null): string | null {
  return pricing && Object.keys(pricing).length ? JSON.stringify(pricing) : null;
}

/**
 * The custom price for a model, if the provider has one: the exact ID first, then a dated
 * or suffixed form of a priced ID ("my-model-2025-01-01" uses "my-model"), longest first —
 * the same matching rule as the built-in table.
 */
export function findCustomPrice(pricing: CustomPricing | null | undefined, model: string | null | undefined): CustomModelPrice | null {
  if (!pricing || !model) return null;
  const normalized = normalizeModelId(model);
  if (pricing[normalized]) return pricing[normalized];
  const keys = Object.keys(pricing).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(`${key}-`)) return pricing[key];
  }
  return null;
}

/** One editable row in the provider form; rates kept as typed text. */
export interface CustomPriceRow {
  model: string;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
}

/** Stored pricing → form rows, sorted by model ID. */
export function pricingToRows(pricing: CustomPricing | null | undefined): CustomPriceRow[] {
  if (!pricing) return [];
  return Object.keys(pricing).sort().map((model) => {
    const p = pricing[model];
    return {
      model,
      input: String(p.input),
      output: String(p.output),
      cacheRead: p.cacheRead === undefined ? "" : String(p.cacheRead),
      cacheWrite: p.cacheWrite === undefined ? "" : String(p.cacheWrite),
    };
  });
}

/** Form rows → validated pricing. Wholly blank rows are ignored. */
export function rowsToPricing(rows: CustomPriceRow[]): CustomPricingValidation {
  const filled = rows.filter((r) => [r.model, r.input, r.output, r.cacheRead, r.cacheWrite].some((v) => v.trim()));
  return validateCustomPricing(filled.length ? filled : null);
}

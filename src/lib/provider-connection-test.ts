// "Test connection" for API-key providers (Settings → AI → provider form): the pure half.
// Builds the probe URLs and turns HTTP / network failures into messages a user can act on.
// The requests themselves are in provider-connection-test-runtime.ts. Unit-tested.

export type TestableProviderType = "openai" | "api";

export const DEFAULT_BASE_URLS: Record<TestableProviderType, string> = {
  openai: "https://api.openai.com/v1",
  api: "https://api.anthropic.com",
};

export function isTestableProviderType(type: unknown): type is TestableProviderType {
  return type === "openai" || type === "api";
}

export interface ConnectionTestResult {
  ok: boolean;
  /** One line: what happened. */
  message: string;
  /** Optional extra detail (the server's own error text, a hint). */
  detail?: string;
  /** Model IDs the endpoint listed, when it lists them (capped). */
  models?: string[];
  /** Whether the provider's default model is among `models`; absent when unknown. */
  modelFound?: boolean;
  /** The URL that was probed, so the user can see what was actually called. */
  url?: string;
}

/**
 * Normalises a typed base URL: trims, drops trailing slashes, falls back to the type's
 * default. Returns null when it is not an http(s) URL.
 */
export function normalizeBaseUrl(type: TestableProviderType, raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim() || DEFAULT_BASE_URLS[type];
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return trimmed.replace(/\/+$/, "");
}

/**
 * The model-listing URL, matching what each SDK calls: the OpenAI SDK appends `/models` to
 * the base URL as given; the Anthropic SDK appends `/v1/models`.
 */
export function modelsUrl(type: TestableProviderType, baseUrl: string): string {
  return type === "openai" ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
}

/** OpenAI-compatible chat endpoint, for servers that don't implement `/models`. */
export function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl}/chat/completions`;
}

/** Request headers for the probe. The key only ever goes in a header, never a URL or message. */
export function probeHeaders(type: TestableProviderType, apiKey: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const key = apiKey?.trim();
  if (type === "api") {
    headers["anthropic-version"] = "2023-06-01";
    if (key) headers["x-api-key"] = key;
  } else if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

/** Model IDs out of an OpenAI- or Anthropic-style `{ data: [{ id }] }` listing (also `{ models: [...] }`). */
export function extractModelIds(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const b = body as { data?: unknown; models?: unknown };
  const list = Array.isArray(b.data) ? b.data : Array.isArray(b.models) ? b.models : Array.isArray(body) ? body as unknown[] : [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string") ids.push(item);
    else if (item && typeof item === "object") {
      const o = item as { id?: unknown; name?: unknown; model?: unknown };
      const id = typeof o.id === "string" ? o.id : typeof o.name === "string" ? o.name : typeof o.model === "string" ? o.model : null;
      if (id) ids.push(id);
    }
  }
  return ids;
}

/** The server's own error text out of a JSON or plain-text error body, shortened, with the key redacted. */
export function serverErrorText(body: string, apiKey?: string | null): string | undefined {
  let text = body.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; detail?: unknown };
    const err = parsed.error;
    const fromJson =
      typeof err === "string" ? err
      : err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string" ? (err as { message: string }).message
      : typeof parsed.message === "string" ? parsed.message
      : typeof parsed.detail === "string" ? parsed.detail
      : null;
    if (fromJson) text = fromJson;
  } catch {
    // Not JSON — an HTML error page is useless to show.
    if (/^\s*</.test(text)) return undefined;
  }
  const key = apiKey?.trim();
  if (key && key.length >= 4) text = text.split(key).join("***");
  text = text.replace(/\s+/g, " ");
  return text.length > 300 ? `${text.slice(0, 297)}…` : text;
}

/** A failed HTTP response as a user-facing result. */
export function describeHttpFailure(
  status: number,
  body: string,
  ctx: { url: string; baseUrl: string; type: TestableProviderType; apiKey?: string | null },
): ConnectionTestResult {
  const detail = serverErrorText(body, ctx.apiKey);
  if (status === 401 || status === 403) {
    return {
      ok: false,
      url: ctx.url,
      message: ctx.apiKey?.trim()
        ? `The endpoint rejected the API key (HTTP ${status}).`
        : `The endpoint needs an API key (HTTP ${status}).`,
      detail,
    };
  }
  if (status === 404) {
    const hint = ctx.type === "openai" && !/\/v\d+$/.test(new URL(ctx.baseUrl).pathname)
      ? "OpenAI-compatible servers usually expect the base URL to end in /v1 (e.g. http://localhost:11434/v1)."
      : "Check the base URL.";
    return { ok: false, url: ctx.url, message: `Nothing found at ${ctx.url} (HTTP 404).`, detail: detail ? `${detail} ${hint}` : hint };
  }
  if (status === 429) {
    return { ok: false, url: ctx.url, message: "The endpoint is reachable and the key was accepted, but it is rate limiting requests (HTTP 429).", detail };
  }
  return { ok: false, url: ctx.url, message: `The endpoint answered with HTTP ${status}.`, detail };
}

/** A fetch that threw (DNS, refused, TLS, timeout) as a user-facing result. */
export function describeNetworkFailure(err: unknown, url: string): ConnectionTestResult {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return { ok: false, url, message: `Timed out waiting for ${url}.`, detail: "Check that the server is running and reachable from the task manager." };
  }
  const reasons: Record<string, string> = {
    ENOTFOUND: "The host name could not be resolved.",
    EAI_AGAIN: "The host name could not be resolved (DNS lookup failed).",
    ECONNREFUSED: "The connection was refused — is the server running on that port?",
    ECONNRESET: "The connection was reset by the server.",
    EHOSTUNREACH: "The host is unreachable.",
    ETIMEDOUT: "The connection timed out.",
    CERT_HAS_EXPIRED: "The server's TLS certificate has expired.",
    DEPTH_ZERO_SELF_SIGNED_CERT: "The server uses a self-signed TLS certificate.",
    SELF_SIGNED_CERT_IN_CHAIN: "The server's TLS certificate chain is self-signed.",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: "The server's TLS certificate could not be verified.",
  };
  const detail = (code && reasons[code]) || e?.cause?.message || e?.message || undefined;
  return { ok: false, url, message: `Could not connect to ${url}.`, detail };
}

/** A successful model listing as a user-facing result. */
export function describeModelListing(models: string[], url: string, model?: string | null): ConnectionTestResult {
  const wanted = model?.trim();
  const modelFound = wanted && models.length ? models.includes(wanted) : undefined;
  const count = models.length;
  const message = count
    ? `Connected — the endpoint lists ${count} model${count === 1 ? "" : "s"}.`
    : "Connected — the endpoint accepted the request.";
  const detail = modelFound === false
    ? `The default model "${wanted}" is not in the endpoint's list; tasks may fail unless the server accepts it anyway.`
    : undefined;
  return { ok: true, url, message, detail, models: models.slice(0, 50), ...(modelFound !== undefined && { modelFound }) };
}

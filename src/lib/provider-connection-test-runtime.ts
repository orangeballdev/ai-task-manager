// "Test connection" for API-key providers: the I/O half (pure helpers in
// provider-connection-test.ts). Works on unsaved form values, so a provider can be checked
// before it is added. Lists models (no tokens spent); an OpenAI-compatible server without a
// `/models` route gets a one-token chat completion instead, when a model is known.

import { httpFetch } from "./http-fetch";
import {
  chatCompletionsUrl,
  describeHttpFailure,
  describeModelListing,
  describeNetworkFailure,
  extractModelIds,
  modelsUrl,
  normalizeBaseUrl,
  probeHeaders,
  type ConnectionTestResult,
  type TestableProviderType,
} from "./provider-connection-test";

const TIMEOUT_MS = 15_000;

export async function testProviderConnection(input: {
  type: TestableProviderType;
  baseUrl?: string | null;
  apiKey?: string | null;
  model?: string | null;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<ConnectionTestResult> {
  const doFetch = input.fetchImpl ?? httpFetch;
  const baseUrl = normalizeBaseUrl(input.type, input.baseUrl);
  if (!baseUrl) {
    return { ok: false, message: "The base URL is not a valid http(s) URL." };
  }
  const headers = probeHeaders(input.type, input.apiKey);
  const ctx = { baseUrl, type: input.type, apiKey: input.apiKey };

  const listUrl = modelsUrl(input.type, baseUrl);
  let res: Response;
  try {
    res = await doFetch(listUrl, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "follow" });
  } catch (err) {
    return describeNetworkFailure(err, listUrl);
  }
  const body = await res.text().catch(() => "");
  if (res.ok) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(body); } catch { /* not JSON */ }
    if (parsed === null) {
      return {
        ok: false,
        url: listUrl,
        message: "The endpoint answered, but not with JSON — this doesn't look like an API base URL.",
        detail: input.type === "openai" ? "OpenAI-compatible servers usually expect the base URL to end in /v1." : undefined,
      };
    }
    return describeModelListing(extractModelIds(parsed), listUrl, input.model);
  }

  // Some OpenAI-compatible servers don't implement GET /models. With a model to ask for,
  // a one-token completion still proves the URL and key work.
  const model = input.model?.trim();
  if (input.type === "openai" && model && (res.status === 404 || res.status === 405)) {
    const chatUrl = chatCompletionsUrl(baseUrl);
    let chat: Response;
    try {
      chat = await doFetch(chatUrl, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      return describeNetworkFailure(err, chatUrl);
    }
    const chatBody = await chat.text().catch(() => "");
    if (chat.ok) {
      return {
        ok: true,
        url: chatUrl,
        message: `Connected — "${model}" answered a test request.`,
        detail: "The endpoint doesn't list its models, so the model list will show the built-in one.",
      };
    }
    return describeHttpFailure(chat.status, chatBody, { ...ctx, url: chatUrl });
  }

  return describeHttpFailure(res.status, body, { ...ctx, url: listUrl });
}

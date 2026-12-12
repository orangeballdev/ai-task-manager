import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  describeHttpFailure,
  describeModelListing,
  describeNetworkFailure,
  extractModelIds,
  modelsUrl,
  normalizeBaseUrl,
  probeHeaders,
  serverErrorText,
} from "../provider-connection-test";
import { testProviderConnection } from "../provider-connection-test-runtime";

describe("provider connection test helpers", () => {
  it("normalises base URLs and falls back to the type's default", () => {
    assert.equal(normalizeBaseUrl("openai", " http://localhost:11434/v1/ "), "http://localhost:11434/v1");
    assert.equal(normalizeBaseUrl("openai", ""), "https://api.openai.com/v1");
    assert.equal(normalizeBaseUrl("api", null), "https://api.anthropic.com");
    assert.equal(normalizeBaseUrl("openai", "localhost:8080"), null);
    assert.equal(normalizeBaseUrl("openai", "ftp://x"), null);
  });

  it("builds the URLs the SDKs would call", () => {
    assert.equal(modelsUrl("openai", "http://h/v1"), "http://h/v1/models");
    assert.equal(modelsUrl("api", "https://api.anthropic.com"), "https://api.anthropic.com/v1/models");
  });

  it("sends the key only in the right header", () => {
    assert.equal(probeHeaders("openai", " sk-1 ").Authorization, "Bearer sk-1");
    assert.equal(probeHeaders("openai", "").Authorization, undefined);
    const a = probeHeaders("api", "sk-ant");
    assert.equal(a["x-api-key"], "sk-ant");
    assert.equal(a.Authorization, undefined);
  });

  it("extracts model IDs from common listing shapes", () => {
    assert.deepEqual(extractModelIds({ data: [{ id: "a" }, { id: "b" }] }), ["a", "b"]);
    assert.deepEqual(extractModelIds({ models: [{ name: "c" }, "d"] }), ["c", "d"]);
    assert.deepEqual(extractModelIds(null), []);
  });

  it("extracts and redacts server error text", () => {
    assert.equal(serverErrorText('{"error":{"message":"bad key sk-secret"}}', "sk-secret"), "bad key ***");
    assert.equal(serverErrorText('{"detail":"nope"}'), "nope");
    assert.equal(serverErrorText("<html>404</html>"), undefined);
    assert.equal(serverErrorText(""), undefined);
  });

  it("explains HTTP failures", () => {
    const ctx = { url: "http://h:1/models", baseUrl: "http://h:1", type: "openai" as const, apiKey: "k" };
    assert.match(describeHttpFailure(401, "", ctx).message, /rejected the API key/);
    assert.match(describeHttpFailure(401, "", { ...ctx, apiKey: "" }).message, /needs an API key/);
    assert.match(describeHttpFailure(404, "", ctx).detail ?? "", /end in \/v1/);
    assert.doesNotMatch(describeHttpFailure(404, "", { ...ctx, baseUrl: "http://h:1/v1" }).detail ?? "", /end in \/v1/);
    assert.equal(describeHttpFailure(500, "", ctx).ok, false);
  });

  it("explains network failures", () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    assert.match(describeNetworkFailure(refused, "http://h").detail ?? "", /refused/);
    const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
    assert.match(describeNetworkFailure(timeout, "http://h").message, /Timed out/);
  });

  it("reports whether the default model is listed", () => {
    assert.equal(describeModelListing(["a", "b"], "u", "a").modelFound, true);
    const missing = describeModelListing(["a"], "u", "z");
    assert.equal(missing.ok, true);
    assert.equal(missing.modelFound, false);
    assert.match(missing.detail ?? "", /not in the endpoint's list/);
    assert.equal(describeModelListing([], "u", "z").modelFound, undefined);
  });
});

describe("testProviderConnection", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("succeeds on a model listing and calls the right URL with the key", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return json(200, { data: [{ id: "llama" }] });
    }) as unknown as typeof fetch;
    const r = await testProviderConnection({ type: "openai", baseUrl: "http://localhost:8000/v1", apiKey: "sk-x", model: "llama", fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(r.modelFound, true);
    assert.equal(calls[0].url, "http://localhost:8000/v1/models");
    assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Bearer sk-x");
  });

  it("falls back to a one-token chat completion when /models is missing", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return url.endsWith("/models") ? json(404, { error: "not found" }) : json(200, { choices: [] });
    }) as unknown as typeof fetch;
    const r = await testProviderConnection({ type: "openai", baseUrl: "http://h/v1", apiKey: "k", model: "m", fetchImpl });
    assert.equal(r.ok, true);
    assert.deepEqual(urls, ["http://h/v1/models", "http://h/v1/chat/completions"]);
  });

  it("reports auth failures, bad URLs, non-JSON answers and network errors", async () => {
    const reject = (async () => json(401, { error: { message: "Invalid key" } })) as unknown as typeof fetch;
    const auth = await testProviderConnection({ type: "openai", baseUrl: "http://h/v1", apiKey: "k", fetchImpl: reject });
    assert.equal(auth.ok, false);
    assert.equal(auth.detail, "Invalid key");

    const bad = await testProviderConnection({ type: "openai", baseUrl: "not a url" });
    assert.equal(bad.ok, false);

    const html = (async () => new Response("<html></html>", { status: 200 })) as unknown as typeof fetch;
    assert.equal((await testProviderConnection({ type: "openai", baseUrl: "http://h", fetchImpl: html })).ok, false);

    const down = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }) as unknown as typeof fetch;
    const net = await testProviderConnection({ type: "openai", baseUrl: "http://nope/v1", fetchImpl: down });
    assert.equal(net.ok, false);
    assert.match(net.message, /Could not connect/);
  });
});

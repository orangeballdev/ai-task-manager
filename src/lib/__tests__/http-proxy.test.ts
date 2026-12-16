import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  createProxyDispatcher,
  hasProxyConfigured,
  installProxyDispatcher,
  proxySettingsFromEnv,
  redactProxyUrl,
} from "../http-proxy";
import { httpFetch } from "../http-fetch";

test("proxySettingsFromEnv reads upper- and lowercase variables, lowercase first", () => {
  assert.deepEqual(proxySettingsFromEnv({}), { httpProxy: undefined, httpsProxy: undefined, noProxy: undefined });
  assert.deepEqual(
    proxySettingsFromEnv({ HTTP_PROXY: "http://up:1", HTTPS_PROXY: "http://up:2", NO_PROXY: "a.com" }),
    { httpProxy: "http://up:1", httpsProxy: "http://up:2", noProxy: "a.com" },
  );
  assert.deepEqual(
    proxySettingsFromEnv({ http_proxy: "http://low:1", HTTP_PROXY: "http://up:1", no_proxy: "b.com", NO_PROXY: "a.com" }),
    { httpProxy: "http://low:1", httpsProxy: undefined, noProxy: "b.com" },
  );
});

test("empty proxy variables count as unset", () => {
  const settings = proxySettingsFromEnv({ HTTP_PROXY: "  ", HTTPS_PROXY: "", NO_PROXY: "" });
  assert.equal(hasProxyConfigured(settings), false);
});

test("NO_PROXY alone doesn't configure a proxy", () => {
  assert.equal(hasProxyConfigured(proxySettingsFromEnv({ NO_PROXY: "*" })), false);
  assert.equal(createProxyDispatcher(proxySettingsFromEnv({ NO_PROXY: "*" })), null);
});

test("redactProxyUrl hides credentials", () => {
  assert.equal(redactProxyUrl("http://user:secret@proxy.local:3128"), "http://***@proxy.local:3128");
  assert.equal(redactProxyUrl("http://proxy.local:3128/"), "http://proxy.local:3128");
  assert.equal(redactProxyUrl("not a url"), "(invalid URL)");
});

test("installProxyDispatcher leaves fetch alone when no proxy is set", () => {
  assert.equal(installProxyDispatcher({}), false);
  assert.equal(installProxyDispatcher({ NO_PROXY: "localhost" }), false);
});

/** A minimal forward proxy for plain-HTTP requests that records what went through it. */
async function startProxy(): Promise<{ url: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    const target = new URL(req.url ?? "");
    const upstream = http.request(
      { host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers },
      (up) => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res); },
    );
    upstream.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(() => r())) };
}

async function startOrigin(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => { res.end("hello"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/ping`, close: () => new Promise((r) => server.close(() => r())) };
}

test("the proxy dispatcher sends requests through the proxy and honours NO_PROXY", async () => {
  const proxy = await startProxy();
  const origin = await startOrigin();
  try {
    const proxied = createProxyDispatcher({ httpProxy: proxy.url });
    assert.ok(proxied);
    const res = await fetch(origin.url, { dispatcher: proxied } as unknown as RequestInit);
    assert.equal(await res.text(), "hello");
    assert.deepEqual(proxy.seen, [origin.url]);
    // httpFetch, which every server-side request uses, goes the same way.
    assert.equal(await (await httpFetch(origin.url)).text(), "hello");
    assert.deepEqual(proxy.seen, [origin.url, origin.url]);

    const bypassed = createProxyDispatcher({ httpProxy: proxy.url, noProxy: "127.0.0.1" });
    assert.ok(bypassed);
    const direct = await fetch(origin.url, { dispatcher: bypassed } as unknown as RequestInit);
    assert.equal(await direct.text(), "hello");
    assert.equal(proxy.seen.length, 1, "NO_PROXY host must not go through the proxy");

    await proxied.close();
    await bypassed.close();
  } finally {
    await proxy.close();
    await origin.close();
  }
});

test("httpFetch calls the current global fetch, so test stubs still intercept it", async () => {
  const original = globalThis.fetch;
  const calls: Array<[unknown, RequestInit | undefined]> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push([input, init]);
    return new Response("stubbed");
  }) as typeof globalThis.fetch;
  try {
    const res = await httpFetch("https://example.test/x", { method: "POST" });
    assert.equal(await res.text(), "stubbed");
    assert.deepEqual(calls, [["https://example.test/x", { method: "POST" }]]);
  } finally {
    globalThis.fetch = original;
  }
});

test("installProxyDispatcher routes the global fetch through the proxy", async () => {
  const proxy = await startProxy();
  const origin = await startOrigin();
  try {
    assert.equal(installProxyDispatcher({ HTTP_PROXY: proxy.url }), true);
    const res = await fetch(origin.url);
    assert.equal(await res.text(), "hello");
    assert.deepEqual(proxy.seen, [origin.url]);
    // httpFetch, which every server-side request uses, goes the same way.
    assert.equal(await (await httpFetch(origin.url)).text(), "hello");
    assert.deepEqual(proxy.seen, [origin.url, origin.url]);
    // Idempotent: a second call keeps the installed dispatcher.
    assert.equal(installProxyDispatcher({}), true);
  } finally {
    await proxy.close();
    await origin.close();
  }
});

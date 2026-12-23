// The MCP update_provider tool (src/lib/mcp/tools.ts) through the real JSON-RPC dispatcher,
// and the Settings → AI PATCH /api/providers/[id] route it shares src/lib/provider-service.ts
// with, against a throwaway database.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-mcp-provider-tools-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let route: typeof import("../../app/api/providers/[id]/route");
let NextRequestCtor: typeof import("next/server").NextRequest;
let nextId = 1;

const CREDENTIAL_KEYS = ["apiKey", "credentialsJson", "configDir", "pkiCertData", "pkiCertPassphrase", "pkiCertFilename", "proxyUrl", "baseUrl"];

async function call(name: string, args: Record<string, unknown>, opts: { access?: "read" | "write"; ctx?: Record<string, unknown> } = {}) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: opts.access ?? "write", ctx: opts.ctx ?? {} },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text: string = result.content?.[0]?.text ?? result.message ?? "";
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError) || "code" in result, data: data as any, text };
}

let subId: string;
let apiId: string;

before(async () => {
  NextRequestCtor = (await import("next/server")).NextRequest;
  prisma = (await import("../db")).prisma;
  route = await import("../../app/api/providers/[id]/route");
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.aIProvider.deleteMany({});
  subId = (await prisma.aIProvider.create({
    data: { name: "Claude sub", type: "cli", isDefault: true, model: "claude-opus-5-5", configDir: "/secret/dir", credentialsJson: "{\"token\":\"s3cret\"}" },
  })).id;
  apiId = (await prisma.aIProvider.create({
    data: { name: "Claude API", type: "api", apiKey: "sk-ant-secret", baseUrl: "https://proxy.example.com", proxyUrl: "http://p:1" },
  })).id;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("update_provider", () => {
  it("is a write tool, hidden from read-only tokens, with no credential arguments", async () => {
    const { MCP_TOOLS } = await import("../mcp/tools");
    const tool = MCP_TOOLS.find((t) => t.name === "update_provider");
    assert.ok(tool);
    assert.equal(tool.access, "write");
    const props = Object.keys(tool.inputSchema.properties ?? {});
    assert.deepEqual(props.sort(), ["defaultModel", "enabled", "id", "inSmartPicker", "isDefault", "name", "usageCapPercent"]);
    const denied = await call("update_provider", { id: subId, name: "x" }, { access: "read" });
    assert.equal(denied.isError, true);
  });

  it("changes the default model and returns the list_providers shape without credentials", async () => {
    const res = await call("update_provider", { id: subId, defaultModel: "claude-opus-5-6" });
    assert.equal(res.isError, false, res.text);
    assert.equal(res.data.updated, true);
    assert.equal(res.data.provider.defaultModel, "claude-opus-5-6");
    assert.equal((await prisma.aIProvider.findUnique({ where: { id: subId } })).model, "claude-opus-5-6");

    const listed = await call("list_providers", {}, { access: "read" });
    const entry = listed.data.providers.find((p: { id: string }) => p.id === subId);
    assert.deepEqual(res.data.provider, entry);
    for (const key of CREDENTIAL_KEYS) assert.ok(!(key in res.data.provider), key);
    assert.doesNotMatch(res.text, /s3cret|sk-ant-secret|secret\/dir/);
  });

  it("changes only the fields passed", async () => {
    const res = await call("update_provider", { id: apiId, name: "  Work API  ", inSmartPicker: false, usageCapPercent: 80 });
    assert.equal(res.isError, false, res.text);
    const row = await prisma.aIProvider.findUnique({ where: { id: apiId } });
    assert.equal(row.name, "Work API");
    assert.equal(row.excludeFromSmartPicker, true);
    assert.equal(row.maxUsagePercent, 80);
    assert.equal(row.isEnabled, true);
    assert.equal(row.apiKey, "sk-ant-secret");
    assert.equal(row.baseUrl, "https://proxy.example.com");
    assert.equal(res.data.provider.usageCapPercent, 80);
    assert.equal(res.data.provider.inSmartPicker, false);

    const cleared = await call("update_provider", { id: apiId, usageCapPercent: null, defaultModel: null });
    assert.equal(cleared.isError, false, cleared.text);
    assert.equal(cleared.data.provider.usageCapPercent, null);
    assert.equal(cleared.data.provider.defaultModel, null);
    assert.equal((await prisma.aIProvider.findUnique({ where: { id: apiId } })).name, "Work API");
  });

  it("refuses a model the connection doesn't offer, listing the ones it does", async () => {
    const res = await call("update_provider", { id: subId, defaultModel: "gpt-4o" });
    assert.equal(res.isError, true);
    assert.match(res.text, /isn't a model this connection offers/);
    assert.match(res.text, /claude-opus-5-6/);
    assert.equal((await prisma.aIProvider.findUnique({ where: { id: subId } })).model, "claude-opus-5-5");
  });

  it("refuses an unknown id", async () => {
    const res = await call("update_provider", { id: "nope", name: "x" });
    assert.equal(res.isError, true);
    assert.match(res.text, /No AI provider connection with id 'nope'.*list_providers/);
  });

  it("refuses a call that changes nothing and an invalid usage cap", async () => {
    assert.match((await call("update_provider", { id: subId })).text, /Nothing to change/);
    const cap = await call("update_provider", { id: subId, usageCapPercent: 150 });
    assert.equal(cap.isError, true);
    assert.match(cap.text, /usageCapPercent/);
  });

  it("isDefault: true moves the default; the only default can't be unset", async () => {
    const moved = await call("update_provider", { id: apiId, isDefault: true });
    assert.equal(moved.isError, false, moved.text);
    assert.equal(moved.data.provider.isDefault, true);
    const defaults = await prisma.aIProvider.findMany({ where: { isDefault: true } });
    assert.deepEqual(defaults.map((p: { id: string }) => p.id), [apiId]);

    const unset = await call("update_provider", { id: apiId, isDefault: false });
    assert.equal(unset.isError, true);
    assert.match(unset.text, /only default/);
    assert.equal((await prisma.aIProvider.findUnique({ where: { id: apiId } })).isDefault, true);
  });

  it("can disable a connection (the Settings UI allows it)", async () => {
    const res = await call("update_provider", { id: apiId, enabled: false });
    assert.equal(res.isError, false, res.text);
    assert.equal(res.data.provider.enabled, false);
    assert.equal(res.data.provider.inSmartPicker, false);
  });

  it("is refused for an agent's run", async () => {
    const agent = await prisma.agent.create({ data: { name: "Tinkerer", goal: "g" } });
    const run = await prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId: agent.id } });
    const res = await call("update_provider", { id: subId, defaultModel: "claude-opus-5-6" }, { ctx: { callerTaskId: run.id } });
    assert.equal(res.isError, true);
    assert.match(res.text, /refused/);
    assert.equal((await prisma.aIProvider.findUnique({ where: { id: subId } })).model, "claude-opus-5-5");
  });
});

describe("PATCH /api/providers/[id] (shared service)", () => {
  const patch = (id: string, body: unknown) =>
    route.PATCH(
      new NextRequestCtor(`http://localhost/api/providers/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id }) },
    );

  it("still updates, masks the key and keeps the default rules", async () => {
    const ok = await patch(apiId, { model: "claude-sonnet-5-6", isDefault: true });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.model, "claude-sonnet-5-6");
    assert.equal(body.apiKey, "***");
    assert.equal((await prisma.aIProvider.findUnique({ where: { id: subId } })).isDefault, false);

    const unset = await patch(apiId, { isDefault: false });
    assert.equal(unset.status, 400);
    assert.equal((await patch("nope", { name: "x" })).status, 404);
    assert.equal((await patch(apiId, { maxUsagePercent: 0 })).status, 400);
  });
});

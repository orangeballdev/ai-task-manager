// The MCP relay's pure core: reading passes, changes go through the gate, everything unclear is refused.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMcpRelay, describeExternalCall, isReadOnlyTool, type RelayGateResult, type RelayToolCall } from "../mcp-relay";

/* eslint-disable @typescript-eslint/no-explicit-any */
function setup(gate: (c: RelayToolCall) => Promise<RelayGateResult>) {
  const sent: { method: string; params: any }[] = [];
  const relay = createMcpRelay({
    serverName: "support",
    gate,
    upstream: async () => ({
      init: { protocolVersion: "2025-06-18", serverInfo: { name: "s" }, capabilities: { tools: { listChanged: true }, logging: {} } },
      async request(method, params: any) {
        sent.push({ method, params });
        if (method === "tools/list") {
          return params.cursor
            ? { tools: [{ name: "unmarked" }] }
            : { tools: [{ name: "get", annotations: { readOnlyHint: true } }, { name: "reply", annotations: { readOnlyHint: false } }], nextCursor: "2" };
        }
        return { content: [{ type: "text", text: "done" }] };
      },
    }),
  });
  const rpc = async (method: string, params?: unknown) => (await relay.handle({ jsonrpc: "2.0", id: 1, method, params })) as any;
  return { relay, rpc, calls: () => sent.filter((s) => s.method === "tools/call") };
}
const block = async (c: RelayToolCall): Promise<RelayGateResult> => (c.readOnly ? { allowed: true } : { allowed: false, message: "needs approval" });

describe("MCP relay", () => {
  it("passes reads on and never forwards a blocked call", async () => {
    const s = setup(block);
    assert.equal((await s.rpc("tools/call", { name: "get", arguments: { id: 1 } })).result.content[0].text, "done");
    for (const name of ["reply", "unmarked", "no-such-tool"]) {
      const r = await s.rpc("tools/call", { name, arguments: {} });
      assert.equal(r.result.isError, true);
      assert.equal(r.result.content[0].text, "needs approval");
    }
    assert.deepEqual(s.calls().map((c) => c.params.name), ["get"]);
  });

  it("refuses when the gate throws", async () => {
    const s = setup(async () => { throw new Error("db down"); });
    assert.match((await s.rpc("tools/call", { name: "get" })).result.content[0].text, /couldn't be checked: db down/);
    assert.equal(s.calls().length, 0);
  });

  it("checks every call of a batch and forwards only the checked name and arguments", async () => {
    const s = setup(block);
    const call = (id: number, name: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { a: 1 }, extra: "x" } });
    const r = (await s.relay.handle([call(1, "reply"), call(2, "get")])) as any[];
    assert.deepEqual(r.map((x) => !!x.result.isError), [true, false]);
    assert.deepEqual(s.calls().map((c) => c.params), [{ name: "get", arguments: { a: 1 } }]);
  });

  it("lists every page, trims capabilities and refuses unknown methods", async () => {
    const s = setup(block);
    assert.equal((await s.rpc("tools/list")).result.tools.length, 3);
    assert.deepEqual((await s.rpc("initialize", {})).result.capabilities, { tools: {} });
    assert.equal((await s.rpc("tasks/run", {})).error.code, -32601);
    assert.equal(await s.relay.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  });

  it("only trusts an unambiguous read-only mark", () => {
    assert.equal(isReadOnlyTool(undefined), false);
    assert.equal(isReadOnlyTool({ name: "x", annotations: { readOnlyHint: "true" } }), false);
    assert.equal(isReadOnlyTool({ name: "x", annotations: { readOnlyHint: true, destructiveHint: true } }), false);
    assert.equal(isReadOnlyTool({ name: "x", annotations: { readOnlyHint: true } }), true);
  });

  it("shows arguments so that text can't pose as another argument", () => {
    const { title, details } = describeExternalCall("support", "reply", { body: "Hi\nstatus: closed", status: "open" });
    assert.equal(title, "Reply on support");
    assert.equal(describeExternalCall("ai-task-manager", "create_task", { title: "Re-check\nthe fix" }).title, "Create task on ai-task-manager: “Re-check the fix”");
    assert.match(details, /body:\n {2}\| Hi\n {2}\| status: closed\nstatus:\n {2}\| open$/);
  });
});

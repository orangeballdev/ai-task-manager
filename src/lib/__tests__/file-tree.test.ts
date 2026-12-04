import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentToolEntryId, isAgentToolEntryId, isVirtualFolderId, parseAgentToolEntryId } from "../file-tree";

describe("Agent tools entry ids", () => {
  it("round-trips every kind", () => {
    for (const kind of ["library", "package", "component"] as const) {
      const id = agentToolEntryId(kind, "abc-1.2_x");
      assert.deepEqual(parseAgentToolEntryId(id), { kind, id: "abc-1.2_x" });
      assert.equal(isAgentToolEntryId(id), true);
    }
  });

  it("keeps colons inside the inner id", () => {
    assert.deepEqual(parseAgentToolEntryId("agent-tools:package:file-a:b"), { kind: "package", id: "file-a:b" });
  });

  it("rejects File row ids, the folder itself and unknown kinds", () => {
    for (const id of ["cmabc123", "agent-tools", "agent-tools:", "agent-tools:library:", "agent-tools:other:x", "task-outputs", "", null, undefined]) {
      assert.equal(parseAgentToolEntryId(id), null, String(id));
      assert.equal(isAgentToolEntryId(id), false);
    }
  });

  it("an entry id isn't a virtual folder (so it's never a move/upload target check)", () => {
    assert.equal(isVirtualFolderId(agentToolEntryId("library", "x")), false);
  });
});

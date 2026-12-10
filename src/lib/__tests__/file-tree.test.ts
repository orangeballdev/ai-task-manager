import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentToolEntryId, isAgentToolEntryId, isVirtualFolderId, parseAgentToolEntryId } from "../file-tree";

describe("Agent tools entry ids", () => {
  it("round-trips every kind", () => {
    for (const kind of ["file", "package", "component"] as const) {
      const id = agentToolEntryId(kind, "abc-1.2_x");
      assert.deepEqual(parseAgentToolEntryId(id), { kind, id: "abc-1.2_x", rel: [] });
      assert.equal(isAgentToolEntryId(id), true);
    }
  });

  it("round-trips a path inside a folder item without slashes in the id", () => {
    const rel = ["scripts", "reels", "reel_link_av.py"];
    const id = agentToolEntryId("file", "cm1", rel);
    assert.ok(!id.includes("/"));
    assert.deepEqual(parseAgentToolEntryId(id), { kind: "file", id: "cm1", rel });
    const unicode = agentToolEntryId("file", "cm1", ["Ünïcode café", "a b.txt"]);
    assert.deepEqual(parseAgentToolEntryId(unicode)?.rel, ["Ünïcode café", "a b.txt"]);
  });

  it("reads the old Library's ids as reference files, so old links keep working", () => {
    assert.deepEqual(parseAgentToolEntryId("agent-tools:library:cm9"), { kind: "file", id: "cm9", rel: [] });
  });

  it("keeps colons inside a package's inner id", () => {
    assert.deepEqual(parseAgentToolEntryId("agent-tools:package:file-a:b"), { kind: "package", id: "file-a:b", rel: [] });
  });

  it("rejects File row ids, the folder itself, unknown kinds and paths that escape", () => {
    const dotdot = agentToolEntryId("file", "x", ["a"]).replace(/:[^:]+$/, `:${btoa("a/../b").replace(/=+$/, "")}`);
    for (const id of ["cmabc123", "agent-tools", "agent-tools:", "agent-tools:library:", "agent-tools:other:x", "agent-tools:file:x:not+b64", "agent-tools:file:x:a:b", dotdot, "task-outputs", "", null, undefined]) {
      assert.equal(parseAgentToolEntryId(id), null, String(id));
      assert.equal(isAgentToolEntryId(id), false);
    }
  });

  it("an entry id isn't a virtual folder (so it's never a move/upload target check)", () => {
    assert.equal(isVirtualFolderId(agentToolEntryId("file", "x")), false);
  });
});

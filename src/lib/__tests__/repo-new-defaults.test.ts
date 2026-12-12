import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultTeamForNewRepo } from "../repo-new-defaults";

const coder = { id: "coder", isDefault: true, workload: "coding" };
const other = { id: "other", isDefault: false, workload: null };

describe("defaultTeamForNewRepo", () => {
  it("uses the default team when the caller didn't choose one", () => {
    assert.equal(defaultTeamForNewRepo(undefined, undefined, [other, coder]), "coder");
    assert.equal(defaultTeamForNewRepo(undefined, "coding", [coder]), "coder");
  });

  it("never overrides an explicit choice, including 'no team'", () => {
    assert.equal(defaultTeamForNewRepo(null, undefined, [coder]), undefined);
    assert.equal(defaultTeamForNewRepo("other", undefined, [coder, other]), undefined);
  });

  it("skips a default team meant for another workload", () => {
    assert.equal(defaultTeamForNewRepo(undefined, "video", [coder]), undefined);
    assert.equal(defaultTeamForNewRepo(undefined, "video", [{ id: "any", isDefault: true, workload: null }]), "any");
  });

  it("returns undefined when there's no default team", () => {
    assert.equal(defaultTeamForNewRepo(undefined, undefined, []), undefined);
    assert.equal(defaultTeamForNewRepo(undefined, undefined, [other]), undefined);
  });
});

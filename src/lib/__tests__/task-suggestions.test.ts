// Suggested tasks — pure rules for proposals (from agents, or left by the removed per-repo scans):
// size/category normalizers, the dismiss reason, and what an accepted proposal becomes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  acceptedTaskContext,
  acceptedTaskText,
  normalizeCategory,
  normalizeDismissReason,
  normalizeSize,
} from "../task-suggestions";

describe("normalizers", () => {
  it("maps loose sizes and categories", () => {
    assert.equal(normalizeSize("L"), "l");
    assert.equal(normalizeSize("large"), "l");
    assert.equal(normalizeSize("tiny"), "xs");
    assert.equal(normalizeSize(undefined), "s");
    assert.equal(normalizeCategory("FIXME"), "todo");
    assert.equal(normalizeCategory("dead code"), "dead_code");
    assert.equal(normalizeCategory("vulnerability"), "security");
    assert.equal(normalizeCategory("whatever"), "other");
  });

  it("normalises a dismiss reason", () => {
    assert.equal(normalizeDismissReason("  we   pin it  "), "we pin it");
    assert.equal(normalizeDismissReason("   "), null);
    assert.equal(normalizeDismissReason(42), null);
    assert.ok((normalizeDismissReason("a".repeat(1000)) ?? "").length <= 300);
  });
});

describe("acceptedTaskText", () => {
  const p = { title: "Upgrade lodash", description: "Bump it." };

  it("keeps the proposal's text without edits", () => {
    assert.deepEqual(acceptedTaskText(p, {}), { ok: true, title: "Upgrade lodash", description: "Bump it." });
  });

  it("applies edits; a blank title falls back, a blank description is refused", () => {
    assert.deepEqual(acceptedTaskText(p, { title: " New title ", description: " New desc " }), { ok: true, title: "New title", description: "New desc" });
    assert.deepEqual(acceptedTaskText(p, { title: "  " }), { ok: true, title: "Upgrade lodash", description: "Bump it." });
    assert.equal(acceptedTaskText(p, { description: "  " }).ok, false);
    assert.equal(acceptedTaskText(p, { title: 5 }).ok, false);
  });

  it("builds the context from the rationale", () => {
    assert.match(acceptedTaskContext({ rationale: "CVE-2021-23337", category: "dependencies", size: "s" }) ?? "", /Dependencies, size S\). Why it's worth doing: CVE-2021-23337/);
    assert.equal(acceptedTaskContext({ rationale: " ", category: "x", size: "s" }), null);
    assert.match(acceptedTaskContext({ rationale: "Old", category: "dependencies", size: "s", agentId: "a1" }) ?? "", /^Suggested by an agent/);
  });
});

// Suggested tasks — pure rules: parsing the scan agent's proposals file, de-duplication against
// open tasks / earlier proposals / dismissals, accept edits and the scan prompt.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SUGGESTIONS_FILE,
  acceptedTaskContext,
  acceptedTaskText,
  buildScanContext,
  buildScanDescription,
  dedupeProposals,
  isDuplicateProposal,
  normalizeCategory,
  normalizeDismissReason,
  normalizeSize,
  parseProposalsFile,
  type KnownItem,
  type ProposalCandidate,
} from "../task-suggestions";

function candidate(title: string, description = `Do: ${title}.`): ProposalCandidate {
  return { title, description, rationale: "because", size: "s", category: "other" };
}

describe("parseProposalsFile", () => {
  it("parses a list and normalises size/category", () => {
    const out = parseProposalsFile(JSON.stringify([
      { title: "  Upgrade   lodash ", description: "Bump lodash to 4.17.21.", rationale: "CVE", size: "Medium", category: "deps" },
      { title: "Fix flaky test", description: "Stabilise it.", why: "CI fails", effort: "xs", category: "Tests" },
    ]));
    assert.ok(out);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { title: "Upgrade lodash", description: "Bump lodash to 4.17.21.", rationale: "CVE", size: "m", category: "dependencies" });
    assert.equal(out[1]!.rationale, "CI fails");
    assert.equal(out[1]!.size, "xs");
    assert.equal(out[1]!.category, "tests");
  });

  it("accepts { proposals: [...] } and skips entries without a title or description", () => {
    const out = parseProposalsFile(JSON.stringify({ proposals: [{ title: "A" }, { description: "no title" }, { title: "B", description: "b" }, 7, null] }));
    assert.deepEqual(out?.map((p) => p.title), ["B"]);
  });

  it("returns null for non-JSON or the wrong shape, [] for an empty list", () => {
    assert.equal(parseProposalsFile("not json"), null);
    assert.equal(parseProposalsFile(JSON.stringify({ foo: 1 })), null);
    assert.deepEqual(parseProposalsFile("[]"), []);
  });

  it("clips overlong text", () => {
    const out = parseProposalsFile(JSON.stringify([{ title: "x".repeat(500), description: "y".repeat(10_000), rationale: "z".repeat(2000) }]));
    assert.ok(out && out[0]!.title.length <= 120 && out[0]!.description.length <= 4000 && out[0]!.rationale.length <= 600);
  });
});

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

describe("isDuplicateProposal", () => {
  it("matches the same title regardless of case and punctuation", () => {
    assert.ok(isDuplicateProposal(candidate("Upgrade React to v19!"), { title: "upgrade react to v19" }));
  });

  it("matches close titles", () => {
    assert.ok(isDuplicateProposal(candidate("Add unit tests for the billing invoice parser"), { title: "Add tests for billing invoice parser" }));
  });

  it("matches related titles with a close description", () => {
    const desc = "Replace the deprecated request package in src/http/client.ts with fetch and remove it from package.json";
    assert.ok(isDuplicateProposal(
      candidate("Drop the request dependency", desc),
      { title: "Remove deprecated request package", description: `${desc}; keep retries.` },
    ));
  });

  it("doesn't match unrelated work", () => {
    assert.ok(!isDuplicateProposal(candidate("Fix XSS in the comment renderer"), { title: "Upgrade lodash to 4.17.21" }));
    assert.ok(!isDuplicateProposal(candidate("Document the deploy script"), { title: "Add tests for the deploy script", description: "Write tests." }));
  });
});

describe("dedupeProposals", () => {
  const known: KnownItem[] = [
    { kind: "task", title: "Upgrade lodash to 4.17.21" },
    { kind: "pending", title: "Add tests for the billing invoice parser" },
    { kind: "dismissed", title: "Rewrite README setup section", reason: "We're replacing the README" },
  ];

  it("drops candidates matching open tasks, pending proposals and dismissals", () => {
    const r = dedupeProposals(
      [candidate("Upgrade lodash to 4.17.21"), candidate("Add unit tests for billing invoice parser"), candidate("Rewrite the README setup section"), candidate("Fix XSS in comment renderer")],
      known,
      5,
    );
    assert.deepEqual(r.kept.map((c) => c.title), ["Fix XSS in comment renderer"]);
    assert.deepEqual(r.duplicates.map((d) => d.kind), ["task", "pending", "dismissed"]);
  });

  it("drops duplicates within the same batch", () => {
    const r = dedupeProposals([candidate("Remove dead code in utils"), candidate("Remove dead code in utils!")], [], 5);
    assert.equal(r.kept.length, 1);
    assert.equal(r.duplicates[0]!.kind, "batch");
  });

  it("caps the number kept and counts the rest", () => {
    const r = dedupeProposals([candidate("Fix alpha parser"), candidate("Document beta module"), candidate("Upgrade gamma client")], [], 2);
    assert.equal(r.kept.length, 2);
    assert.equal(r.overCap, 1);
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
  });
});

describe("scan prompt", () => {
  it("is read-only, names the file and the cap", () => {
    const d = buildScanDescription({ alias: "api", maxProposals: 3 });
    assert.match(d, /up to 3 worthwhile to-do tasks/);
    assert.match(d, /do NOT edit/);
    assert.match(d, /do NOT commit, push/);
    assert.ok(d.includes(SUGGESTIONS_FILE));
  });

  it("lists known items with dismiss reasons, open work first, capped", () => {
    assert.equal(buildScanContext([]), null);
    const ctx = buildScanContext([
      { kind: "dismissed", title: "Rewrite README", reason: "We're replacing it" },
      { kind: "task", title: "Upgrade lodash" },
    ])!;
    assert.ok(ctx.indexOf("Upgrade lodash") < ctx.indexOf("Rewrite README"));
    assert.match(ctx, /the user said: "We're replacing it"/);
    const many = Array.from({ length: 100 }, (_, i): KnownItem => ({ kind: "task", title: `Task ${i}` }));
    assert.match(buildScanContext(many)!, /and 20 more/);
  });
});

// Agent memory, pure rules: token estimate, the injected block, proposals (validation, dupes,
// cap, pending limit), the cycle's memoryNotes/usedNotes, expiry, and all-or-nothing edits
// against the hard cap.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MEMORY_CAP_TOKENS,
  MAX_NOTES_PER_CYCLE,
  MAX_NOTE_CHARS,
  MAX_PENDING_NOTES,
  MAX_PINNED_FACTS,
  buildMemoryBlock,
  DEFAULT_MEMORY_EXPIRY_DAYS,
  daysSinceUse,
  daysUntilExpiry,
  estimateTokens,
  expiredNotes,
  expiryDaysFromCycles,
  isDuplicateNote,
  memoryUsage,
  normalizeNoteText,
  parseCycleMemory,
  parseMemoryUpdate,
  parseNoteProposal,
  planMemoryUpdate,
  noteActionDetail,
  proposalProblem,
  saveProblem,
  serializeMemory,
  type MemoryNote,
  type MemorySettings,
} from "../agent-memory";
import { parseAgentInput } from "../agents";

const pinned = (id: string, text: string): MemoryNote => ({ id, kind: "pinned", status: "active", text, lastUsedCycle: 0 });
const learned = (id: string, text: string, lastUsedCycle = 0, status: "active" | "pending" = "active"): MemoryNote => ({ id, kind: "learned", status, text, lastUsedCycle });
const S = (p: Partial<MemorySettings> = {}): MemorySettings => ({ capTokens: 100, expiryDays: 60, cycle: 5, ...p });
const NOW = new Date("2026-06-01T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

describe("estimateTokens / normalizeNoteText / isDuplicateNote", () => {
  it("estimates ≈4 characters per token", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
    assert.equal(estimateTokens("x".repeat(400)), 100);
  });
  it("collapses whitespace and blank-line runs", () => {
    assert.equal(normalizeNoteText("  a   b \r\n\n\n\n c  "), "a b\n\nc");
  });
  it("treats notes differing only in case/punctuation as duplicates", () => {
    assert.equal(isDuplicateNote("Use the Stripe connector!", [{ text: "use the stripe connector" }]), true);
    assert.equal(isDuplicateNote("Use the Notion connector", [{ text: "use the stripe connector" }]), false);
  });
});

describe("memoryUsage / expiry", () => {
  it("counts only approved learned notes against the cap, pinned separately", () => {
    const notes = [pinned("p", "x".repeat(40)), learned("a", "x".repeat(80)), learned("b", "x".repeat(400), 0, "pending")];
    const u = memoryUsage(notes, 100);
    assert.equal(u.learnedTokens, 20);
    assert.equal(u.pinnedTokens, 10);
    assert.equal(u.remainingTokens, 80);
    assert.equal(u.fraction, 0.2);
  });
  it("forgets learned notes unused for expiryDays days — however many cycles ran; pinned and pending never expire", () => {
    const notes: MemoryNote[] = [
      { ...pinned("p", "fact"), lastUsedAt: daysAgo(400) },
      { ...learned("old", "old", 0), lastUsedAt: daysAgo(61) },
      // A daily agent ran 40 cycles since this monthly lesson was used — it's kept (days, not cycles).
      { ...learned("monthly", "monthly", 0), lastUsedAt: daysAgo(40) },
      { ...learned("pend", "pend", 0, "pending"), lastUsedAt: daysAgo(400) },
    ];
    assert.deepEqual(expiredNotes(notes, { expiryDays: 60 }, NOW).map((n) => n.id), ["old"]);
    assert.deepEqual(expiredNotes(notes, { expiryDays: 90 }, NOW).map((n) => n.id), []);
    assert.equal(daysUntilExpiry({ lastUsedAt: daysAgo(40) }, { expiryDays: 60 }, NOW), 20);
    assert.equal(daysUntilExpiry({ lastUsedAt: daysAgo(75) }, { expiryDays: 60 }, NOW), 0);
    assert.equal(daysSinceUse({ lastUsedAt: null }, NOW), 0);
    assert.equal(DEFAULT_MEMORY_EXPIRY_DAYS, 60);
  });
  it("converts the old cycle setting to days by the agent's cadence, within limits", () => {
    assert.equal(expiryDaysFromCycles(10), 10);
    assert.equal(expiryDaysFromCycles(10, 7), 70);
    assert.equal(expiryDaysFromCycles(3, 30), 90);
    assert.equal(expiryDaysFromCycles(200, 30), 365);
    assert.equal(expiryDaysFromCycles(2, 1 / 24), 1);
    assert.equal(expiryDaysFromCycles(5, Number.NaN), 5);
  });
});

describe("buildMemoryBlock", () => {
  it("injects pinned facts and approved notes (with ids), never pending ones or history", () => {
    const b = buildMemoryBlock([pinned("p1", "Use the Stripe connector."), learned("n1", "Staging needs\nthe VPN."), learned("n2", "Not approved yet", 0, "pending")]);
    assert.match(b, /^## Memory/);
    assert.match(b, /Pinned facts[^\n]*\n- Use the Stripe connector\./);
    assert.match(b, /- \[n1\] Staging needs \/ the VPN\./);
    assert.doesNotMatch(b, /Not approved yet/);
    assert.match(b, /usedNotes/);
    assert.match(b, /Task history and logs aren't memory/);
  });
  it("says so when empty", () => {
    assert.match(buildMemoryBlock([]), /\(empty/);
  });
});

describe("proposals", () => {
  it("validates one note", () => {
    assert.deepEqual(parseNoteProposal({ text: "  Staging  needs the VPN. ", reason: "Deploys failed" }), { ok: true, value: { text: "Staging needs the VPN.", reason: "Deploys failed" } });
    assert.equal(parseNoteProposal({ text: "" }).ok, false);
    assert.equal(parseNoteProposal({ text: "x".repeat(MAX_NOTE_CHARS + 1) }).ok, false);
    assert.equal(parseNoteProposal("nope").ok, false);
  });
  it("refuses duplicates, notes bigger than the cap, and too many waiting", () => {
    const existing = [learned("a", "Staging needs the VPN")];
    assert.match(proposalProblem({ text: "staging needs the VPN.", reason: "" }, existing, 100)!, /already has/);
    assert.match(proposalProblem({ text: "x".repeat(500), reason: "" }, [], 100)!, /bigger than the whole memory cap/);
    const waiting = Array.from({ length: MAX_PENDING_NOTES }, (_, i) => learned(`p${i}`, `pending ${i}`, 0, "pending"));
    assert.match(proposalProblem({ text: "new", reason: "" }, waiting, 100)!, /already waiting/);
    assert.equal(proposalProblem({ text: "new", reason: "" }, existing, 100), null);
  });
  it("reads the id of the note to replace, bracketed or not", () => {
    for (const body of [{ text: "New text", id: "[n1]" }, { text: "New text", noteId: "n1" }]) {
      const r = parseNoteProposal(body);
      assert.deepEqual(r.ok && r.value, { text: "New text", reason: "", id: "n1" });
    }
    assert.equal(parseNoteProposal({ text: "x", id: 3 }).ok, false);
  });

  it("saving without approval: only its own active learned notes, no duplicates, never past the cap", () => {
    const notes = [pinned("p1", "Fact"), learned("n1", "x".repeat(200)), learned("n2", "Use Node 20."), learned("w1", "Waiting note", 0, "pending")];
    const code = (p: { text: string; id?: string }, cap = 100) => saveProblem({ reason: "", ...p }, notes, cap)?.code ?? null;
    assert.equal(code({ text: "Something new" }), null);
    assert.equal(code({ text: "Use Node 22.", id: "n2" }), null);
    assert.equal(code({ text: "use node 20" }), "invalid_state", "duplicate");
    assert.equal(code({ text: "x".repeat(200), id: "n2" }), "invalid_state", "duplicate of another note");
    assert.equal(code({ text: "Use Node 20!", id: "n2" }), null, "rewording the note itself isn't a duplicate");
    assert.equal(code({ text: "New fact", id: "p1" }), "forbidden");
    assert.equal(code({ text: "New text", id: "w1" }), "invalid_state");
    assert.equal(code({ text: "New text", id: "another-agents-note" }), "not_found");
    assert.equal(code({ text: "y".repeat(300) }), "memory_full");
    assert.equal(code({ text: "y".repeat(300), id: "n2" }), "memory_full");
    assert.equal(code({ text: "y".repeat(180), id: "n1" }, 20), null, "an agent already over its cap can shorten a note");
    assert.match(saveProblem({ text: "y".repeat(300), reason: "" }, notes, 100)?.message ?? "", /128 tokens, over the 100-token memory cap/);
  });

  it("describes a saved, updated and proposed note for the cycle's actions", () => {
    assert.equal(noteActionDetail("saved", "Use Node 20."), "Saved a memory note: “Use Node 20.”");
    assert.equal(noteActionDetail("updated", "Use Node 20."), "Updated a memory note: “Use Node 20.”");
    assert.match(noteActionDetail("proposed", "Use Node 20."), /waiting for approval/);
  });

  it("reads memoryNotes and usedNotes from the actions file, capped per cycle", () => {
    const r = parseCycleMemory({
      memoryNotes: ["one", { text: "two", reason: "r" }, { text: "" }, "ONE", "three", "four"],
      usedNotes: ["a", "a", " [b] ", 3],
    });
    assert.deepEqual(r.notes.map((n) => n.text), ["one", "two", "three"].slice(0, MAX_NOTES_PER_CYCLE));
    assert.deepEqual(r.usedNotes, ["a", "b"]);
    assert.ok(r.warnings.some((w) => /#3 skipped/.test(w)));
    assert.ok(r.warnings.some((w) => /over the limit/.test(w)));
    assert.ok(parseCycleMemory({ memoryNotes: "x" }).warnings.some((w) => /not a list/.test(w)));
  });
});

describe("parseMemoryUpdate", () => {
  it("accepts every op and rejects bad shapes", () => {
    const r = parseMemoryUpdate({ capTokens: "500", expiryDays: 45, addPinned: "Use Stripe", edit: [{ id: "a", text: "t" }], delete: ["b"], approve: ["c", { id: "d", text: "e" }] });
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.value, { capTokens: 500, expiryDays: 45, addPinned: ["Use Stripe"], edit: [{ id: "a", text: "t" }], delete: ["b"], approve: [{ id: "c" }, { id: "d", text: "e" }] });
    // The old field still works: converted to days by the agent's cadence; expiryDays wins when both are given.
    assert.deepEqual(parseMemoryUpdate({ expiryCycles: 5 }, { daysPerCycle: 7 }), { ok: true, value: { expiryDays: 35 } });
    assert.deepEqual(parseMemoryUpdate({ expiryCycles: 5, expiryDays: 20 }), { ok: true, value: { expiryDays: 20 } });
    assert.equal(parseMemoryUpdate({ expiryDays: 0 }).ok, false);
    assert.equal(parseMemoryUpdate({ expiryDays: 400 }).ok, false);
    assert.equal(parseMemoryUpdate({}).ok, false);
    assert.equal(parseMemoryUpdate({ capTokens: 5 }).ok, false);
    assert.equal(parseMemoryUpdate({ expiryCycles: 1.5 }).ok, false);
    assert.equal(parseMemoryUpdate({ delete: "a" }).ok, false);
    assert.equal(parseMemoryUpdate({ memory: "x" }).ok, false);
  });
});

describe("planMemoryUpdate", () => {
  const notes = [pinned("p1", "Use Stripe"), learned("n1", "x".repeat(200), 1), learned("n2", "y".repeat(160), 0, "pending")];

  it("adds pinned facts, edits, deletes and approves — approved/edited notes count as used now", () => {
    const r = planMemoryUpdate(notes, S(), { addPinned: ["Brand colours are blue", "use stripe"], delete: ["p1"], approve: [{ id: "n2" }], edit: [{ id: "n1", text: "short" }] });
    assert.ok(r.ok, !r.ok ? r.message : "");
    const p = r.value;
    assert.deepEqual(p.deletes, ["p1"]);
    // "use stripe" duplicates p1, but p1 is deleted first, so it's added.
    assert.deepEqual(p.creates.map((c) => c.text), ["Brand colours are blue", "use stripe"]);
    assert.deepEqual(p.updates.find((u) => u.id === "n1"), { id: "n1", text: "short", lastUsedCycle: 5 });
    assert.deepEqual(p.updates.find((u) => u.id === "n2"), { id: "n2", status: "active", lastUsedCycle: 5 });
  });

  it("refuses an approval that would exceed the cap (hard cap), naming it", () => {
    const r = planMemoryUpdate(notes, S({ capTokens: 80 }), { approve: [{ id: "n2" }] });
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.message : "", /over the 80-token memory cap/);
    // Freeing room in the same update makes it fit.
    assert.ok(planMemoryUpdate(notes, S({ capTokens: 80 }), { delete: ["n1"], approve: [{ id: "n2" }] }).ok);
  });

  it("refuses lowering the cap below what's stored, but lets an over-cap agent delete or shorten", () => {
    assert.equal(planMemoryUpdate(notes, S(), { capTokens: 40 }).ok, false);
    const over = S({ capTokens: 20 });
    assert.ok(planMemoryUpdate(notes, over, { edit: [{ id: "n1", text: "x".repeat(100) }] }).ok);
    assert.ok(planMemoryUpdate(notes, over, { delete: ["n1"] }).ok);
  });

  it("rejects unknown ids, empty text, approving a non-pending note and too many pinned facts", () => {
    assert.match((planMemoryUpdate(notes, S(), { delete: ["zz"] }) as { message: string }).message, /No memory note/);
    assert.equal(planMemoryUpdate(notes, S(), { edit: [{ id: "p1", text: "  " }] }).ok, false);
    assert.match((planMemoryUpdate(notes, S(), { approve: [{ id: "n1" }] }) as { message: string }).message, /isn't waiting/);
    const many = Array.from({ length: MAX_PINNED_FACTS }, (_, i) => `fact ${i}`);
    assert.equal(planMemoryUpdate(notes, S(), { addPinned: many }).ok, false);
  });
});

describe("serializeMemory", () => {
  it("splits pinned / notes / pending with sizes, expiry and the block", () => {
    const rows = [
      { id: "p1", kind: "pinned", status: "active", text: "Use Stripe", lastUsedCycle: 0, createdAt: new Date(0), updatedAt: new Date(0) },
      { id: "n1", kind: "learned", status: "active", text: "x".repeat(40), lastUsedCycle: 4, createdAt: new Date(0), updatedAt: new Date(0) },
      { id: "n2", kind: "learned", status: "pending", text: "later", lastUsedCycle: 0, createdAt: new Date(0), updatedAt: new Date(0) },
    ];
    rows[1] = { ...rows[1], lastUsedAt: daysAgo(10) } as (typeof rows)[number];
    const m = serializeMemory({ id: "a", memoryCapTokens: null, memoryExpiryDays: 30, memoryCycle: 5 }, rows, NOW);
    assert.equal(m.capTokens, DEFAULT_MEMORY_CAP_TOKENS);
    assert.deepEqual([m.pinned.length, m.notes.length, m.pending.length], [1, 1, 1]);
    assert.equal(m.notes[0].tokens, 10);
    assert.equal(m.notes[0].lastUsedCyclesAgo, 1);
    assert.equal(m.notes[0].lastUsedDaysAgo, 10);
    assert.equal(m.notes[0].expiresInDays, 20);
    assert.equal(m.pinned[0].expiresInDays, null);
    assert.equal(m.expiryDays, 30);
    assert.equal(m.usage.learnedTokens, 10);
    assert.match(m.block, /\[n1\]/);
  });
});

describe("parseAgentInput memory settings", () => {
  const opts = { cronError: () => null };
  it("accepts the cap and expiry, and points the old free-text field at the memory API", () => {
    const r = parseAgentInput({ memoryCapTokens: 1500, memoryExpiryDays: 90 }, "update", opts);
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.value, { memoryCapTokens: 1500, memoryExpiryDays: 90 });
    // The old memoryExpiryCycles still works, converted to days at the agent's cadence.
    const old = parseAgentInput({ memoryExpiryCycles: 4 }, "update", { ...opts, daysPerCycle: 7 });
    assert.deepEqual(old.ok && old.value, { memoryExpiryDays: 28 });
    assert.equal(parseAgentInput({ memoryExpiryDays: 0 }, "update", opts).ok, false);
    assert.deepEqual((parseAgentInput({ selfReviewEnabled: false }, "update", opts) as { value: unknown }).value, { selfReviewEnabled: false });
    assert.equal(parseAgentInput({ selfReviewEnabled: "no" }, "update", opts).ok, false);
    assert.equal(parseAgentInput({ memoryCapTokens: 5 }, "update", opts).ok, false);
    const legacy = parseAgentInput({ memory: "notes" }, "update", opts);
    assert.equal(legacy.ok, false);
    assert.match(!legacy.ok ? legacy.message : "", /update_agent_memory/);
  });
});

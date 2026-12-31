/**
 * Agent memory — the DB half (pure rules in src/lib/agent-memory.ts). Shared by the Memory tab
 * (/api/agents/[id]/memory*), /api/v1/agents/{id}/memory*, the MCP tools get_agent_memory /
 * update_agent_memory / propose_memory_note, decisions by `memory_note:<id>` (inbox-store.ts) and the cycle runner
 * (loadMemoryBlock at cycle start, applyCycleMemory at finalize).
 */
import { prisma } from "./db";
import { nextCronAfter } from "./cron-schedule";
import {
  DEFAULT_MEMORY_CAP_TOKENS,
  DEFAULT_MEMORY_EXPIRY_DAYS,
  buildMemoryBlock,
  estimateTokens,
  expiredNotes,
  noteActionDetail,
  memoryUsage,
  parseMemoryUpdate,
  parseNoteProposal,
  planMemoryUpdate,
  proposalProblem,
  quoteNote,
  saveProblem,
  serializeMemory,
  toMemoryNote,
  type MemoryNote,
  type MemorySettings,
  type NoteOutcome,
  type NoteProposal,
  type PublicAgentMemory,
  type PublicMemoryNote,
} from "./agent-memory";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type MemoryServiceResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): MemoryServiceResult<never> {
  return { ok: false, status, code, message };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function settingsOf(a: any): MemorySettings {
  return {
    capTokens: a.memoryCapTokens ?? DEFAULT_MEMORY_CAP_TOKENS,
    expiryDays: a.memoryExpiryDays ?? DEFAULT_MEMORY_EXPIRY_DAYS,
    cycle: a.memoryCycle ?? 0,
  };
}

/**
 * The agent's usual days between wakes, from its cron schedule (two consecutive slots); 1 when it
 * has none. Converts the old cycle-based expiry setting to days.
 */
export function daysPerCycleFor(schedule: string | null | undefined, now: Date = new Date()): number {
  if (!schedule) return 1;
  try {
    const first = nextCronAfter(schedule, now);
    const second = first ? nextCronAfter(schedule, first) : null;
    if (!first || !second) return 1;
    return Math.max(1 / 24, (second.getTime() - first.getTime()) / 86_400_000);
  } catch {
    return 1;
  }
}

async function loadAgentRow(id: unknown, db: Db) {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.agent.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No agent with id '${id}'.`);
  return { ok: true as const, value: row };
}

async function noteRows(agentId: string, db: Db) {
  return db.agentMemoryNote.findMany({ where: { agentId }, orderBy: { createdAt: "asc" } });
}

/** The agent's whole memory: pinned facts, learned notes, pending proposals, usage vs the cap. */
export async function getAgentMemory(agentId: unknown, db: Db = prisma): Promise<MemoryServiceResult<PublicAgentMemory>> {
  const loaded = await loadAgentRow(agentId, db);
  if (!loaded.ok) return loaded;
  return { ok: true, value: serializeMemory(loaded.value, await noteRows(loaded.value.id, db)) };
}

/** A compact count per agent, for the agent card ("2 pinned · 4 notes (≈610 / 2,000)"). Never throws. */
export async function memorySummaryFor(agent: { id: string; memoryCapTokens?: number | null }, db: Db = prisma): Promise<{ pinned: number; notes: number; pending: number; learnedTokens: number; capTokens: number }> {
  try {
    const notes: MemoryNote[] = (await noteRows(agent.id, db)).map(toMemoryNote);
    const usage = memoryUsage(notes, agent.memoryCapTokens ?? DEFAULT_MEMORY_CAP_TOKENS);
    return {
      pinned: notes.filter((n) => n.kind === "pinned").length,
      notes: notes.filter((n) => n.kind === "learned" && n.status === "active").length,
      pending: notes.filter((n) => n.status === "pending").length,
      learnedTokens: usage.learnedTokens,
      capTokens: usage.capTokens,
    };
  } catch {
    return { pinned: 0, notes: 0, pending: 0, learnedTokens: 0, capTokens: agent.memoryCapTokens ?? DEFAULT_MEMORY_CAP_TOKENS };
  }
}

/**
 * Edit the memory — settings (capTokens, expiryDays — or the old expiryCycles, converted), new pinned facts, edits, deletes and
 * approvals — all-or-nothing (planMemoryUpdate). 400 for a bad body, 404 for an unknown note,
 * 409 `memory_full` when the active learned notes would exceed the cap.
 */
export async function updateAgentMemory(agentId: unknown, body: unknown, now: Date = new Date(), db: Db = prisma): Promise<MemoryServiceResult<PublicAgentMemory>> {
  return withAgentLock(String(agentId), () => applyMemoryUpdate(agentId, body, now, db));
}

async function applyMemoryUpdate(agentId: unknown, body: unknown, now: Date, db: Db): Promise<MemoryServiceResult<PublicAgentMemory>> {
  const loaded = await loadAgentRow(agentId, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const input = parseMemoryUpdate(body, { daysPerCycle: daysPerCycleFor(a.schedule, now) });
  if (!input.ok) return fail(400, "invalid_request", input.message);
  const rows = await noteRows(a.id, db);
  const plan = planMemoryUpdate(rows.map(toMemoryNote), settingsOf(a), input.value);
  if (!plan.ok) {
    const code = /^No memory note/.test(plan.message) ? "not_found" : /memory cap/.test(plan.message) ? "memory_full" : /waiting for approval/.test(plan.message) ? "invalid_state" : "invalid_request";
    return fail(code === "not_found" ? 404 : code === "invalid_request" ? 400 : 409, code, plan.message);
  }
  const p = plan.value;
  // One batch transaction (Prisma queries are lazy until awaited), so the update is all-or-nothing.
  const ops: unknown[] = [];
  if (Object.keys(p.settings).length) {
    ops.push(db.agent.update({
      where: { id: a.id },
      data: {
        ...(p.settings.capTokens !== undefined ? { memoryCapTokens: p.settings.capTokens } : {}),
        ...(p.settings.expiryDays !== undefined ? { memoryExpiryDays: p.settings.expiryDays } : {}),
      },
    }));
  }
  if (p.deletes.length) ops.push(db.agentMemoryNote.deleteMany({ where: { agentId: a.id, id: { in: p.deletes } } }));
  for (const u of p.updates) {
    const { id, ...data } = u;
    ops.push(db.agentMemoryNote.update({ where: { id }, data: { ...data, ...(data.lastUsedCycle !== undefined ? { lastUsedAt: now } : {}) } }));
  }
  for (const c of p.creates) ops.push(db.agentMemoryNote.create({ data: { agentId: a.id, ...c } }));
  if (ops.length) await db.$transaction(ops);
  return getAgentMemory(a.id, db);
}

/** One memory change per agent at a time (in this process), so parallel tool calls can't pass the cap together. */
const saving = new Map<string, Promise<unknown>>();

async function withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const previous = saving.get(agentId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  saving.set(agentId, tail);
  try {
    return await run;
  } finally {
    if (saving.get(agentId) === tail) saving.delete(agentId);
  }
}

/**
 * Add a learned note, or replace one by id (`noteId`) — `propose_memory_note` or a POST. By
 * default it is saved at once; with the agent's requireMemoryApproval on (or `needsApproval`: a
 * run that isn't this agent's own) a new note waits on the Memory tab and replacing one is refused.
 * 409 when it duplicates a note, would pass the cap (`memory_full`), or too many already wait.
 */
export async function proposeMemoryNote(
  agentId: unknown,
  body: unknown,
  opts: { cycleId?: string | null; needsApproval?: boolean } = {},
  db: Db = prisma,
): Promise<MemoryServiceResult<{ outcome: NoteOutcome; note: PublicMemoryNote }>> {
  return withAgentLock(String(agentId), () => addMemoryNote(agentId, body, opts, db));
}

async function addMemoryNote(
  agentId: unknown,
  body: unknown,
  opts: { cycleId?: string | null; needsApproval?: boolean },
  db: Db,
): Promise<MemoryServiceResult<{ outcome: NoteOutcome; note: PublicMemoryNote }>> {
  const loaded = await loadAgentRow(agentId, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const p = parseNoteProposal(body);
  if (!p.ok) return fail(400, "invalid_request", p.message);
  const notes = (await noteRows(a.id, db)).map(toMemoryNote);
  const { capTokens } = settingsOf(a);
  if (a.requireMemoryApproval || opts.needsApproval) {
    if (p.value.id) {
      return fail(409, "invalid_state", opts.needsApproval
        ? "Only the agent itself can update its memory notes. Send a new note instead; it will wait for the user's approval."
        : "This agent's memory notes need the user's approval, so it can't update one itself. Send the corrected note as a new one and say in 'reason' which note it replaces.");
    }
    const problem = proposalProblem(p.value, notes, capTokens);
    if (problem) return fail(409, "invalid_state", problem);
    const row = await createPending(a, p.value, opts.cycleId ?? null, db);
    return { ok: true, value: { outcome: "proposed", note: serializeMemory(a, [row]).pending[0] } };
  }
  const saved = await saveNote(a, p.value, notes, { cycleId: opts.cycleId ?? null, cycle: a.memoryCycle ?? 0, now: new Date() }, db);
  if (!saved.ok) return saved;
  return { ok: true, value: { outcome: saved.value.outcome, note: serializeMemory(a, [saved.value.row]).notes[0] } };
}

/** Save a note without approval: a new active one, or new text for the active learned note `p.id`. */
async function saveNote(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  a: any,
  p: NoteProposal,
  notes: MemoryNote[],
  at: { cycleId: string | null; cycle: number; now: Date },
  db: Db,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<MemoryServiceResult<{ outcome: "saved" | "updated"; row: any }>> {
  const problem = saveProblem(p, notes, settingsOf(a).capTokens);
  if (problem) return fail(problem.code === "not_found" ? 404 : problem.code === "forbidden" ? 403 : 409, problem.code, problem.message);
  const data = { text: p.text, reason: p.reason || null, cycleId: at.cycleId, lastUsedCycle: at.cycle, lastUsedAt: at.now };
  if (!p.id) {
    const row = await db.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", ...data } });
    return { ok: true, value: { outcome: "saved", row } };
  }
  // The where clause repeats the rule: only this agent's own active learned notes.
  const { count } = await db.agentMemoryNote.updateMany({ where: { id: p.id, agentId: a.id, kind: "learned", status: "active" }, data });
  const row = count ? await db.agentMemoryNote.findUnique({ where: { id: p.id } }) : null;
  if (!row) return fail(404, "not_found", `This agent has no memory note with id '${p.id}'.`);
  return { ok: true, value: { outcome: "updated", row } };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function createPending(a: any, p: NoteProposal, cycleId: string | null, db: Db) {
  return db.agentMemoryNote.create({
    data: { agentId: a.id, kind: "learned", status: "pending", text: p.text, reason: p.reason || null, cycleId, lastUsedCycle: a.memoryCycle ?? 0 },
  });
}

/** Approve one pending note (decideInboxItem's approve). */
export async function approveMemoryNote(noteId: string, db: Db = prisma): Promise<MemoryServiceResult<PublicAgentMemory>> {
  const note = await db.agentMemoryNote.findUnique({ where: { id: noteId } });
  if (!note) return fail(404, "not_found", "That memory note no longer exists.");
  if (note.status !== "pending") return fail(409, "invalid_state", "That memory note was already approved.");
  return updateAgentMemory(note.agentId, { approve: [noteId] }, new Date(), db);
}

/** Discard one pending note (decideInboxItem's reject). */
export async function discardMemoryNote(noteId: string, db: Db = prisma): Promise<MemoryServiceResult<{ id: string }>> {
  const note = await db.agentMemoryNote.findUnique({ where: { id: noteId } });
  if (!note) return fail(404, "not_found", "That memory note no longer exists.");
  if (note.status !== "pending") return fail(409, "invalid_state", "That memory note was already approved. Delete it on the agent's Memory tab.");
  await db.agentMemoryNote.delete({ where: { id: noteId } });
  return { ok: true, value: { id: noteId } };
}

/** Pending notes of every agent (the memory_note items, counted for the agent status), with each agent's usage. */
export async function loadPendingMemoryNotes(db: Db = prisma) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: any[] = await db.agentMemoryNote.findMany({ where: { status: "pending" }, orderBy: { createdAt: "desc" }, take: 200 });
  if (rows.length === 0) return [];
  const agentIds = [...new Set(rows.map((r) => r.agentId))];
  const [agents, active] = await Promise.all([
    db.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, memoryCapTokens: true } }),
    db.agentMemoryNote.findMany({ where: { agentId: { in: agentIds }, kind: "learned", status: "active" }, select: { agentId: true, text: true } }),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cap = new Map<string, number>(agents.map((a: any) => [a.id, a.memoryCapTokens ?? DEFAULT_MEMORY_CAP_TOKENS]));
  const used = new Map<string, number>();
  for (const n of active as { agentId: string; text: string }[]) used.set(n.agentId, (used.get(n.agentId) ?? 0) + estimateTokens(n.text));
  return rows.map((r) => ({ ...r, usedTokens: used.get(r.agentId) ?? 0, capTokens: cap.get(r.agentId) ?? DEFAULT_MEMORY_CAP_TOKENS }));
}

/** The memory block a cycle starts with (pinned facts + active learned notes). */
export async function loadMemoryBlock(agentId: string, db: Db = prisma): Promise<string> {
  const [a, rows] = await Promise.all([db.agent.findUnique({ where: { id: agentId }, select: { memoryCapTokens: true } }), noteRows(agentId, db)]);
  return buildMemoryBlock(rows.map(toMemoryNote), a?.memoryCapTokens ?? DEFAULT_MEMORY_CAP_TOKENS);
}

/**
 * At the end of a planning cycle: mark the notes it cited as used, advance the agent's memory
 * cycle count, forget learned notes unused for `expiryDays` days, and save the notes it wrote (or
 * queue them for approval when the agent's requireMemoryApproval is on). Returns lines for the
 * cycle's actions.
 */
export async function applyCycleMemory(
  agentId: string,
  cycle: { id: string; usedNotes: string[]; notes: NoteProposal[] },
  now: Date = new Date(),
  db: Db = prisma,
): Promise<{ detail: string; warning?: boolean }[]> {
  return withAgentLock(agentId, () => applyMemory(agentId, cycle, now, db));
}

async function applyMemory(
  agentId: string,
  cycle: { id: string; usedNotes: string[]; notes: NoteProposal[] },
  now: Date,
  db: Db,
): Promise<{ detail: string; warning?: boolean }[]> {
  const out: { detail: string; warning?: boolean }[] = [];
  const a = await db.agent.findUnique({ where: { id: agentId } });
  if (!a) return out;
  const nextCycle = (a.memoryCycle ?? 0) + 1;
  const rows = await noteRows(agentId, db);
  const activeIds = new Set(rows.filter((r: { kind: string; status: string }) => r.kind === "learned" && r.status === "active").map((r: { id: string }) => r.id));
  const used = cycle.usedNotes.filter((id) => activeIds.has(id));
  if (used.length) {
    await db.agentMemoryNote.updateMany({ where: { agentId, id: { in: used } }, data: { lastUsedCycle: nextCycle, lastUsedAt: now } });
    out.push({ detail: `Used ${used.length} learned note${used.length === 1 ? "" : "s"}.` });
  }
  const unknown = cycle.usedNotes.length - used.length;
  if (unknown > 0) out.push({ detail: `${unknown} cited note id(s) weren't active learned notes of this agent (ignored).`, warning: true });
  await db.agent.update({ where: { id: agentId }, data: { memoryCycle: nextCycle } });

  const notes: MemoryNote[] = rows.map(toMemoryNote).map((n: MemoryNote) => (used.includes(n.id) ? { ...n, lastUsedCycle: nextCycle, lastUsedAt: now } : n));
  const s = { ...settingsOf(a), cycle: nextCycle };
  const auto = !a.requireMemoryApproval;
  // A note this cycle is correcting is in use: it mustn't be forgotten just before the update.
  const updating = new Set(auto ? cycle.notes.map((p) => p.id) : []);
  const expired = expiredNotes(notes, s, now).filter((n) => !updating.has(n.id));
  if (expired.length) {
    await db.agentMemoryNote.deleteMany({ where: { agentId, id: { in: expired.map((n) => n.id) } } });
    const names = expired.map((n) => quoteNote(n.text, 60)).join(", ");
    out.push({ detail: `Forgot ${expired.length} note${expired.length === 1 ? "" : "s"} unused for ${s.expiryDays} days: ${names}` });
  }

  let remaining = notes.filter((n) => !expired.some((e) => e.id === n.id));
  for (const p of cycle.notes) {
    if (auto) {
      const saved = await saveNote(a, p, remaining, { cycleId: cycle.id, cycle: nextCycle, now }, db);
      if (!saved.ok) {
        out.push({ detail: `Memory note not ${p.id ? "updated" : "saved"}: ${saved.message} (${quoteNote(p.text)})`, warning: true });
        continue;
      }
      const note = toMemoryNote(saved.value.row);
      remaining = [...remaining.filter((n) => n.id !== note.id), note];
      out.push({ detail: noteActionDetail(saved.value.outcome, p.text) });
      continue;
    }
    const problem = proposalProblem(p, remaining, s.capTokens);
    if (problem) {
      out.push({ detail: `Memory note not proposed: ${problem}`, warning: true });
      continue;
    }
    const row = await createPending({ ...a, memoryCycle: nextCycle }, p, cycle.id, db);
    remaining = [...remaining, toMemoryNote(row)];
    out.push({ detail: noteActionDetail("proposed", p.text) });
  }
  return out;
}

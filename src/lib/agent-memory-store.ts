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
  memoryUsage,
  parseMemoryUpdate,
  parseNoteProposal,
  planMemoryUpdate,
  proposalProblem,
  serializeMemory,
  toMemoryNote,
  type MemoryNote,
  type MemorySettings,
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

/** The agent's whole memory: pinned facts, approved notes, pending proposals, usage vs the cap. */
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
 * 409 `memory_full` when approved learned notes would exceed the cap.
 */
export async function updateAgentMemory(agentId: unknown, body: unknown, now: Date = new Date(), db: Db = prisma): Promise<MemoryServiceResult<PublicAgentMemory>> {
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

/**
 * Queue a learned note for approval (the agent's `memoryNotes`, `propose_memory_note`, or a
 * user's POST). It shows up on the Memory tab; it isn't memory until approved. 409 when it duplicates a
 * note, is bigger than the whole cap, or too many proposals are already waiting.
 */
export async function proposeMemoryNote(
  agentId: unknown,
  body: unknown,
  opts: { cycleId?: string | null } = {},
  db: Db = prisma,
): Promise<MemoryServiceResult<PublicMemoryNote>> {
  const loaded = await loadAgentRow(agentId, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const p = parseNoteProposal(body);
  if (!p.ok) return fail(400, "invalid_request", p.message);
  const notes = (await noteRows(a.id, db)).map(toMemoryNote);
  const problem = proposalProblem(p.value, notes, settingsOf(a).capTokens);
  if (problem) return fail(409, "invalid_state", problem);
  const row = await createPending(a, p.value, opts.cycleId ?? null, db);
  const mem = serializeMemory(a, [row]);
  return { ok: true, value: mem.pending[0] };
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
  if (note.status !== "pending") return fail(409, "invalid_state", "That memory note was already approved — delete it on the agent's Memory tab.");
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

/** The memory block a cycle starts with (pinned facts + approved learned notes). */
export async function loadMemoryBlock(agentId: string, db: Db = prisma): Promise<string> {
  return buildMemoryBlock((await noteRows(agentId, db)).map(toMemoryNote));
}

/**
 * At the end of a planning cycle: mark the notes it cited as used, advance the agent's memory
 * cycle count, forget learned notes unused for `expiryDays` days, and queue the notes it proposed
 * for approval. Returns lines for the cycle's actions.
 */
export async function applyCycleMemory(
  agentId: string,
  cycle: { id: string; usedNotes: string[]; notes: NoteProposal[] },
  now: Date = new Date(),
  db: Db = prisma,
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
  if (unknown > 0) out.push({ detail: `${unknown} cited note id(s) weren't approved notes of this agent — ignored.`, warning: true });
  await db.agent.update({ where: { id: agentId }, data: { memoryCycle: nextCycle } });

  const notes: MemoryNote[] = rows.map(toMemoryNote).map((n: MemoryNote) => (used.includes(n.id) ? { ...n, lastUsedCycle: nextCycle, lastUsedAt: now } : n));
  const s = { ...settingsOf(a), cycle: nextCycle };
  const expired = expiredNotes(notes, s, now);
  if (expired.length) {
    await db.agentMemoryNote.deleteMany({ where: { agentId, id: { in: expired.map((n) => n.id) } } });
    const names = expired.map((n) => `“${n.text.length > 60 ? `${n.text.slice(0, 59)}…` : n.text}”`).join(", ");
    out.push({ detail: `Forgot ${expired.length} note${expired.length === 1 ? "" : "s"} unused for ${s.expiryDays} days: ${names}` });
  }

  let remaining = notes.filter((n) => !expired.some((e) => e.id === n.id));
  for (const p of cycle.notes) {
    const problem = proposalProblem(p, remaining, s.capTokens);
    if (problem) {
      out.push({ detail: `Memory note not proposed: ${problem}`, warning: true });
      continue;
    }
    const row = await createPending({ ...a, memoryCycle: nextCycle }, p, cycle.id, db);
    remaining = [...remaining, toMemoryNote(row)];
    out.push({ detail: `Proposed a memory note (waiting for approval): “${p.text.length > 80 ? `${p.text.slice(0, 79)}…` : p.text}”` });
  }
  return out;
}

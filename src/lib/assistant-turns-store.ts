// The database half of background chat turns (src/lib/assistant-turns.ts): AssistantTurn
// rows (one per turn) and their recorded events (AssistantTurnEvent).
import { prisma } from "./db";
import { AssistantBusyError, type StoredTurnEvent, type TurnEvent, type TurnKind, type TurnRow, type TurnStatus, type TurnStore } from "./assistant-turns";

interface TurnRecord {
  id: string;
  conversationId: string;
  generation: number;
  kind: string;
  status: string;
  error: string | null;
  lastSeq: number;
  stopRequested: boolean;
  heartbeatAt: Date;
  startedAt: Date;
  finishedAt: Date | null;
}

function toRow(r: TurnRecord): TurnRow {
  return {
    id: r.id,
    conversationId: r.conversationId,
    generation: r.generation,
    kind: r.kind as TurnKind,
    status: r.status as TurnStatus,
    error: r.error,
    lastSeq: r.lastSeq,
    stopRequested: r.stopRequested,
    heartbeatAt: r.heartbeatAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}

function parseEvent(data: string): TurnEvent | null {
  try {
    return JSON.parse(data) as TurnEvent;
  } catch {
    return null;
  }
}

export const prismaTurnStore: TurnStore = {
  async create({ conversationId, generation, kind }) {
    // Earlier turns are done with: their history is saved, so their events can go.
    const old: { id: string }[] = await prisma.assistantTurn.findMany({ where: { conversationId, status: { not: "running" } }, select: { id: true } });
    if (old.length) {
      const ids = old.map((t) => t.id);
      await prisma.$transaction([
        prisma.assistantTurnEvent.deleteMany({ where: { turnId: { in: ids } } }),
        prisma.assistantTurn.deleteMany({ where: { id: { in: ids } } }),
      ]);
    }
    try {
      // runningKey is unique: a second running turn in this conversation (any process) is refused.
      return toRow(await prisma.assistantTurn.create({ data: { conversationId, generation, kind, runningKey: conversationId } }));
    } catch (err) {
      if (isUniqueViolation(err)) throw new AssistantBusyError();
      throw err;
    }
  },

  async running(conversationId) {
    const r = await prisma.assistantTurn.findFirst({ where: { conversationId, status: "running" }, orderBy: { startedAt: "desc" } });
    return r ? toRow(r) : null;
  },

  async latest(conversationId) {
    const r = await prisma.assistantTurn.findFirst({ where: { conversationId }, orderBy: { startedAt: "desc" } });
    return r ? toRow(r) : null;
  },

  async find(turnId) {
    const r = await prisma.assistantTurn.findUnique({ where: { id: turnId } });
    return r ? toRow(r) : null;
  },

  async append(turnId, events) {
    if (!events.length) return;
    const last = events[events.length - 1].seq;
    await prisma.$transaction([
      prisma.assistantTurnEvent.createMany({ data: events.map((e) => ({ turnId, seq: e.seq, data: JSON.stringify(e.event) })) }),
      prisma.assistantTurn.updateMany({ where: { id: turnId, lastSeq: { lt: last } }, data: { lastSeq: last } }),
    ]);
  },

  async eventsAfter(turnId, after) {
    const rows: { seq: number; data: string }[] = await prisma.assistantTurnEvent.findMany({
      where: { turnId, seq: { gt: after } },
      orderBy: { seq: "asc" },
      select: { seq: true, data: true },
    });
    const out: StoredTurnEvent[] = [];
    for (const r of rows) {
      const event = parseEvent(r.data);
      if (event) out.push({ seq: r.seq, event });
    }
    return out;
  },

  async heartbeat(turnId) {
    const updated = await prisma.assistantTurn.updateMany({ where: { id: turnId, status: "running" }, data: { heartbeatAt: new Date() } });
    if (updated.count === 0) return null;
    const r = await prisma.assistantTurn.findUnique({ where: { id: turnId }, select: { stopRequested: true } });
    return r ? { stopRequested: r.stopRequested } : null;
  },

  async requestStop(turnId) {
    await prisma.assistantTurn.updateMany({ where: { id: turnId, status: "running" }, data: { stopRequested: true } });
  },

  async finish(turnId, status, error = null, opts = {}) {
    const updated = await prisma.assistantTurn.updateMany({
      where: { id: turnId, status: "running", ...(opts.staleBefore && { heartbeatAt: { lt: opts.staleBefore } }) },
      data: { status, error, finishedAt: new Date(), runningKey: null },
    });
    return updated.count > 0;
  },
};

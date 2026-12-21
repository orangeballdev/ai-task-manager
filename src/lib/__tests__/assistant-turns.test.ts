// Background chat turns (src/lib/assistant-turns.ts) against an in-memory store: a turn
// finishes whatever its subscribers do, a subscriber that reconnects mid-turn resumes with
// no gaps or duplicates, Stop cancels (here or from another process), a turn whose process
// died is marked interrupted, one turn per conversation, and the SSE framing.
// The same flow against the database and the real agent loop: assistant-turns-e2e.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AssistantBusyError,
  INTERRUPTED_MESSAGE,
  TurnStoppedError,
  isTurnRunningLocally,
  runRecordedTurn,
  startTurnInBackground,
  stopTurn,
  sweepStaleTurn,
  turnEvents,
  turnEventsResponse,
  type ActiveTurn,
  type StoredTurnEvent,
  type TurnRow,
  type TurnStore,
  type TurnStreamItem,
} from "../assistant-turns";
import { parseSseBuffer } from "../assistant-chat";

/** TurnStore in memory, with the Prisma store's rules (one running turn per conversation). */
function memoryStore(): TurnStore & { turns: Map<string, TurnRow>; events: Map<string, StoredTurnEvent[]>; appends: number } {
  const turns = new Map<string, TurnRow>();
  const events = new Map<string, StoredTurnEvent[]>();
  let n = 0;
  const store = {
    turns,
    events,
    appends: 0,
    async create({ conversationId, generation, kind }: { conversationId: string; generation: number; kind: TurnRow["kind"] }) {
      for (const t of [...turns.values()]) {
        if (t.conversationId !== conversationId) continue;
        if (t.status === "running") throw new AssistantBusyError();
        turns.delete(t.id);
        events.delete(t.id);
      }
      const now = new Date();
      const row: TurnRow = { id: `turn-${++n}`, conversationId, generation, kind, status: "running", error: null, lastSeq: 0, stopRequested: false, heartbeatAt: now, startedAt: now, finishedAt: null };
      turns.set(row.id, row);
      events.set(row.id, []);
      return { ...row };
    },
    async running(conversationId: string) {
      const t = [...turns.values()].find((r) => r.conversationId === conversationId && r.status === "running");
      return t ? { ...t } : null;
    },
    async latest(conversationId: string) {
      const list = [...turns.values()].filter((r) => r.conversationId === conversationId);
      return list.length ? { ...list[list.length - 1] } : null;
    },
    async find(turnId: string) {
      const t = turns.get(turnId);
      return t ? { ...t } : null;
    },
    async append(turnId: string, list: StoredTurnEvent[]) {
      store.appends++;
      const log = events.get(turnId);
      if (!log) throw new Error("no such turn");
      for (const e of list) {
        if (log.some((x) => x.seq === e.seq)) throw new Error(`duplicate seq ${e.seq}`);
        log.push(structuredClone(e));
      }
      const t = turns.get(turnId)!;
      t.lastSeq = Math.max(t.lastSeq, ...list.map((e) => e.seq));
    },
    async eventsAfter(turnId: string, after: number) {
      return (events.get(turnId) ?? []).filter((e) => e.seq > after).sort((a, b) => a.seq - b.seq).map((e) => structuredClone(e));
    },
    async heartbeat(turnId: string) {
      const t = turns.get(turnId);
      if (!t || t.status !== "running") return null;
      t.heartbeatAt = new Date();
      return { stopRequested: t.stopRequested };
    },
    async requestStop(turnId: string) {
      const t = turns.get(turnId);
      if (t && t.status === "running") t.stopRequested = true;
    },
    async finish(turnId: string, status: Exclude<TurnRow["status"], "running">, error: string | null = null, opts: { staleBefore?: Date } = {}) {
      const t = turns.get(turnId);
      if (!t || t.status !== "running") return false;
      if (opts.staleBefore && !(t.heartbeatAt < opts.staleBefore)) return false;
      Object.assign(t, { status, error, finishedAt: new Date() });
      return true;
    },
  };
  return store;
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** Waits until `cond()` holds (or fails after ~2s). */
async function until(cond: () => boolean | Promise<boolean>, what = "condition") {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Reads a subscription until it ends (or `stopAfter` events, then aborts it). */
async function collect(store: TurnStore, turnId: string, after = 0, stopAfter = Infinity): Promise<TurnStreamItem[]> {
  const controller = new AbortController();
  const out: TurnStreamItem[] = [];
  for await (const item of turnEvents(store, turnId, after, { signal: controller.signal, pollMs: 20 })) {
    out.push(item);
    if (out.filter((i) => i.kind === "event").length >= stopAfter) controller.abort();
  }
  return out;
}

const seqs = (items: TurnStreamItem[]) => items.flatMap((i) => (i.kind === "event" ? [i.seq] : []));
const textOf = (items: TurnStreamItem[]) => items.map((i) => (i.kind === "event" && i.event.type === "text" ? i.event.text : "")).join("");
const opts = (store: TurnStore, conversationId: string) => ({ store, conversationId, generation: 0, kind: "message" as const, textFlushMs: 5, heartbeatMs: 20 });

describe("background chat turns", () => {
  it("runs to completion after its only subscriber goes away, and records everything", async () => {
    const store = memoryStore();
    const step = gate();
    let turnId = "";
    const turn = runRecordedTurn({ ...opts(store, "c1"), onStarted: (id) => (turnId = id) }, async (t) => {
      t.emit({ type: "text", text: "Looking " });
      t.emit({ type: "tool_call", id: "tu1", name: "list_tasks", input: {} });
      await step.promise; // the client is gone by now
      t.emit({ type: "tool_result", id: "tu1", name: "list_tasks", isError: false, result: { tasks: [] } });
      t.emit({ type: "text", text: "Nothing failed." });
      t.emit({ type: "done", conversationId: "c1", stopReason: "end_turn" });
    });
    await until(() => !!turnId, "the turn to start");
    // The client reads the first two events, then leaves (tab closed).
    const seen = await collect(store, turnId, 0, 2);
    assert.deepEqual(seqs(seen), [1, 2]);
    step.open();
    await turn;

    const row = (await store.find(turnId))!;
    assert.equal(row.status, "completed");
    assert.equal(isTurnRunningLocally("c1"), false);
    // Someone opening it now replays everything, then the end.
    const replay = await collect(store, turnId);
    assert.deepEqual(seqs(replay), [1, 2, 3, 4, 5]);
    assert.equal(textOf(replay), "Looking Nothing failed.");
    assert.deepEqual(replay.at(-1), { kind: "end", status: "completed", error: null });
  });

  it("a subscriber reconnecting mid-turn from its last seq gets every later event exactly once", async () => {
    const store = memoryStore();
    const steps = [gate(), gate()];
    let turnId = "";
    const turn = runRecordedTurn({ ...opts(store, "c2"), onStarted: (id) => (turnId = id) }, async (t) => {
      for (let i = 0; i < 3; i++) t.emit({ type: "tool_call", id: `a${i}`, name: "get_task", input: { i } });
      await steps[0].promise;
      for (let i = 0; i < 3; i++) t.emit({ type: "tool_call", id: `b${i}`, name: "get_task", input: { i } });
      await steps[1].promise;
      t.emit({ type: "done", conversationId: "c2", stopReason: "end_turn" });
    });
    await until(() => !!turnId);
    await until(async () => (await store.find(turnId))!.lastSeq === 3, "the first events");

    // First connection: sees 1..2, then the network drops.
    const first = await collect(store, turnId, 0, 2);
    const cursor = seqs(first).at(-1)!;
    assert.equal(cursor, 2);
    // More happens while disconnected…
    steps[0].open();
    await until(async () => (await store.find(turnId))!.lastSeq === 6, "events while away");
    // …and the reconnection (from the last seq seen) follows the live turn to its end.
    const resumed = collect(store, turnId, cursor);
    await tick(30);
    steps[1].open();
    const rest = await resumed;
    await turn;

    const all = [...seqs(first), ...seqs(rest)];
    assert.deepEqual(all, [1, 2, 3, 4, 5, 6, 7], "no gaps, no duplicates");
    assert.deepEqual(rest.at(-1), { kind: "end", status: "completed", error: null });
  });

  it("merges streamed text into a few rows without losing or reordering any of it", async () => {
    const store = memoryStore();
    const words = Array.from({ length: 200 }, (_, i) => `w${i} `);
    let turnId = "";
    await runRecordedTurn({ ...opts(store, "c3"), textFlushMs: 50, onStarted: (id) => (turnId = id) }, async (t) => {
      for (const w of words) t.emit({ type: "text", text: w });
      t.emit({ type: "tool_call", id: "x", name: "get_task", input: {} });
      t.emit({ type: "text", text: "after" });
    });
    const replay = await collect(store, turnId);
    assert.equal(textOf(replay), `${words.join("")}after`);
    assert.ok(store.appends <= 4, `${store.appends} writes for 202 events`);
    // The tool call stays between the two pieces of text.
    assert.deepEqual(replay.filter((i) => i.kind === "event").map((i) => (i.kind === "event" ? i.event.type : "")), ["text", "tool_call", "text"]);
  });

  it("forwards every event, unmerged, to the caller's own listener (Slack, webhooks)", async () => {
    const store = memoryStore();
    const got: string[] = [];
    await runRecordedTurn({ ...opts(store, "c3b"), emit: (e) => got.push(e.type === "text" ? e.text : e.type) }, async (t) => {
      t.emit({ type: "text", text: "a" });
      t.emit({ type: "text", text: "b" });
      t.record({ type: "note", text: "only in the record" });
    });
    assert.deepEqual(got, ["a", "b"]);
  });

  it("Stop cancels the turn: the body sees the abort, a `done` (stopped) is recorded, and it resolves", async () => {
    const store = memoryStore();
    let turnId = "";
    let sawStop = false;
    const turn = runRecordedTurn({ ...opts(store, "c4"), onStarted: (id) => (turnId = id) }, async (t) => {
      t.emit({ type: "text", text: "Working on it" });
      await new Promise<void>((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason)));
    }).catch((err) => err);
    await until(() => !!turnId);
    const live = collect(store, turnId);
    assert.equal(await stopTurn(store, "c4"), true);
    assert.equal(await turn, undefined, "a stopped turn isn't an error");
    sawStop = true;

    const items = await live;
    assert.ok(sawStop);
    const row = (await store.find(turnId))!;
    assert.equal(row.status, "cancelled");
    const last = items.filter((i) => i.kind === "event").at(-1);
    assert.deepEqual(last?.kind === "event" && last.event, { type: "done", conversationId: "c4", stopReason: "stopped" });
    assert.deepEqual(items.at(-1), { kind: "end", status: "cancelled", error: null });
    // Nothing to stop any more.
    assert.equal(await stopTurn(store, "c4"), false);
  });

  it("Stop reaches a turn running in another process through its heartbeat", async () => {
    const store = memoryStore();
    let turnId = "";
    const turn = runRecordedTurn({ ...opts(store, "c5"), onStarted: (id) => (turnId = id) }, async (t: ActiveTurn) => {
      await new Promise<void>((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason)));
    });
    await until(() => !!turnId);
    // What stopTurn() does when the turn isn't in this process: flag it in the store.
    await store.requestStop(turnId);
    await turn;
    assert.equal((await store.find(turnId))!.status, "cancelled");
  });

  it("a turn whose process died is marked interrupted (with a message) instead of spinning forever", async () => {
    const store = memoryStore();
    // A turn another process started, whose heartbeat stopped two minutes ago.
    const row = await store.create({ conversationId: "c6", generation: 0, kind: "message" });
    await store.append(row.id, [{ seq: 1, event: { type: "text", text: "Half a repl" } }]);
    store.turns.get(row.id)!.heartbeatAt = new Date(Date.now() - 120_000);

    // A client attached to it sees what was recorded, then the interruption, then the end.
    const items = await collect(store, row.id);
    assert.equal(textOf(items), "Half a repl");
    const err = items.find((i) => i.kind === "event" && i.event.type === "error");
    assert.ok(err && err.kind === "event" && err.event.type === "error" && err.event.message === INTERRUPTED_MESSAGE);
    assert.deepEqual(items.at(-1), { kind: "end", status: "interrupted", error: INTERRUPTED_MESSAGE });
    assert.equal(await sweepStaleTurn(store, "c6"), null);

    // The conversation is free again: a retry can run.
    await runRecordedTurn(opts(store, "c6"), async (t) => t.emit({ type: "done", conversationId: "c6", stopReason: "end_turn" }));
    assert.equal((await store.latest("c6"))!.status, "completed");
  });

  it("leaves a turn with a fresh heartbeat alone (it's alive in another process)", async () => {
    const store = memoryStore();
    const row = await store.create({ conversationId: "c7", generation: 0, kind: "message" });
    assert.equal((await sweepStaleTurn(store, "c7"))?.id, row.id);
    await assert.rejects(runRecordedTurn(opts(store, "c7"), async () => {}), AssistantBusyError);
    assert.equal((await store.find(row.id))!.status, "running");
  });

  it("refuses a second turn in a conversation while one runs here", async () => {
    const store = memoryStore();
    const g = gate();
    const first = runRecordedTurn(opts(store, "c8"), () => g.promise);
    await assert.rejects(runRecordedTurn(opts(store, "c8"), async () => {}), AssistantBusyError);
    g.open();
    await first;
    await runRecordedTurn(opts(store, "c8"), async () => {}); // free again
  });

  it("records a failure as an `error` event, ends the turn failed and rethrows", async () => {
    const store = memoryStore();
    let turnId = "";
    await assert.rejects(
      runRecordedTurn({ ...opts(store, "c9"), onStarted: (id) => (turnId = id) }, async (t) => {
        t.emit({ type: "text", text: "Hm" });
        throw new Error("The model is overloaded.");
      }),
      /overloaded/,
    );
    const items = await collect(store, turnId);
    assert.deepEqual(items.at(-2), { kind: "event", seq: 2, event: { type: "error", message: "The model is overloaded." } });
    assert.deepEqual(items.at(-1), { kind: "end", status: "failed", error: "The model is overloaded." });
  });

  it("a cleared conversation's turn (aborted for another reason) ends cancelled and rethrows", async () => {
    const store = memoryStore();
    class Cleared extends Error {}
    let turnId = "";
    const turn = runRecordedTurn({ ...opts(store, "c10"), onStarted: (id) => (turnId = id) }, async (t) => {
      await new Promise<void>((_, reject) => t.signal.addEventListener("abort", () => reject(new Cleared("cleared"))));
    }).catch((err) => err);
    await until(() => !!turnId);
    const { cancelLocalTurn } = await import("../assistant-turns");
    await cancelLocalTurn("c10", new Cleared("cleared"));
    assert.ok((await turn) instanceof Cleared);
    assert.equal((await store.find(turnId))!.status, "cancelled");
    assert.ok(!(await store.eventsAfter(turnId, 0)).some((e) => e.event.type === "done"));
  });

  it("a subscription to a turn that no longer exists ends as gone", async () => {
    const store = memoryStore();
    assert.deepEqual(await collect(store, "nope"), [{ kind: "end", status: "gone", error: null }]);
  });

  it("startTurnInBackground resolves with the id once the turn exists, and rejects when it can't start", async () => {
    const store = memoryStore();
    const g = gate();
    const id = await startTurnInBackground((onStarted) => runRecordedTurn({ ...opts(store, "c11"), onStarted }, () => g.promise));
    assert.match(id, /^turn-/);
    await assert.rejects(
      startTurnInBackground((onStarted) => runRecordedTurn({ ...opts(store, "c11"), onStarted }, async () => {})),
      AssistantBusyError,
    );
    g.open();
    await until(async () => (await store.find(id))!.status === "completed");
  });

  it("streams a turn as SSE: attached, the events with their seq, then turn_end", async () => {
    const store = memoryStore();
    let turnId = "";
    await runRecordedTurn({ ...opts(store, "c12"), onStarted: (id) => (turnId = id) }, async (t) => {
      t.emit({ type: "text", text: "Hi" });
      t.emit({ type: "done", conversationId: "c12", stopReason: "end_turn" });
    });
    const res = turnEventsResponse(store, turnId, 1, undefined, { pollMs: 20 });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const { events } = parseSseBuffer(await res.text());
    assert.deepEqual(events, [
      { type: "attached", turnId },
      { type: "done", conversationId: "c12", stopReason: "end_turn", seq: 2, turnId },
      { type: "turn_end", turnId, status: "completed", error: null },
    ]);
  });

  it("TurnStoppedError thrown by the body counts as a Stop", async () => {
    const store = memoryStore();
    let turnId = "";
    await runRecordedTurn({ ...opts(store, "c13"), onStarted: (id) => (turnId = id) }, async () => {
      throw new TurnStoppedError();
    });
    assert.equal((await store.find(turnId))!.status, "cancelled");
  });
});

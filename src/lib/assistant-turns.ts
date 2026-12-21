// Background chat turns: an assistant turn runs on the server whatever its client does.
//
// A turn (a user message, an approve/reject decision or a retry) is started by a request
// but not tied to it: runRecordedTurn() runs it in the server process, records every event
// it produces (text, tool calls and results, confirmation cards, errors, done) as numbered
// rows (AssistantTurnEvent, seq 1, 2, 3…), and only an explicit Stop (stopTurn()) or a
// cleared conversation cancels it. Closing the tab, navigating away or a dropped connection
// only closes that client's subscription.
//
// Reattaching: the conversation row stores which turn its saved history reflects and the
// last event seq that history already includes (turnId / turnSeq, written atomically with
// the history by saveConversation()). A client loads the conversation, shows the history,
// then subscribes to the running turn from that seq (turnEventsResponse()): every later
// event arrives exactly once, whether the turn is still running or finished meanwhile. A
// client whose stream drops resumes from the last seq it saw.
//
// Crashes: a running turn refreshes its heartbeat every HEARTBEAT_MS. One whose heartbeat is
// older than STALE_MS (the server restarted, the worker died) is marked "interrupted" with
// INTERRUPTED_MESSAGE the next time anyone looks at the conversation, so it never spins
// forever, and the chat offers Retry.
//
// One turn per conversation: the in-process registry refuses a second one at once, and the
// store's create() refuses one while another process runs a turn there (a unique key).
//
// This module has no database code (the Prisma store is src/lib/assistant-turns-store.ts),
// so it's unit-tested with an in-memory store (src/lib/__tests__/assistant-turns.test.ts).
import { EventEmitter } from "events";
import type { AssistantEvent } from "./assistant-runtime";

export type TurnKind = "message" | "decision" | "retry";
export type TurnStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** What a turn records: the streamed events, plus a note line (a decision or a retry) for the transcript. */
export type TurnEvent = AssistantEvent | { type: "note"; text: string };

export interface TurnRow {
  id: string;
  conversationId: string;
  generation: number;
  kind: TurnKind;
  status: TurnStatus;
  error: string | null;
  lastSeq: number;
  stopRequested: boolean;
  heartbeatAt: Date;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface StoredTurnEvent {
  seq: number;
  event: TurnEvent;
}

/** Where turns and their events are kept (Prisma in the app, in memory in tests). */
export interface TurnStore {
  /**
   * Creates a running turn (dropping the conversation's earlier, finished turns and their
   * events). Throws AssistantBusyError when the conversation already has a running turn.
   */
  create(data: { conversationId: string; generation: number; kind: TurnKind }): Promise<TurnRow>;
  /** The conversation's running turn, if any (stale or not). */
  running(conversationId: string): Promise<TurnRow | null>;
  /** The conversation's most recent turn, running or not. */
  latest(conversationId: string): Promise<TurnRow | null>;
  find(turnId: string): Promise<TurnRow | null>;
  /** Stores events (seq ascending) and raises the turn's lastSeq. */
  append(turnId: string, events: StoredTurnEvent[]): Promise<void>;
  eventsAfter(turnId: string, after: number): Promise<StoredTurnEvent[]>;
  /** Refreshes a running turn's heartbeat; null when it isn't running any more. */
  heartbeat(turnId: string): Promise<{ stopRequested: boolean } | null>;
  requestStop(turnId: string): Promise<void>;
  /**
   * Ends a running turn. With `staleBefore`, only if its heartbeat is older than that.
   * Returns false (and changes nothing) when it had already ended.
   */
  finish(turnId: string, status: Exclude<TurnStatus, "running">, error?: string | null, opts?: { staleBefore?: Date }): Promise<boolean>;
}

/** How often a running turn refreshes its heartbeat (and checks for a Stop from another process). */
export const HEARTBEAT_MS = 10_000;
/** A running turn whose heartbeat is older than this was interrupted (its process is gone). */
export const STALE_MS = 60_000;
/** Streamed text is recorded in pieces at most this far apart (one row per piece, not per token). */
export const TEXT_FLUSH_MS = 150;
/** How often a subscriber re-reads the store when nothing woke it (another process's turn). */
export const POLL_MS = 1_000;
/** A comment line keeps idle streams open through proxies. */
export const KEEPALIVE_MS = 15_000;

export const INTERRUPTED_MESSAGE =
  "This reply was interrupted before it finished (the server restarted or stopped responding). Retry to continue from where it stopped.";

export class AssistantBusyError extends Error {
  constructor() {
    super("The assistant is still answering in this conversation. Wait for it to finish.");
    this.name = "AssistantBusyError";
  }
}

/** The user pressed Stop: the turn ends (what it produced so far is kept). */
export class TurnStoppedError extends Error {
  constructor() {
    super("Stopped.");
    this.name = "TurnStoppedError";
  }
}

// ---------------------------------------------------------------------------
// Process-wide state (on globalThis, so every route bundle in the server shares it)
// ---------------------------------------------------------------------------

interface LocalTurn {
  /** "" until the store has created the row. */
  turnId: string;
  conversationId: string;
  controller: AbortController;
  finished: Promise<void>;
}

const globals = globalThis as unknown as { __ctmAssistantTurns?: Map<string, LocalTurn>; __ctmAssistantTurnBus?: EventEmitter };
const registry: Map<string, LocalTurn> = (globals.__ctmAssistantTurns ??= new Map());
const bus: EventEmitter = (globals.__ctmAssistantTurnBus ??= (() => {
  const e = new EventEmitter();
  e.setMaxListeners(0);
  return e;
})());

/** Wakes this process's subscribers to a turn (new events, or it ended). */
function notify(turnId: string): void {
  bus.emit(turnId);
}

/** Whether a turn is running in this conversation in this process right now. */
export function isTurnRunningLocally(conversationId: string): boolean {
  return registry.has(conversationId);
}

/** Whether a running turn row is still alive: running here, or its heartbeat is fresh. */
export function isTurnAlive(row: Pick<TurnRow, "id" | "conversationId" | "heartbeatAt">, now: number = Date.now(), staleMs: number = STALE_MS): boolean {
  if (registry.get(row.conversationId)?.turnId === row.id) return true;
  return row.heartbeatAt.getTime() > now - staleMs;
}

/**
 * Cancels the turn running in this conversation in this process (if any) with `reason`
 * as the abort reason, and waits until it has let go (or `timeoutMs`).
 */
export async function cancelLocalTurn(conversationId: string, reason: unknown, timeoutMs = 10_000): Promise<void> {
  const turn = registry.get(conversationId);
  if (!turn) return;
  if (!turn.controller.signal.aborted) turn.controller.abort(reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([turn.finished, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
}

/**
 * Marks the conversation's running turn interrupted when its process is gone (stale
 * heartbeat, not running here). Returns the running turn that's still alive, else null.
 */
export async function sweepStaleTurn(store: TurnStore, conversationId: string, opts: { staleMs?: number; now?: number } = {}): Promise<TurnRow | null> {
  const row = await store.running(conversationId);
  if (!row) return null;
  const staleMs = opts.staleMs ?? STALE_MS;
  const now = opts.now ?? Date.now();
  if (isTurnAlive(row, now, staleMs)) return row;
  const changed = await store.finish(row.id, "interrupted", INTERRUPTED_MESSAGE, { staleBefore: new Date(now - staleMs) });
  if (changed) {
    await store.append(row.id, [{ seq: row.lastSeq + 1, event: { type: "error", message: INTERRUPTED_MESSAGE } }]).catch(() => {});
    notify(row.id);
    return null;
  }
  // Someone else finished it (or its heartbeat just came back): look again.
  const again = await store.find(row.id);
  return again?.status === "running" ? again : null;
}

/**
 * Stops the conversation's running turn: at once when it runs in this process, through its
 * heartbeat (stopRequested) when it runs in another. Returns whether there was one.
 */
export async function stopTurn(store: TurnStore, conversationId: string): Promise<boolean> {
  const local = registry.get(conversationId);
  if (local && !local.controller.signal.aborted) local.controller.abort(new TurnStoppedError());
  const row = await sweepStaleTurn(store, conversationId);
  if (row) await store.requestStop(row.id);
  return !!(local || row);
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

/**
 * Numbers a turn's events and writes them in order. Text deltas are merged into one row
 * per TEXT_FLUSH_MS (and before any other event), so a long reply isn't a row per token.
 * A failed write is logged, never thrown: recording must not break the turn.
 */
class TurnRecorder {
  private seq = 0;
  private text = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: TurnStore,
    private readonly turnId: string,
    private readonly flushMs: number,
  ) {}

  record(event: TurnEvent): void {
    if (event.type === "text") {
      if (!event.text) return;
      this.text += event.text;
      if (!this.timer) this.timer = setTimeout(() => this.flushText(), this.flushMs);
      return;
    }
    this.flushText();
    this.write(event);
  }

  private flushText(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.text) return;
    const text = this.text;
    this.text = "";
    this.write({ type: "text", text });
  }

  private write(event: TurnEvent): void {
    const stored: StoredTurnEvent = { seq: ++this.seq, event };
    this.chain = this.chain
      .then(() => this.store.append(this.turnId, [stored]))
      .then(
        () => notify(this.turnId),
        (err) => {
          console.error(`[assistant] couldn't record event ${stored.seq} of turn ${this.turnId}:`, err instanceof Error ? err.message : err);
        },
      );
  }

  /** Writes everything recorded so far; resolves with the last seq. */
  async flush(): Promise<number> {
    this.flushText();
    await this.chain;
    return this.seq;
  }
}

/** The running turn, as its body sees it. */
export interface ActiveTurn {
  id: string;
  /** Aborted by Stop (reason TurnStoppedError) or by clearing the conversation. */
  signal: AbortSignal;
  /** Streams an event: to the caller's own `emit` (Slack, webhooks) and into the record. */
  emit(event: AssistantEvent): void;
  /** Into the record only (a transcript note). */
  record(event: TurnEvent): void;
  /** Writes what's recorded so far; the seq to store with the history saved now. */
  checkpoint(): Promise<{ id: string; seq: number }>;
}

export interface RecordedTurnOptions {
  store: TurnStore;
  conversationId: string;
  generation: number;
  kind: TurnKind;
  /** The caller's own listener (Slack, webhooks); the record is kept regardless. */
  emit?: (event: AssistantEvent) => void;
  /** Called once the turn exists (its id is what clients subscribe to). */
  onStarted?: (turnId: string) => void;
  heartbeatMs?: number;
  staleMs?: number;
  textFlushMs?: number;
}

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "The assistant failed.";
}

/**
 * Runs one turn, recorded. Refuses (AssistantBusyError) while the conversation has a
 * running turn, after marking a stale one interrupted. The turn ends "completed", "failed"
 * (an `error` event is recorded and the error rethrown), "cancelled" (Stop: a `done` event
 * with stopReason "stopped", resolves normally; cleared: the error is rethrown).
 */
export async function runRecordedTurn(opts: RecordedTurnOptions, run: (turn: ActiveTurn) => Promise<void>): Promise<void> {
  const { store, conversationId } = opts;
  if (registry.has(conversationId)) throw new AssistantBusyError();
  const controller = new AbortController();
  let release!: () => void;
  const local: LocalTurn = { turnId: "", conversationId, controller, finished: new Promise<void>((resolve) => (release = resolve)) };
  registry.set(conversationId, local);
  const unregister = () => {
    if (registry.get(conversationId) === local) registry.delete(conversationId);
    release();
  };

  let row: TurnRow;
  try {
    if (await sweepStaleTurn(store, conversationId, { staleMs: opts.staleMs })) throw new AssistantBusyError();
    row = await store.create({ conversationId, generation: opts.generation, kind: opts.kind });
  } catch (err) {
    unregister();
    throw err;
  }
  local.turnId = row.id;

  const recorder = new TurnRecorder(store, row.id, opts.textFlushMs ?? TEXT_FLUSH_MS);
  const turn: ActiveTurn = {
    id: row.id,
    signal: controller.signal,
    emit(event) {
      try {
        opts.emit?.(event);
      } catch {
        /* a caller's listener never breaks the turn */
      }
      recorder.record(event);
    },
    record: (event) => recorder.record(event),
    checkpoint: async () => ({ id: row.id, seq: await recorder.flush() }),
  };

  let beating = false;
  const heartbeat = setInterval(async () => {
    if (beating) return;
    beating = true;
    try {
      const r = await store.heartbeat(row.id);
      if (r?.stopRequested && !controller.signal.aborted) controller.abort(new TurnStoppedError());
    } catch {
      /* try again next beat */
    } finally {
      beating = false;
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS);

  try {
    opts.onStarted?.(row.id);
  } catch {
    /* ignore */
  }

  let status: Exclude<TurnStatus, "running"> = "completed";
  let error: string | null = null;
  let rethrow: unknown;
  let failed = false;
  try {
    if (controller.signal.aborted) throw controller.signal.reason;
    await run(turn);
  } catch (err) {
    const stopped = err instanceof TurnStoppedError || (controller.signal.aborted && controller.signal.reason instanceof TurnStoppedError);
    if (stopped) {
      status = "cancelled";
      recorder.record({ type: "done", conversationId, stopReason: "stopped" });
    } else if (controller.signal.aborted) {
      // Cancelled for another reason (the conversation was cleared): nothing more to say.
      status = "cancelled";
      rethrow = err;
      failed = true;
    } else {
      status = "failed";
      error = messageOf(err);
      recorder.record({ type: "error", message: error });
      rethrow = err;
      failed = true;
    }
  } finally {
    clearInterval(heartbeat);
    await recorder.flush().catch(() => 0);
    await store.finish(row.id, status, error).catch((err) => {
      console.error(`[assistant] couldn't finish turn ${row.id}:`, err instanceof Error ? err.message : err);
    });
    notify(row.id);
    unregister();
  }
  if (failed) throw rethrow;
}

/**
 * Starts a turn without waiting for it: resolves with its id once it exists, or rejects
 * when it couldn't start (busy, …). Whatever happens later is in the turn's record, so a
 * later failure is only logged here.
 */
export function startTurnInBackground(start: (onStarted: (turnId: string) => void) => Promise<void>): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let started = false;
    start((turnId) => {
      started = true;
      resolve(turnId);
    }).then(
      () => {
        if (!started) reject(new Error("The turn ended before it started."));
      },
      (err) => {
        if (!started) reject(err);
        // (Recorded already; a cleared conversation's turn ending is expected.)
        else if ((err as { name?: string } | null)?.name !== "ConversationClearedError") console.error("[assistant] background turn failed:", messageOf(err));
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Subscribing
// ---------------------------------------------------------------------------

export type TurnStreamItem =
  | { kind: "event"; seq: number; event: TurnEvent }
  | { kind: "end"; status: TurnStatus | "gone"; error: string | null };

/**
 * The turn's events after `after`, live: replays what's recorded, then waits for more until
 * the turn ends (status "gone" when the turn no longer exists — the conversation was cleared
 * or deleted, or a newer turn replaced it). Ends early when `signal` aborts.
 */
export async function* turnEvents(
  store: TurnStore,
  turnId: string,
  after: number,
  opts: { signal?: AbortSignal; pollMs?: number; staleMs?: number } = {},
): AsyncGenerator<TurnStreamItem> {
  let cursor = Math.max(0, Math.floor(after) || 0);
  let woken = 0;
  let wake: (() => void) | null = null;
  const onNotify = () => {
    woken++;
    wake?.();
  };
  bus.on(turnId, onNotify);
  try {
    for (;;) {
      if (opts.signal?.aborted) return;
      const seen = woken;
      // Status first, then events: when it had ended, every event was already written.
      let row = await store.find(turnId);
      if (!row) {
        yield { kind: "end", status: "gone", error: null };
        return;
      }
      if (row.status === "running" && !isTurnAlive(row, Date.now(), opts.staleMs ?? STALE_MS)) {
        await sweepStaleTurn(store, row.conversationId, { staleMs: opts.staleMs });
        row = (await store.find(turnId)) ?? row;
      }
      const events = await store.eventsAfter(turnId, cursor);
      for (const e of events) {
        if (opts.signal?.aborted) return;
        if (e.seq <= cursor) continue;
        cursor = e.seq;
        yield { kind: "event", seq: e.seq, event: e.event };
      }
      if (row.status !== "running") {
        // Events written between the two reads (the interrupted note) are picked up here.
        for (const e of await store.eventsAfter(turnId, cursor)) {
          cursor = e.seq;
          yield { kind: "event", seq: e.seq, event: e.event };
        }
        yield { kind: "end", status: row.status, error: row.error };
        return;
      }
      if (woken === seen) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, opts.pollMs ?? POLL_MS);
          function done() {
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", done);
            wake = null;
            resolve();
          }
          wake = done;
          opts.signal?.addEventListener("abort", done, { once: true });
        });
      }
    }
  } finally {
    bus.off(turnId, onNotify);
  }
}

/** One SSE message (`data:` only; recorded events carry their `seq` and `turnId` inside). */
function sseChunk(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

/**
 * A `text/event-stream` of a turn from `after`: `{type:"attached", turnId}` first, then the
 * recorded events (each with `seq` and `turnId`), then `{type:"turn_end", status, error}`.
 * A stream that ends without `turn_end` was cut off: resume from the last seq seen.
 * Closing it (the client went away) never affects the turn.
 */
export function turnEventsResponse(store: TurnStore, turnId: string, after: number, signal?: AbortSignal, opts: { pollMs?: number } = {}): Response {
  const encoder = new TextEncoder();
  const stop = new AbortController();
  signal?.addEventListener("abort", () => stop.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => {
        if (stop.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(s));
        } catch {
          stop.abort(); // the client went away; the turn carries on
        }
      };
      send(sseChunk({ type: "attached", turnId }));
      const keepalive = setInterval(() => send(": keep-alive\n\n"), KEEPALIVE_MS);
      try {
        for await (const item of turnEvents(store, turnId, after, { signal: stop.signal, pollMs: opts.pollMs })) {
          if (item.kind === "event") send(sseChunk({ ...item.event, seq: item.seq, turnId }));
          else send(sseChunk({ type: "turn_end", turnId, status: item.status, error: item.error }));
        }
      } catch (err) {
        console.error(`[assistant] turn ${turnId} stream failed:`, err instanceof Error ? err.message : err);
      } finally {
        clearInterval(keepalive);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      stop.abort();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}

/** What GET /api/assistant/conversations/:id says about turns (conversationDetail()). */
export interface ConversationTurnInfo {
  /** The turn running now: subscribe from `after` to continue it. */
  activeTurn: { id: string; kind: TurnKind; startedAt: string; after: number } | null;
  /** The latest finished turn, when nothing runs (failed / interrupted ones offer Retry). */
  lastTurn: { id: string; kind: TurnKind; status: TurnStatus; error: string | null; finishedAt: string | null } | null;
}

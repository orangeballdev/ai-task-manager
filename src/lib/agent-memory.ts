/**
 * Agent memory — designed NOT to over-remember.
 *
 * Two kinds of note per agent (AgentMemoryNote rows):
 *
 * - **Pinned facts** — written by the user ("use the Stripe connector", "brand colours are …").
 *   Permanent until the user edits or deletes them; never expire.
 * - **Learned notes** — written by the agent at the end of a cycle (`memoryNotes` in
 *   `.agent-actions.json`, or the `propose_memory_note` MCP tool). By default they are saved at
 *   once, and the agent can replace the text of its own notes by id (saveProblem()). With
 *   `Agent.requireMemoryApproval` on they wait on the Memory tab (`memory_note`) until the user
 *   approves them (proposalProblem()); only active notes are loaded into cycles. Their total size
 *   has a hard cap (`Agent.memoryCapTokens`, default 2,000 tokens; a save that would pass it is
 *   refused, nothing is dropped to make room), and each one tracks
 *   when it was last used: a note no cycle cites (`usedNotes`) for `Agent.memoryExpiryDays` days
 *   (default 60 — long enough for monthly work) is forgotten. (Expiry used to count planning
 *   cycles, which made a daily agent forget a monthly job's lesson in ten days; the old
 *   `expiryCycles` input is still accepted and converted to days — expiryDaysFromCycles().)
 *
 * Nothing else is memory: task history and logs stay searchable through the existing tools and
 * are never copied in. At cycle start the pinned facts + active learned notes are injected as one
 * compact block (buildMemoryBlock).
 *
 * Everything here is pure (no DB, no fs, no npm imports) and unit-tested in
 * src/lib/__tests__/agent-memory.test.ts. The DB half is src/lib/agent-memory-store.ts.
 */

export const MEMORY_KINDS = ["pinned", "learned"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
/** pending = waiting for approval on the Memory tab · active = loaded into every cycle. */
export type MemoryNoteStatus = "pending" | "active";

export const DEFAULT_MEMORY_CAP_TOKENS = 2000;
export const MIN_MEMORY_CAP_TOKENS = 100;
export const MAX_MEMORY_CAP_TOKENS = 20_000;
export const DEFAULT_MEMORY_EXPIRY_DAYS = 60;
export const MIN_MEMORY_EXPIRY_DAYS = 1;
export const MAX_MEMORY_EXPIRY_DAYS = 365;
/** The old cycle-based setting, still accepted as input (converted to days). */
export const MIN_MEMORY_EXPIRY_CYCLES = 1;
export const MAX_MEMORY_EXPIRY_CYCLES = 200;
const DAY_MS = 86_400_000;

/** One learned note: a short, durable lesson — not a log. */
export const MAX_NOTE_CHARS = 500;
/** One pinned fact. */
export const MAX_PINNED_CHARS = 1000;
export const MAX_PINNED_FACTS = 30;
/** Learned notes one cycle may add or update (extra ones are dropped with a warning). */
export const MAX_NOTES_PER_CYCLE = 3;
/** Proposals waiting for approval at once; a new one is refused until the user catches up. */
export const MAX_PENDING_NOTES = 10;
const MAX_REASON_CHARS = 300;

export type MemoryResult<T> = { ok: true; value: T } | { ok: false; message: string };

/** A rough token estimate (≈ 4 characters per token) — the same everywhere: meter, cap, block. */
export function estimateTokens(text: string): number {
  const t = text.trim();
  return t ? Math.ceil(t.length / 4) : 0;
}

/** Collapse whitespace runs (keeping single newlines) and trim. */
export function normalizeNoteText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l, i, all) => l || (i > 0 && all[i - 1]))
    .join("\n")
    .trim();
}

const dedupeKey = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Same note, ignoring case, punctuation and spacing. */
export function isDuplicateNote(text: string, existing: { text: string }[]): boolean {
  const k = dedupeKey(text);
  return !!k && existing.some((n) => dedupeKey(n.text) === k);
}

// ---------------------------------------------------------------------------------------
// State and usage
// ---------------------------------------------------------------------------------------

export interface MemoryNote {
  id: string;
  kind: MemoryKind;
  status: MemoryNoteStatus;
  text: string;
  reason?: string | null;
  /** Agent.memoryCycle when the note was last cited (or saved / approved / edited). */
  lastUsedCycle: number;
  /** When it was last cited, saved, approved or edited (else when it was created) — the expiry clock. */
  lastUsedAt?: Date | null;
}

export interface MemorySettings {
  capTokens: number;
  /** Days an unused learned note survives. */
  expiryDays: number;
  /** Planning cycles the agent has finished (Agent.memoryCycle). */
  cycle: number;
}

export interface MemoryUsage {
  /** Active learned notes — what the cap applies to. */
  learnedTokens: number;
  pinnedTokens: number;
  capTokens: number;
  remainingTokens: number;
  /** 0–1+ share of the cap the learned notes use. */
  fraction: number;
}

export const learnedActive = (notes: MemoryNote[]) => notes.filter((n) => n.kind === "learned" && n.status === "active");
export const pinnedOf = (notes: MemoryNote[]) => notes.filter((n) => n.kind === "pinned");

export function memoryUsage(notes: MemoryNote[], capTokens: number): MemoryUsage {
  const learnedTokens = learnedActive(notes).reduce((s, n) => s + estimateTokens(n.text), 0);
  const pinnedTokens = pinnedOf(notes).reduce((s, n) => s + estimateTokens(n.text), 0);
  return {
    learnedTokens,
    pinnedTokens,
    capTokens,
    remainingTokens: Math.max(0, capTokens - learnedTokens),
    fraction: capTokens > 0 ? learnedTokens / capTokens : 1,
  };
}

/** Whole days since the note was last used (0 = today). A note with no date counts as used now. */
export function daysSinceUse(note: Pick<MemoryNote, "lastUsedAt">, now: Date): number {
  if (!note.lastUsedAt) return 0;
  return Math.max(0, Math.floor((now.getTime() - new Date(note.lastUsedAt).getTime()) / DAY_MS));
}

/** Days left before an unused learned note is forgotten (0 = it goes at the next planning cycle). */
export function daysUntilExpiry(note: Pick<MemoryNote, "lastUsedAt">, s: Pick<MemorySettings, "expiryDays">, now: Date): number {
  return Math.max(0, s.expiryDays - daysSinceUse(note, now));
}

/** Active learned notes nobody used for `expiryDays` days, as of `now`. Pinned and pending notes never expire. */
export function expiredNotes(notes: MemoryNote[], s: Pick<MemorySettings, "expiryDays">, now: Date): MemoryNote[] {
  return learnedActive(notes).filter((n) => daysSinceUse(n, now) >= s.expiryDays);
}

/**
 * Converts the old cycle-based setting to days: `cycles` × the agent's usual time between wakes
 * (`daysPerCycle`, from its schedule; 1 when it has none), within the day limits.
 */
export function expiryDaysFromCycles(cycles: number, daysPerCycle = 1): number {
  const per = Number.isFinite(daysPerCycle) && daysPerCycle > 0 ? daysPerCycle : 1;
  return Math.min(MAX_MEMORY_EXPIRY_DAYS, Math.max(MIN_MEMORY_EXPIRY_DAYS, Math.ceil(cycles * per)));
}

// ---------------------------------------------------------------------------------------
// The block injected at cycle start
// ---------------------------------------------------------------------------------------

/**
 * The compact memory block of a cycle's summary: pinned facts, then active learned notes with
 * their ids (the planning run cites the ones it relied on in `usedNotes`, and replaces outdated
 * ones by id). Pending proposals are not included — they aren't memory until approved. With the
 * cap, it also says how full the memory is, so the agent can shorten notes before a save is refused.
 */
export function buildMemoryBlock(notes: MemoryNote[], capTokens?: number): string {
  const pinned = pinnedOf(notes);
  const learned = learnedActive(notes);
  const oneLine = (t: string) => t.replace(/\s*\n\s*/g, " / ");
  const out: string[] = ["## Memory"];
  if (pinned.length === 0 && learned.length === 0) {
    out.push("(empty: no pinned facts or learned notes yet)");
  } else {
    if (pinned.length) out.push("Pinned facts (from your user; always follow them):", ...pinned.map((n) => `- ${oneLine(n.text)}`));
    if (learned.length) {
      if (pinned.length) out.push("");
      const full = capTokens ? `, ≈${memoryUsage(notes, capTokens).learnedTokens} of ${capTokens} tokens used` : "";
      out.push(`Learned notes (yours${full}; list the ids you relied on in "usedNotes"; unused notes are forgotten):`, ...learned.map((n) => `- [${n.id}] ${oneLine(n.text)}`));
    }
  }
  out.push("(Task history and logs aren't memory; look them up with the task tools when you need them.)");
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------
// New and corrected notes (from a cycle or propose_memory_note)
// ---------------------------------------------------------------------------------------

export interface NoteProposal {
  text: string;
  reason: string;
  /** Replace the text of this learned note instead of adding one. */
  id?: string;
}

/** A note id as an agent may write it: "[id]" (how the memory block shows it) or "id". */
const cleanNoteId = (id: string) => id.trim().replace(/^\[|\]$/g, "").trim();

/** Validate one learned note (`id` or `noteId` = the note it replaces). */
export function parseNoteProposal(input: unknown): MemoryResult<NoteProposal> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, message: "A memory note must be an object with 'text'." };
  const o = input as Record<string, unknown>;
  if (typeof o.text !== "string") return { ok: false, message: "'text' is required." };
  const text = normalizeNoteText(o.text);
  if (!text) return { ok: false, message: "'text' can't be empty." };
  if (text.length > MAX_NOTE_CHARS) return { ok: false, message: `A memory note is at most ${MAX_NOTE_CHARS} characters. Keep it to one durable lesson.` };
  if (o.reason !== undefined && o.reason !== null && typeof o.reason !== "string") return { ok: false, message: "'reason' must be a string." };
  const reason = typeof o.reason === "string" ? normalizeNoteText(o.reason).slice(0, MAX_REASON_CHARS) : "";
  const rawId = o.id ?? o.noteId;
  if (rawId !== undefined && rawId !== null && typeof rawId !== "string") return { ok: false, message: "The id of the note to update must be a string." };
  const id = typeof rawId === "string" ? cleanNoteId(rawId) : "";
  return { ok: true, value: { text, reason, ...(id ? { id } : {}) } };
}

/**
 * Why a new proposal can't be queued (null = it can): a duplicate of a note it already has, a
 * single note bigger than the whole cap, or too many proposals already waiting.
 */
export function proposalProblem(p: NoteProposal, notes: MemoryNote[], capTokens: number): string | null {
  if (isDuplicateNote(p.text, notes)) return "The agent already has this note (or it is waiting for approval).";
  if (estimateTokens(p.text) > capTokens) return `The note (≈${estimateTokens(p.text)} tokens) is bigger than the whole memory cap (${capTokens} tokens).`;
  if (notes.filter((n) => n.status === "pending").length >= MAX_PENDING_NOTES) {
    return `${MAX_PENDING_NOTES} memory notes are already waiting for approval. Approve or discard some first.`;
  }
  return null;
}

export interface SaveProblem {
  code: "not_found" | "forbidden" | "invalid_state" | "memory_full";
  message: string;
}

/**
 * Why the agent can't save a note by itself (null = it can). `notes` are this agent's own, so an
 * id from another agent is simply unknown. With an id, only an active learned note may be
 * replaced: pinned facts belong to the user and a pending note is waiting for them. The learned
 * notes may not grow past the cap; nothing is dropped to make room.
 */
export function saveProblem(p: NoteProposal, notes: MemoryNote[], capTokens: number): SaveProblem | null {
  const target = p.id ? notes.find((n) => n.id === p.id) : undefined;
  if (p.id) {
    if (!target) return { code: "not_found", message: `This agent has no memory note with id '${p.id}'.` };
    if (target.kind === "pinned") return { code: "forbidden", message: "That is a pinned fact. Only the user can change pinned facts." };
    if (target.status !== "active") return { code: "invalid_state", message: "That note is still waiting for the user's approval." };
    if (target.text === p.text) return { code: "invalid_state", message: "The note already says that." };
  }
  const others = notes.filter((n) => n !== target);
  if (isDuplicateNote(p.text, others)) return { code: "invalid_state", message: "The agent already has this note (or it is waiting for approval)." };
  const before = memoryUsage(notes, capTokens).learnedTokens;
  const after = memoryUsage(others, capTokens).learnedTokens + estimateTokens(p.text);
  // An agent already over its cap can still shorten a note.
  if (after > capTokens && after > before) {
    return {
      code: "memory_full",
      message: `It would put the learned notes at ≈${after} tokens, over the ${capTokens}-token memory cap. Shorten or merge existing notes by updating them, or ask the user to delete some or raise the cap.`,
    };
  }
  return null;
}

/** A note's text in one action line. */
export const quoteNote = (text: string, max = 80) => {
  const t = text.replace(/\s*\n\s*/g, " / ");
  return `“${t.length > max ? `${t.slice(0, max - 1)}…` : t}”`;
};

/** The line the cycle's actions show for a saved, updated or proposed note. */
export function noteActionDetail(outcome: NoteOutcome, text: string): string {
  if (outcome === "saved") return `Saved a memory note: ${quoteNote(text)}`;
  if (outcome === "updated") return `Updated a memory note: ${quoteNote(text)}`;
  return `Proposed a memory note (waiting for approval): ${quoteNote(text)}`;
}

/** proposed = waiting for approval · saved / updated = active at once. */
export type NoteOutcome = "proposed" | "saved" | "updated";

/** `memoryNotes` / `usedNotes` from `.agent-actions.json`. */
export function parseCycleMemory(d: Record<string, unknown>): { notes: NoteProposal[]; usedNotes: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const notes: NoteProposal[] = [];
  if (d.memoryNotes !== undefined && d.memoryNotes !== null) {
    if (!Array.isArray(d.memoryNotes)) warnings.push("'memoryNotes' ignored: not a list");
    else {
      d.memoryNotes.forEach((raw, i) => {
        const p = parseNoteProposal(typeof raw === "string" ? { text: raw } : raw);
        if (!p.ok) return void warnings.push(`Memory note #${i + 1} skipped: ${p.message}`);
        if (isDuplicateNote(p.value.text, notes)) return;
        notes.push(p.value);
      });
    }
  }
  if (notes.length > MAX_NOTES_PER_CYCLE) {
    warnings.push(`${notes.length - MAX_NOTES_PER_CYCLE} memory note(s) over the limit of ${MAX_NOTES_PER_CYCLE} per cycle dropped`);
    notes.length = MAX_NOTES_PER_CYCLE;
  }
  if (typeof d.memory === "string" && d.memory.trim()) {
    warnings.push("'memory' ignored: memory is now pinned facts and learned notes; write a note in 'memoryNotes' instead");
  }
  const usedNotes = Array.isArray(d.usedNotes)
    ? [...new Set(d.usedNotes.filter((x): x is string => typeof x === "string").map(cleanNoteId).filter(Boolean))].slice(0, 100)
    : [];
  return { notes, usedNotes, warnings };
}

// ---------------------------------------------------------------------------------------
// Edits (the Memory tab, PATCH …/memory, update_agent_memory)
// ---------------------------------------------------------------------------------------

export interface MemoryUpdateInput {
  capTokens?: number;
  expiryDays?: number;
  /** New pinned facts. */
  addPinned?: string[];
  /** Change a note's text (pinned or learned, active or pending). */
  edit?: { id: string; text: string }[];
  /** Delete notes (or discard pending proposals). */
  delete?: string[];
  /** Approve pending learned notes (optionally with edited text). */
  approve?: { id: string; text?: string }[];
}

export interface MemoryPlan {
  settings: { capTokens?: number; expiryDays?: number };
  creates: { kind: MemoryKind; status: MemoryNoteStatus; text: string; lastUsedCycle: number }[];
  updates: { id: string; text?: string; status?: MemoryNoteStatus; lastUsedCycle?: number }[];
  deletes: string[];
  /** The resulting notes (new ones with id ""), for the response and the cap check. */
  notes: MemoryNote[];
}

function intIn(v: unknown, key: string, min: number, max: number): MemoryResult<number> {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) return { ok: false, message: `'${key}' must be a whole number from ${min} to ${max}.` };
  return { ok: true, value: n };
}

function idList(v: unknown, key: string): MemoryResult<string[]> {
  if (v === undefined || v === null) return { ok: true, value: [] };
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.trim())) return { ok: false, message: `'${key}' must be a list of note ids.` };
  return { ok: true, value: v.map((x: string) => x.trim()) };
}

/**
 * Validate the body of a memory update. `expiryCycles` (the old setting) is still accepted and
 * converted to days at `daysPerCycle` (the agent's usual time between wakes); `expiryDays` wins
 * when both are given.
 */
export function parseMemoryUpdate(body: unknown, opts: { daysPerCycle?: number } = {}): MemoryResult<MemoryUpdateInput> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, message: "The body must be a JSON object." };
  const b = body as Record<string, unknown>;
  const known = ["capTokens", "expiryDays", "expiryCycles", "addPinned", "edit", "delete", "approve"];
  const unknown = Object.keys(b).filter((k) => !known.includes(k) && b[k] !== undefined);
  if (unknown.length) return { ok: false, message: `Unknown field ${unknown.map((u) => `'${u}'`).join(", ")}. Known: ${known.join(", ")}.` };
  const out: MemoryUpdateInput = {};
  if (b.capTokens !== undefined) {
    const n = intIn(b.capTokens, "capTokens", MIN_MEMORY_CAP_TOKENS, MAX_MEMORY_CAP_TOKENS);
    if (!n.ok) return n;
    out.capTokens = n.value;
  }
  if (b.expiryDays !== undefined) {
    const n = intIn(b.expiryDays, "expiryDays", MIN_MEMORY_EXPIRY_DAYS, MAX_MEMORY_EXPIRY_DAYS);
    if (!n.ok) return n;
    out.expiryDays = n.value;
  } else if (b.expiryCycles !== undefined) {
    const n = intIn(b.expiryCycles, "expiryCycles", MIN_MEMORY_EXPIRY_CYCLES, MAX_MEMORY_EXPIRY_CYCLES);
    if (!n.ok) return n;
    out.expiryDays = expiryDaysFromCycles(n.value, opts.daysPerCycle);
  }
  if (b.addPinned !== undefined && b.addPinned !== null) {
    const list = typeof b.addPinned === "string" ? [b.addPinned] : b.addPinned;
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) return { ok: false, message: "'addPinned' must be a list of facts (strings)." };
    out.addPinned = list as string[];
  }
  if (b.edit !== undefined && b.edit !== null) {
    if (!Array.isArray(b.edit) || !b.edit.every((e) => e && typeof e === "object" && typeof e.id === "string" && typeof e.text === "string")) {
      return { ok: false, message: "'edit' must be a list of { id, text }." };
    }
    out.edit = (b.edit as { id: string; text: string }[]).map((e) => ({ id: e.id.trim(), text: e.text }));
  }
  const del = idList(b.delete, "delete");
  if (!del.ok) return del;
  if (del.value.length) out.delete = del.value;
  if (b.approve !== undefined && b.approve !== null) {
    if (!Array.isArray(b.approve)) return { ok: false, message: "'approve' must be a list of note ids (or { id, text })." };
    const approve: { id: string; text?: string }[] = [];
    for (const a of b.approve) {
      if (typeof a === "string" && a.trim()) approve.push({ id: a.trim() });
      else if (a && typeof a === "object" && typeof a.id === "string" && (a.text === undefined || typeof a.text === "string")) approve.push({ id: a.id.trim(), ...(a.text !== undefined ? { text: a.text } : {}) });
      else return { ok: false, message: "'approve' must be a list of note ids (or { id, text })." };
    }
    out.approve = approve;
  }
  if (Object.keys(out).length === 0) return { ok: false, message: "Nothing to update." };
  return { ok: true, value: out };
}

function checkText(text: string, kind: MemoryKind): MemoryResult<string> {
  const t = normalizeNoteText(text);
  const max = kind === "pinned" ? MAX_PINNED_CHARS : MAX_NOTE_CHARS;
  if (!t) return { ok: false, message: "A note can't be empty. Delete it instead." };
  if (t.length > max) return { ok: false, message: `A ${kind === "pinned" ? "pinned fact" : "learned note"} is at most ${max} characters.` };
  return { ok: true, value: t };
}

/**
 * Apply an update to the current notes, all-or-nothing: deletes first, then edits, new pinned
 * facts and approvals. Fails when an id is unknown, a text is empty/too long, there would be too
 * many pinned facts, or the active learned notes would exceed the cap (a lower cap included —
 * delete notes first). Edited or approved learned notes count as freshly used.
 */
export function planMemoryUpdate(current: MemoryNote[], s: MemorySettings, input: MemoryUpdateInput): MemoryResult<MemoryPlan> {
  const plan: MemoryPlan = { settings: {}, creates: [], updates: [], deletes: [], notes: current.map((n) => ({ ...n })) };
  const capTokens = input.capTokens ?? s.capTokens;
  if (input.capTokens !== undefined && input.capTokens !== s.capTokens) plan.settings.capTokens = input.capTokens;
  if (input.expiryDays !== undefined && input.expiryDays !== s.expiryDays) plan.settings.expiryDays = input.expiryDays;
  const find = (id: string) => plan.notes.find((n) => n.id === id && id !== "");
  const update = (id: string, patch: Omit<MemoryPlan["updates"][number], "id">) => {
    const existing = plan.updates.find((u) => u.id === id);
    if (existing) Object.assign(existing, patch);
    else plan.updates.push({ id, ...patch });
  };

  for (const id of input.delete ?? []) {
    if (!find(id)) return { ok: false, message: `No memory note with id '${id}'.` };
    plan.notes = plan.notes.filter((n) => n.id !== id);
    plan.deletes.push(id);
  }
  for (const e of input.edit ?? []) {
    const n = find(e.id);
    if (!n) return { ok: false, message: `No memory note with id '${e.id}'.` };
    const t = checkText(e.text, n.kind);
    if (!t.ok) return t;
    n.text = t.value;
    const fresh = n.kind === "learned" ? { lastUsedCycle: s.cycle } : {};
    Object.assign(n, fresh);
    update(n.id, { text: t.value, ...fresh });
  }
  for (const text of input.addPinned ?? []) {
    const t = checkText(text, "pinned");
    if (!t.ok) return t;
    if (isDuplicateNote(t.value, pinnedOf(plan.notes))) continue;
    const note = { kind: "pinned" as const, status: "active" as const, text: t.value, lastUsedCycle: s.cycle };
    plan.creates.push(note);
    plan.notes.push({ id: "", ...note });
  }
  for (const a of input.approve ?? []) {
    const n = find(a.id);
    if (!n) return { ok: false, message: `No memory note with id '${a.id}'.` };
    if (n.kind !== "learned" || n.status !== "pending") return { ok: false, message: `Memory note '${a.id}' isn't waiting for approval.` };
    if (a.text !== undefined) {
      const t = checkText(a.text, "learned");
      if (!t.ok) return t;
      n.text = t.value;
    }
    n.status = "active";
    n.lastUsedCycle = s.cycle;
    update(n.id, { status: "active", lastUsedCycle: s.cycle, ...(a.text !== undefined ? { text: n.text } : {}) });
  }

  if (pinnedOf(plan.notes).length > MAX_PINNED_FACTS) return { ok: false, message: `At most ${MAX_PINNED_FACTS} pinned facts per agent.` };
  const usage = memoryUsage(plan.notes, capTokens);
  const before = memoryUsage(current, capTokens);
  // Only refuse when this update grows the learned notes (or lowers the cap) past the cap; an
  // agent already over a cap (e.g. from before it existed) can still delete or shorten notes.
  const grew = usage.learnedTokens > before.learnedTokens || plan.settings.capTokens !== undefined;
  if (usage.learnedTokens > capTokens && grew) {
    return {
      ok: false,
      message: `That would put the learned notes at ≈${usage.learnedTokens} tokens, over the ${capTokens}-token memory cap. Delete or shorten notes first${plan.settings.capTokens !== undefined ? "" : ", or raise the cap"}.`,
    };
  }
  return { ok: true, value: plan };
}

// ---------------------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------------------

export interface PublicMemoryNote {
  id: string;
  kind: MemoryKind;
  status: MemoryNoteStatus;
  text: string;
  reason: string | null;
  tokens: number;
  /** Learned notes: planning cycles since it was last used (for information). */
  lastUsedCyclesAgo: number | null;
  /** Learned notes: days since it was last used, and how many more days it survives unused. */
  lastUsedDaysAgo: number | null;
  expiresInDays: number | null;
  lastUsedAt: string | null;
  cycleId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicAgentMemory {
  agentId: string;
  /** New learned notes wait for the user's approval (Agent.requireMemoryApproval). */
  requireApproval: boolean;
  capTokens: number;
  /** Days an unused learned note is kept. */
  expiryDays: number;
  /** Planning cycles finished so far. */
  cycle: number;
  usage: MemoryUsage;
  pinned: PublicMemoryNote[];
  notes: PublicMemoryNote[];
  pending: PublicMemoryNote[];
  /** The block the next cycle starts with. */
  block: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toMemoryNote(row: any): MemoryNote {
  const used = row.lastUsedAt ?? row.createdAt ?? null;
  return {
    id: row.id, kind: row.kind === "pinned" ? "pinned" : "learned", status: row.status === "pending" ? "pending" : "active",
    text: row.text ?? "", reason: row.reason ?? null, lastUsedCycle: row.lastUsedCycle ?? 0, lastUsedAt: used ? new Date(used) : null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function serializeMemory(agent: { id: string; memoryCapTokens?: number | null; memoryExpiryDays?: number | null; memoryCycle?: number | null; requireMemoryApproval?: boolean | null }, rows: any[], now: Date = new Date()): PublicAgentMemory {
  const s: MemorySettings = {
    capTokens: agent.memoryCapTokens ?? DEFAULT_MEMORY_CAP_TOKENS,
    expiryDays: agent.memoryExpiryDays ?? DEFAULT_MEMORY_EXPIRY_DAYS,
    cycle: agent.memoryCycle ?? 0,
  };
  const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
  const notes = rows.map(toMemoryNote);
  const pub = (row: (typeof rows)[number], n: MemoryNote): PublicMemoryNote => {
    const learnedActiveNote = n.kind === "learned" && n.status === "active";
    return {
      id: n.id,
      kind: n.kind,
      status: n.status,
      text: n.text,
      reason: n.reason ?? null,
      tokens: estimateTokens(n.text),
      lastUsedCyclesAgo: learnedActiveNote ? Math.max(0, s.cycle - n.lastUsedCycle) : null,
      lastUsedDaysAgo: learnedActiveNote ? daysSinceUse(n, now) : null,
      expiresInDays: learnedActiveNote ? daysUntilExpiry(n, s, now) : null,
      lastUsedAt: iso(row.lastUsedAt),
      cycleId: row.cycleId ?? null,
      createdAt: iso(row.createdAt) ?? new Date(0).toISOString(),
      updatedAt: iso(row.updatedAt) ?? new Date(0).toISOString(),
    };
  };
  const all = rows.map((r, i) => pub(r, notes[i]));
  return {
    agentId: agent.id,
    requireApproval: agent.requireMemoryApproval ?? false,
    capTokens: s.capTokens,
    expiryDays: s.expiryDays,
    cycle: s.cycle,
    usage: memoryUsage(notes, s.capTokens),
    pinned: all.filter((n) => n.kind === "pinned"),
    notes: all.filter((n) => n.kind === "learned" && n.status === "active"),
    pending: all.filter((n) => n.status === "pending"),
    block: buildMemoryBlock(notes, s.capTokens),
  };
}

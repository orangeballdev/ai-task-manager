// Follow-up history for a finished task that gets a new message ("send follow up").
//
// A follow-up replaces the task's description with the new message and keeps what came before
// in the context. It used to do that by nesting — `Previous task: <desc>\n\nPrevious context:
// <context>` — so every round trip carried the *whole* chain again, and the prompt (paid for on
// every turn of every run) grew without bound in a back-and-forth. This keeps it compact:
//
//   <the task's own context, untouched>
//
//   ### Earlier requests on this task (oldest first)
//   1. <original task, trimmed>
//   2. <follow-up, trimmed>
//   …
//
// Only the most recent `MAX_FOLLOW_UP_ITEMS` requests are kept (the original task always stays
// first), each trimmed to a budget, with a note saying how many were left out. The agent can
// still see everything it did in the workspace (git log, output/), so the older wording is rarely
// worth its tokens. Pure, unit-tested.

export const FOLLOW_UP_HEADING = "### Earlier requests on this task (oldest first)";
/** Requests kept besides the original task. */
export const MAX_FOLLOW_UP_ITEMS = 5;
/** Characters kept of the original task's description. */
export const ORIGINAL_REQUEST_MAX_CHARS = 4000;
/** Characters kept of each later request. */
export const FOLLOW_UP_MAX_CHARS = 1500;

const LEGACY_TASK = "Previous task: ";
const LEGACY_CONTEXT = "\n\nPrevious context: ";

export interface FollowUpHistory {
  /** The task's own context (never trimmed). */
  base: string;
  /** Earlier requests, oldest first. */
  requests: string[];
  /** Requests already dropped by an earlier compaction. */
  omitted: number;
}

function trimText(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max).trimEnd()} … [trimmed, ${t.length - max} more characters]`;
}

/** Unwraps the old nested `Previous task: … Previous context: …` format, oldest request first. */
function parseLegacy(context: string): FollowUpHistory | null {
  if (!context.startsWith(LEGACY_TASK)) return null;
  const newestFirst: string[] = [];
  let rest: string | null = context;
  let guard = 0;
  while (rest !== null && rest.startsWith(LEGACY_TASK) && guard++ < 500) {
    const body: string = rest.slice(LEGACY_TASK.length);
    const at = body.indexOf(LEGACY_CONTEXT);
    if (at === -1) {
      newestFirst.push(body);
      rest = null;
    } else {
      newestFirst.push(body.slice(0, at));
      rest = body.slice(at + LEGACY_CONTEXT.length);
    }
  }
  const nested = rest !== null ? parseFollowUpHistory(rest) : { base: "", requests: [], omitted: 0 };
  return { base: nested.base, requests: [...nested.requests, ...newestFirst.reverse()], omitted: nested.omitted };
}

const ITEM_RE = /^(\d+)\. /;
const OMITTED_RE = /^_\((\d+) earlier requests? omitted\)_$/;

/** Splits a task's context into its own part and the follow-up history this module wrote. */
export function parseFollowUpHistory(context: string | null | undefined): FollowUpHistory {
  const text = (context ?? "").trim();
  const legacy = parseLegacy(text);
  if (legacy) return legacy;
  const at = text.lastIndexOf(FOLLOW_UP_HEADING);
  if (at === -1) return { base: text, requests: [], omitted: 0 };
  const base = text.slice(0, at).trim();
  const requests: string[] = [];
  let omitted = 0;
  for (const line of text.slice(at + FOLLOW_UP_HEADING.length).split("\n")) {
    const o = OMITTED_RE.exec(line.trim());
    if (o) {
      omitted += Number(o[1]);
      continue;
    }
    const m = ITEM_RE.exec(line);
    if (m) requests.push(line.slice(m[0].length));
    else if (requests.length > 0) requests[requests.length - 1] += `\n${line.replace(/^ {3}/, "")}`;
  }
  return { base, requests: requests.map((r) => r.trimEnd()), omitted };
}

export function formatFollowUpHistory(history: FollowUpHistory): string {
  if (history.requests.length === 0) return history.base;
  const items: string[] = [];
  history.requests.forEach((req, i) => {
    if (i === 1 && history.omitted > 0) {
      items.push(`_(${history.omitted} earlier request${history.omitted === 1 ? "" : "s"} omitted)_`);
    }
    const [first, ...more] = req.split("\n");
    items.push([`${i + 1}. ${first}`, ...more.map((l) => (l ? `   ${l}` : l))].join("\n"));
  });
  return [history.base, `${FOLLOW_UP_HEADING}\n${items.join("\n")}`].filter(Boolean).join("\n\n");
}

/**
 * The context to store when `previousDescription` is being replaced by a follow-up message.
 * Keeps the task's own context, appends the previous request and compacts the history.
 */
export function buildFollowUpContext(previousDescription: string, previousContext: string | null | undefined): string {
  const history = parseFollowUpHistory(previousContext);
  const requests = [...history.requests, previousDescription.trim()].filter(Boolean);
  let omitted = history.omitted;
  // Keep the original task plus the newest MAX_FOLLOW_UP_ITEMS requests.
  while (requests.length > MAX_FOLLOW_UP_ITEMS + 1) {
    requests.splice(1, 1);
    omitted++;
  }
  return formatFollowUpHistory({
    base: history.base,
    requests: requests.map((r, i) => trimText(r, i === 0 ? ORIGINAL_REQUEST_MAX_CHARS : FOLLOW_UP_MAX_CHARS)),
    omitted,
  });
}

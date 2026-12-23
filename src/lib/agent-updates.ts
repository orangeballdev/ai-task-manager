// The short update an agent's cycle reports to the Inbox: its limits, the text for a cycle that
// failed or an agent that got blocked (built from the known error, no model call), and the key
// that tells one ongoing problem from another. Pure; the I/O is in agents-store.ts (writing) and
// inbox-store.ts (showing and dismissing). Unit-tested.

/** Who wrote it: the agent (its planning run), or us, from a failed cycle / a used-up budget. */
export type AgentUpdateKind = "report" | "failed" | "blocked";

export const UPDATE_MAX_CHARS = 280;

/** Replies that mean "nothing to report", written out instead of left empty. */
const NOTHING_TO_REPORT = /^(?:none|null|n\/?a|-+|nothing|no (?:update|updates|change|changes)|nothing(?: new| notable| worth| to| report| reporting)+)[.!]*$/i;

/**
 * An update as stored: one line of at most UPDATE_MAX_CHARS, "" when there is nothing to report.
 * A longer one ends at its last whole sentence that fits, else at a word with "…".
 */
export function cleanUpdate(raw: unknown, max = UPDATE_MAX_CHARS): string {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text || NOTHING_TO_REPORT.test(text)) return "";
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sentence = head.match(/^.*[.!?](?=\s)/)?.[0];
  if (sentence && sentence.length >= max / 3) return sentence;
  const cut = text.slice(0, max - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > max / 2 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

/** Same words, ignoring case, spacing and punctuation: an update that only repeats the last one. */
export function sameUpdate(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return norm(a) === norm(b);
}

/** A failed cycle's error as a plain sentence for someone who doesn't know how cycles work. */
function plainFailure(error: string): string {
  const ended = error.match(/^The planning run ended as (\w+)\.$/)?.[1];
  if (ended === "timedout") return "Its planning run took too long and was stopped.";
  if (ended === "killed") return "Its planning run was stopped.";
  if (ended) return "Its planning run failed.";
  if (/^The planning run didn't write |wasn't a JSON object\.$/.test(error)) return "Its planning run ended without saying what to do next.";
  return error.replace(/^The cycle failed: /, "").trim() || "It stopped with an unknown error.";
}

/** "This cycle didn't finish. …", from the error stored on the cycle. */
export function failedUpdateText(error: string | null): string {
  return cleanUpdate(`This cycle didn't finish. ${plainFailure((error ?? "").replace(/\s+/g, " ").trim())}`);
}

/** "Stopped working. Weekly budget reached: …", from the reason the agent was blocked with. */
export function blockedUpdateText(reason: string): string {
  return cleanUpdate(`Stopped working. ${reason.trim()} Raise the budget, then wake the agent to continue.`);
}

/** The problem behind a failed cycle, without the ids and numbers that differ from one failure to the next. */
export function failureKey(error: string | null): string {
  const text = (error ?? "")
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b|\b(?=[a-z]*\d)[a-z0-9]{16,}\b/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  return `failed:${text.slice(0, 200) || "unknown"}`;
}

/**
 * Resuming an interrupted agent's own Claude CLI session — pure half, unit-tested in
 * __tests__/cli-session.test.ts. The file-system half (finding and copying the session
 * transcript between config dirs) is cli-session-runtime.ts.
 *
 * When a run stops because the subscription hit its usage limit (or its login died and the task
 * is handed to another connection), the workspace is kept and the task is re-queued. A fresh
 * `claude -p` then starts from nothing: it re-reads the files, rebuilds its picture of the task
 * from 25 log lines and redoes exploration it had already paid for — on long runs that's
 * millions of tokens. The CLI keeps every session as a transcript (`<config dir>/projects/
 * <cwd>/<session id>.jsonl`), so instead the worker remembers the session id and re-opens it
 * with `--resume`, sending a short "carry on" message instead of the whole prompt.
 *
 * Only for single-agent runs on the Claude CLI: team stages build a fresh prompt per member, and
 * rebase-only / PR-review runs are different jobs from the session they'd resume.
 */

/** What the worker stores on the task (Task.agentSessionId / Task.agentSessionDir). */
export interface StoredAgentSession {
  sessionId: string;
  /** The CLI config dir the session transcript was written to. */
  configDir: string;
}

/** Session ids are UUIDs; anything else is ignored rather than passed to the CLI. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidSessionId(id: string | null | undefined): id is string {
  return typeof id === "string" && SESSION_ID.test(id);
}

/** The stored session as a value, or null when the task has none (or a malformed one). */
export function storedAgentSession(task: { agentSessionId?: string | null; agentSessionDir?: string | null }): StoredAgentSession | null {
  if (!isValidSessionId(task.agentSessionId) || !task.agentSessionDir) return null;
  return { sessionId: task.agentSessionId, configDir: task.agentSessionDir };
}

export type SessionResumeSkip = "no-session" | "not-resume" | "not-cli" | "team" | "rebase-or-review";

/** Whether this run should try to re-open the stored session. */
export function planSessionResume(input: {
  stored: StoredAgentSession | null;
  isResume: boolean;
  providerType: string;
  isTeam: boolean;
  isRebaseOnly: boolean;
  isReviewPr: boolean;
}): { resume: true; session: StoredAgentSession } | { resume: false; reason: SessionResumeSkip } {
  if (!input.stored) return { resume: false, reason: "no-session" };
  if (!input.isResume) return { resume: false, reason: "not-resume" };
  if (input.providerType !== "cli") return { resume: false, reason: "not-cli" };
  if (input.isTeam) return { resume: false, reason: "team" };
  if (input.isRebaseOnly || input.isReviewPr) return { resume: false, reason: "rebase-or-review" };
  return { resume: true, session: input.stored };
}

/**
 * Whether a run's outcome should keep its session for the next run: only interruptions that
 * re-queue the task with its workspace intact (usage limit, login hand-off). Anything else —
 * finished, failed, killed, timed out — clears it, so a later re-run or follow-up starts clean.
 */
export function shouldKeepSession(result: { shouldRetry?: boolean; authFailed?: boolean; success?: boolean; sessionId?: string }): boolean {
  if (!isValidSessionId(result.sessionId)) return false;
  return !result.success && (!!result.shouldRetry || !!result.authFailed);
}

/** The first message of a resumed session: short, because the conversation already has the task. */
export function buildSessionResumeMessage(input: {
  /** Why the last run stopped, e.g. "the provider's usage limit was reached". */
  reason?: string;
  /** Extra sections that are new since the session started (e.g. "## Base Branch Has Moved"). */
  extraSections?: string[];
}): string {
  const why = input.reason ? ` (${input.reason})` : "";
  const lines = [
    `Your previous run of this task was interrupted${why} before you finished. This is the same conversation: everything above still happened, and the workspace still holds your work.`,
    "Continue from where you stopped. Don't start over, and don't redo steps that are already done — check the current state (e.g. `git status`, the files you were editing) only as far as you need to pick up again.",
    "When the task is complete, finish exactly as the system prompt instructs, including the completion marker.",
  ];
  const extras = (input.extraSections ?? []).map((s) => s.trim()).filter(Boolean);
  return [lines.join("\n\n"), ...extras].join("\n\n");
}

/** Sections of the task context that the worker adds for a resumed run and the old session never saw. */
export function resumeContextSections(context: string | null | undefined): string[] {
  if (!context) return [];
  const sections = context.split(/\n(?=## )/);
  return sections.filter((s) => /^## Base Branch Has Moved\b/.test(s.trim()));
}

/** The CLI's answer to `--resume <id>` for a session it can't find. */
export function isMissingSessionError(text: string): boolean {
  return /no conversation found with session id|session .{0,40}not found|could not find session/i.test(text);
}

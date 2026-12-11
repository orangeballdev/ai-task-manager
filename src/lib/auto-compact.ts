// When the Claude CLI compacts an agent's conversation (Settings → AI → "Context compaction").
//
// Every turn of a run re-sends the whole conversation so far, so a long run pays again and again
// for old tool output it no longer needs. The CLI summarises ("compacts") the conversation once it
// nears its *auto-compact window*. On models with a 1M-token context that window is huge, so a run
// could carry 150k+ tokens on every turn without ever compacting. CLAUDE_CODE_AUTO_COMPACT_WINDOW
// sets the window in tokens (the CLI accepts 100k–1M and caps it at the model's own window).
//
// The CLI's other knob, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, is a percentage of whatever the window
// is — on a 1M window 70% still meant ~700k — so it's no longer used (the old
// `agent_autocompact_percent` Setting is ignored).
//
// Stored in the `agent_autocompact_window` Setting as a token count; missing =
// DEFAULT_AUTOCOMPACT_WINDOW, "off" = leave it to the CLI. Pure, unit-tested.
//
// This file is the Claude CLI half. The same window applies to every other provider type
// (Codex, the Anthropic API, OpenAI-compatible) against each model's own context window —
// see src/lib/context-compaction.ts.

export const AUTOCOMPACT_SETTING_KEY = "agent_autocompact_window";
export const AUTOCOMPACT_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
export const DEFAULT_AUTOCOMPACT_WINDOW = 400_000;
/** The CLI's own bounds for the window. */
export const MIN_AUTOCOMPACT_WINDOW = 100_000;
export const MAX_AUTOCOMPACT_WINDOW = 1_000_000;

/**
 * The window to pass to the CLI in tokens, or null to leave its default. Accepts a token count
 * ("400000") or thousands with a k suffix ("400k"); rounds to the nearest 10k.
 */
export function resolveAutoCompactWindow(raw: string | null | undefined): number | null {
  const value = (raw ?? "").trim().toLowerCase().replace(/[,_\s]/g, "");
  if (value === "") return DEFAULT_AUTOCOMPACT_WINDOW;
  if (value === "off" || value === "default" || value === "auto") return null;
  const match = value.match(/^(\d+(?:\.\d+)?)(k)?$/);
  if (!match) return DEFAULT_AUTOCOMPACT_WINDOW;
  const n = Number(match[1]) * (match[2] ? 1000 : 1);
  if (!Number.isFinite(n)) return DEFAULT_AUTOCOMPACT_WINDOW;
  const rounded = Math.round(n / 10_000) * 10_000;
  return Math.min(MAX_AUTOCOMPACT_WINDOW, Math.max(MIN_AUTOCOMPACT_WINDOW, rounded));
}

/** Env vars to add to the agent CLI's environment. */
export function autoCompactEnv(raw: string | null | undefined): Record<string, string> {
  const window = resolveAutoCompactWindow(raw);
  return window === null ? {} : { [AUTOCOMPACT_ENV]: String(window) };
}

/** "400k" for display. */
export function formatCompactWindow(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

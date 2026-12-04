// When the Claude CLI compacts an agent's conversation (Settings → AI → "Context compaction").
//
// Every turn of a run re-sends the whole conversation so far, so a long run pays again and again
// for old tool output it no longer needs. The CLI summarises ("compacts") the conversation on its
// own once it nears the context limit — by default at roughly 95% — and
// CLAUDE_AUTOCOMPACT_PCT_OVERRIDE moves that point earlier. Compacting sooner keeps each turn's
// input smaller, at the cost of the agent losing verbatim detail from earlier in the run.
// Stored in the `agent_autocompact_percent` Setting; missing = DEFAULT_AUTOCOMPACT_PERCENT,
// "off" = leave it to the CLI. Pure, unit-tested.

export const AUTOCOMPACT_SETTING_KEY = "agent_autocompact_percent";
export const AUTOCOMPACT_ENV = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";
export const DEFAULT_AUTOCOMPACT_PERCENT = 70;
export const MIN_AUTOCOMPACT_PERCENT = 30;
export const MAX_AUTOCOMPACT_PERCENT = 95;

/** The percentage to pass to the CLI, or null to leave its default. */
export function resolveAutoCompactPercent(raw: string | null | undefined): number | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return DEFAULT_AUTOCOMPACT_PERCENT;
  if (value === "off" || value === "default") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_AUTOCOMPACT_PERCENT;
  return Math.min(MAX_AUTOCOMPACT_PERCENT, Math.max(MIN_AUTOCOMPACT_PERCENT, Math.round(n)));
}

/** Env vars to add to the agent CLI's environment. */
export function autoCompactEnv(raw: string | null | undefined): Record<string, string> {
  const pct = resolveAutoCompactPercent(raw);
  return pct === null ? {} : { [AUTOCOMPACT_ENV]: String(pct) };
}

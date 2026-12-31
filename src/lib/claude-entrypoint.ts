/**
 * The `CLAUDE_CODE_ENTRYPOINT` label every `claude` process we spawn runs under.
 *
 * Headless `claude -p` tags its sessions `sdk-cli` unless told otherwise, and on a
 * subscription `sdk-*` sessions use the 5-hour window roughly 2× faster per token
 * than the interactive CLI or a custom label
 * (https://github.com/anthropics/claude-code/issues/97074). Setting our own label
 * brings task runs and assistant calls back to the interactive rate.
 *
 * It must *overwrite* the inherited value, not just default it: a worker started from
 * inside another Claude Code / SDK session inherits `sdk-cli`/`sdk-ts`. Don't use
 * `cli` or `claude-vscode` — those belong to Anthropic's own clients.
 */
export const CLAUDE_ENTRYPOINT = "ai-task-manager";

/** Spread into a `claude` child's env, after `...agentBaseEnv()`. */
export function claudeEntrypointEnv(): { CLAUDE_CODE_ENTRYPOINT: string } {
  return { CLAUDE_CODE_ENTRYPOINT: CLAUDE_ENTRYPOINT };
}

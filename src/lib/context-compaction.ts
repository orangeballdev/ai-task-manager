// Context compaction for every provider type (Settings → AI → "Context compaction").
//
// The `agent_autocompact_window` Setting (src/lib/auto-compact.ts) caps the context an agent's
// conversation may grow to before it is summarised. How that is applied depends on who runs the
// conversation loop:
//
// - `cli` (Claude Code): the CLI compacts itself; we only pass CLAUDE_CODE_AUTO_COMPACT_WINDOW
//   (autoCompactEnv()). Unchanged — the CLI knows its own model's window.
// - `codex-cli`: Codex compacts itself too; we pass `model_auto_compact_token_limit` as a config
//   override (codexCompactArgs()), capped below the model's own window.
// - `api` / `claude-pki` / `openai`: we run the loop, so we compact it: once a request's prompt
//   reaches compactionThreshold(), the provider asks the model for a progress summary and restarts
//   the conversation from the original prompt + that summary.
//
// Thresholds use each model's own context window (contextWindowFor()), never a Claude constant;
// a model we don't know gets DEFAULT_CONTEXT_WINDOW. Pure, unit-tested.

import type { AIProviderType } from "./types";

/** Context window assumed for a model we don't know (most current chat models offer at least this). */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** Compact once the prompt reaches this share of the effective window (room for the summary call). */
export const COMPACT_AT_FRACTION = 0.85;

/** Never compact twice in fewer turns than this — a summary that is itself huge must not loop. */
export const MIN_TURNS_BETWEEN_COMPACTIONS = 3;

/** Never compact below this many prompt tokens, whatever the window (keeps tiny windows usable). */
export const MIN_COMPACT_THRESHOLD = 16_000;

interface WindowRule {
  test: RegExp;
  tokens: number;
}

// First match wins, so more specific patterns come first. Match on the bare model name
// (any `vendor/` or `anthropic.` prefix and date suffix stripped by normalizeModel()).
const CONTEXT_WINDOWS: WindowRule[] = [
  // Anthropic — Haiku 4.5 and older, and Opus/Sonnet before 4.6, are 200K; Opus/Sonnet 4.6+,
  // every 5.x model (Haiku 5.5 included) and Fable/Mythos are 1M.
  { test: /^claude-(3|3-5|3-7)-/, tokens: 200_000 },
  { test: /^claude-haiku-[1-4](-|$)/, tokens: 200_000 },
  { test: /^claude-(opus|sonnet)-4(-[0-5])?$/, tokens: 200_000 },
  { test: /^claude-(opus|sonnet)-4-[0-5]-/, tokens: 200_000 },
  { test: /^claude-/, tokens: 1_000_000 },
  // OpenAI / Codex
  { test: /^gpt-5/, tokens: 400_000 },
  { test: /^gpt-4\.1/, tokens: 1_047_576 },
  { test: /^gpt-4o/, tokens: 128_000 },
  { test: /^gpt-4-turbo/, tokens: 128_000 },
  { test: /^gpt-4(-|$)/, tokens: 8_192 },
  { test: /^gpt-3\.5/, tokens: 16_385 },
  { test: /^o[134](-|$)/, tokens: 200_000 },
  // Other OpenAI-compatible servers people commonly point the `openai` type at.
  { test: /^gemini-/, tokens: 1_000_000 },
  { test: /^(deepseek|qwen|llama|mistral|codestral)/, tokens: 128_000 },
];

function normalizeModel(model: string): string {
  let m = model.trim().toLowerCase();
  const slash = m.lastIndexOf("/");
  if (slash >= 0) m = m.slice(slash + 1);
  m = m.replace(/^(anthropic|us|eu|apac|global)\./, "").replace(/^(anthropic|us|eu|apac|global)\./, "");
  m = m.replace(/\[1m\]$/, "");
  m = m.replace(/[-@](\d{8}|v\d+(:\d+)?)$/, "");
  return m;
}

/** The model's context window in tokens; DEFAULT_CONTEXT_WINDOW when unknown or unset. */
export function contextWindowFor(model: string | null | undefined): number {
  if (!model) return DEFAULT_CONTEXT_WINDOW;
  const m = normalizeModel(model);
  return CONTEXT_WINDOWS.find((r) => r.test.test(m))?.tokens ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * Prompt size (tokens) at which a provider-run loop compacts. `window` is the user's resolved
 * setting (resolveAutoCompactWindow(); null = "off", i.e. only the model's own limit applies).
 * `outputReserve` is the per-response output cap, which must still fit in the window.
 */
export function compactionThreshold(opts: {
  window: number | null;
  model: string | null | undefined;
  outputReserve?: number;
}): number {
  const contextWindow = contextWindowFor(opts.model);
  const effective = Math.min(opts.window ?? contextWindow, contextWindow);
  const byFraction = Math.floor(effective * COMPACT_AT_FRACTION);
  const byReserve = contextWindow - (opts.outputReserve ?? 0) - 4_000;
  // The floor never exceeds half the window, so small-window models still compact.
  const floor = Math.min(MIN_COMPACT_THRESHOLD, Math.floor(contextWindow / 2));
  return Math.max(floor, Math.min(byFraction, byReserve));
}

/** Whether a provider-run loop should compact before its next request. */
export function shouldCompact(opts: { promptTokens: number; threshold: number; turnsSinceCompaction: number }): boolean {
  return opts.promptTokens >= opts.threshold && opts.turnsSinceCompaction >= MIN_TURNS_BETWEEN_COMPACTIONS;
}

/**
 * `codex exec` flags that set where Codex compacts. Null window ("off") leaves Codex's default.
 * Capped at 90% of the model's window so the setting can never push Codex past its own limit.
 */
export function codexCompactArgs(window: number | null, model: string | null | undefined): string[] {
  if (window === null) return [];
  const limit = Math.min(window, Math.floor(contextWindowFor(model) * 0.9));
  return ["--config", `model_auto_compact_token_limit=${limit}`];
}

/** Output cap the provider-run loops reserve per response (api/claude-pki stream 64k, openai 8096). */
function outputReserveFor(type: AIProviderType): number {
  return type === "openai" ? 8096 : 64000;
}

/** One log line saying when this run's conversation will be compacted. */
export function describeCompactionPlan(type: AIProviderType, window: number | null, model: string | null | undefined): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  if (type === "cli") {
    return window === null
      ? "Context compaction: left to Claude Code's default."
      : `Context compaction: Claude Code compacts at a ${k(window)}-token window.`;
  }
  const contextWindow = contextWindowFor(model);
  const known = CONTEXT_WINDOWS.some((r) => model && r.test.test(normalizeModel(model)));
  const windowNote = `${model || "default model"} has a ${k(contextWindow)} context window${known ? "" : " (assumed — model not recognised)"}`;
  if (type === "codex-cli") {
    const args = codexCompactArgs(window, model);
    return args.length
      ? `Context compaction: Codex compacts at ${k(Number(args[1].split("=")[1]))} tokens (${windowNote}).`
      : `Context compaction: left to Codex's default (${windowNote}).`;
  }
  const threshold = compactionThreshold({ window, model, outputReserve: outputReserveFor(type) });
  return `Context compaction: the conversation is summarised once a request reaches ${k(threshold)} tokens (${windowNote}).`;
}

/** Sent as the last user turn to get the summary that replaces the history. */
export const COMPACTION_REQUEST =
  "The conversation is about to be compacted to save context. Do not call any tools. Write a " +
  "concise but complete summary of the work so far that will let you continue the task without " +
  "the earlier messages: what has been done (files created or changed, commands run and their " +
  "outcomes), important findings and decisions, errors hit and how they were resolved, the current " +
  "state, and the exact next steps that remain. Include file paths, names and values verbatim " +
  "where they matter.";

/** The text that follows the original prompt in the compacted conversation. */
export function formatCompactedContext(summary: string, compactions: number): string {
  return [
    `[Context compacted${compactions > 1 ? ` (${compactions} times)` : ""}: the earlier conversation was replaced by this summary of your progress.]`,
    "",
    summary.trim() || "(The summary was empty — inspect the workspace to see what has been done.)",
    "",
    "Continue the task from where you left off. The workspace already holds the work described above; " +
      "re-read files rather than assuming their contents.",
  ].join("\n");
}

/** One log line for the task's Activity. */
export function describeCompaction(promptTokens: number, threshold: number): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  return `Context compaction: the conversation reached ${k(promptTokens)} tokens (limit ${k(threshold)}); summarising it and continuing.`;
}

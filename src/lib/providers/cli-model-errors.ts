// How the Claude CLI reacts to a `--model` it doesn't know. Pure, unit-tested.
//
// There are two very different cases, and mixing them up was the bug:
//
// 1. A *warning*. A model released after the installed CLI was built (e.g. `claude-sonnet-5-5`
//    on Claude Code 2.1.281) prints `[claude-code:unrecognized_model] {"model":"…","query_source":"sdk"}`
//    on stderr, then the run carries on, on that model — the API serves it fine. Nothing falls
//    back to another model. Only the CLI's own model table (pricing, context window) is generic.
//
// 2. A *refusal*. The run ends immediately with an error result (exit code 1), either because the
//    model doesn't exist / the account can't use it, or because the CLI is too old for it:
//      There's an issue with the selected model (claude-x). It may not exist or you may not have access to it. …
//      API Error: 400 Claude Code 2.1.281 does not support this model; version 2.1.290 or newer is required. …
//    Only this case is worth retrying without `--model` (the CLI's default model).

/** The model named by a `[claude-code:unrecognized_model]` warning line, or null if it isn't one. */
export function parseUnrecognizedModelWarning(line: string): string | null {
  const m = line.match(/\[claude-code:unrecognized_model\]\s*(\{.*\})?/);
  if (!m) return null;
  try {
    const parsed = m[1] ? (JSON.parse(m[1]) as { model?: unknown }) : {};
    return typeof parsed.model === "string" && parsed.model ? parsed.model : "";
  } catch {
    return "";
  }
}

/** Log text for the warning: it's informational, not an error. */
export function describeUnrecognizedModelWarning(model: string): string {
  const name = model ? `"${model}"` : "the requested model";
  return `Note: this Claude CLI build doesn't list ${name} yet (it's newer than the CLI), so the CLI flags it as unrecognized. ` +
    `The run continues on ${name} — no other model is substituted. Run \`claude update\` on the worker to clear this warning.`;
}

export interface CliModelRejection {
  /** `unavailable`: the model doesn't exist or the account can't use it. `cli_outdated`: the CLI is too old for it. */
  kind: "unavailable" | "cli_outdated";
  /** For `cli_outdated`, the minimum CLI version the error names. */
  requiredVersion?: string;
}

/**
 * Whether the CLI refused to run the requested model. Pass only the CLI's own error output
 * (an `is_error` result, stderr) — never the agent's transcript.
 */
export function detectCliModelRejection(text: string): CliModelRejection | null {
  if (!text) return null;
  const outdated = text.match(/does not support this model;\s*version\s+(\d+(?:\.\d+)+)\s+or newer is required/i);
  if (outdated) return { kind: "cli_outdated", requiredVersion: outdated[1] };
  if (/issue with the selected model\b/i.test(text) || /\bmodel_not_found\b/.test(text)) return { kind: "unavailable" };
  return null;
}

/** The log line explaining the fallback run. */
export function describeModelFallback(model: string, rejection: CliModelRejection): string {
  const why = rejection.kind === "cli_outdated"
    ? `needs Claude CLI ${rejection.requiredVersion ?? "a newer version"} or newer (run \`claude update\` on the worker)`
    : "doesn't exist or isn't available to this account";
  return `Claude CLI refused model "${model}": it ${why}. Retrying without --model, on the CLI's default model.`;
}

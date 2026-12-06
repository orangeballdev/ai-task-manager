/**
 * A short, content-free description of why a tool call failed, for the `execute_tool` span's
 * status message. Tool output is agent content (file contents, command output, possibly
 * secrets) and is never recorded, so this only ever returns a message from a fixed allow-list
 * of shapes: an exit code, a timeout, a permission denial, a Node error code, or the first
 * line of the Claude CLI's own `<tool_use_error>` text (written by the CLI, not the tool).
 * Anything else gets a generic message rather than a slice of the output.
 */
export interface ToolErrorDescription {
  message: string;
  /** Process exit code, when the failure was a command exiting non-zero. */
  exitCode?: number;
  /**
   * Whether the call really failed, i.e. whether its span should get an ERROR status. A plain
   * non-zero exit (`grep` with no match = 1, `ls` of a missing path = 2, a failing linter) is
   * how agents probe the workspace, so it is recorded as `process.exit.code` only; GenAI
   * backends count every ERROR span as a failed tool call. "Command not found" (127), "not
   * executable" (126) and death by signal (≥ 128: killed, terminated) still count, as does
   * every non-Bash failure (timeouts, permission denials, CLI validation errors, MCP errors).
   */
  failed: boolean;
}

/** Exit codes that mean the command didn't really run rather than ran and said no. */
function exitCodeIsFailure(code: number): boolean {
  return code === 126 || code === 127 || code >= 128;
}

/**
 * The CLI's validation messages sometimes quote the agent's input after a colon ("Blocked:
 * sleep 60 followed by: cat /tmp/…") or in a later sentence, so only the text before the
 * first colon and the end of the first sentence is kept: "Blocked", "InputValidationError",
 * "String to replace not found in file".
 */
function cliErrorLabel(line: string): string {
  const cut = line.split(/:|\.(?:\s|$)/)[0].trim();
  return cut.length > MAX_CLI_MESSAGE ? `${cut.slice(0, MAX_CLI_MESSAGE - 1)}…` : cut;
}

const GENERIC = "Tool returned an error (output not recorded)";
const MAX_CLI_MESSAGE = 160;

/** Flattens a `tool_result` content value (string or content blocks) to its text. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
      .join("\n");
  }
  return "";
}

export function describeToolError(content: unknown): ToolErrorDescription {
  const text = toolResultText(content).trim();
  if (!text) return { message: GENERIC, failed: true };

  // Claude CLI Bash: "Exit code 1\n<output>".
  const exit = /^Exit code (\d+)\b/.exec(text);
  if (exit) {
    const exitCode = Number(exit[1]);
    return { message: `Exit code ${exitCode}`, exitCode, failed: exitCodeIsFailure(exitCode) };
  }

  if (/^Command timed out\b/i.test(text)) return { message: "Command timed out", failed: true };
  if (/requested permissions to use|permission to use .* (was|has been) denied|haven't granted it/i.test(text)) {
    return { message: "Permission denied", failed: true };
  }
  if (/^(The user doesn't want to proceed|\[Request interrupted)/i.test(text)) return { message: "Interrupted", failed: true };

  // The CLI's own validation errors ("File has not been read yet…", "String to replace not
  // found in file."). Only a label from the first line: the rest can quote input or content.
  const cli = /<tool_use_error>([\s\S]*?)(?:<\/tool_use_error>|$)/.exec(text);
  if (cli) {
    const label = cliErrorLabel(cli[1].trim().split("\n")[0]);
    if (label) return { message: label, failed: true };
  }

  // In-process tools (API providers): "Error: Command failed: <cmd>…", "Error reading file: ENOENT…".
  if (/^Error: Command failed\b/.test(text)) return { message: "Command failed", failed: true };
  if (/^Error: old_str not found\b/.test(text)) return { message: "old_str not found", failed: true };
  if (/^Error: old_str found \d+ times\b/.test(text)) return { message: "old_str not unique", failed: true };
  if (/^Unknown tool\b/.test(text)) return { message: "Unknown tool", failed: true };
  const code = /\b(E[A-Z]{3,})\b/.exec(text.split("\n")[0]);
  if (code && /^Error\b/.test(text)) return { message: code[1], failed: true };

  return { message: GENERIC, failed: true };
}

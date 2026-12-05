/**
 * Messages a user sends to a *running* task ("Guide the agent" on the task page,
 * `POST /api/tasks/[id]/message`, MCP `send_task_message`). The worker hands them
 * to the provider through `getNextMessage()`; this module is the pure half of
 * delivering them: how the message is framed for the model and how it's encoded
 * for the Claude CLI's `--input-format stream-json` stdin.
 */

/**
 * Wraps a mid-run message so the model knows where it came from and that it must
 * act on it — answer a question in its reply, or change course — rather than
 * treating it as noise and finishing what it was doing.
 */
export function formatLiveUserMessage(content: string): string {
  return [
    "[Message from the user, sent while you are working on this task]",
    content.trim(),
    "",
    "Reply to this message directly in your next response, as visible text rather than only in your thinking " +
      "(if it asks a question, answer it), " +
      "take it into account for the rest of the task, then carry on. " +
      "If you had already finished, do what it asks and end your reply with the completion marker again.",
  ].join("\n");
}

/** One line of the Claude CLI's stream-json input: a user turn with plain text. */
export function cliUserMessageLine(text: string): string {
  return JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  }) + "\n";
}

/** Log line shown in the task's activity log once a message reached the agent. */
export const LIVE_MESSAGE_DELIVERED = "Your message was delivered to the agent.";

/** Log line for messages that arrived after the agent had already finished. */
export function undeliveredMessagesNote(count: number): string {
  return count === 1
    ? "Your message arrived after the agent had finished, so it wasn't delivered. Send it again to start a follow-up run."
    : `${count} messages arrived after the agent had finished, so they weren't delivered. Send them again to start a follow-up run.`;
}

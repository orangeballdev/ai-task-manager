import { test } from "node:test";
import assert from "node:assert/strict";
import { describeToolError } from "../tool-error";

test("Bash exit code becomes the message, output is dropped", () => {
  const d = describeToolError("Exit code 2\nnpm ERR! secret=hunter2");
  assert.deepEqual(d, { message: "Exit code 2", exitCode: 2, failed: false });
});

test("a plain non-zero exit isn't a failure; not-found, not-executable and signals are", () => {
  for (const code of [1, 2, 7, 42]) assert.equal(describeToolError(`Exit code ${code}\nno match`).failed, false, String(code));
  for (const code of [126, 127, 137, 143]) assert.equal(describeToolError(`Exit code ${code}\n`).failed, true, String(code));
});

test("content blocks are read too", () => {
  assert.equal(describeToolError([{ type: "text", text: "Exit code 127\nnot found" }]).exitCode, 127);
});

test("CLI tool_use_error keeps only its first line", () => {
  const d = describeToolError("<tool_use_error>String to replace not found in file.\nString: API_KEY=abc</tool_use_error>");
  assert.equal(d.message, "String to replace not found in file");
  assert.equal(d.failed, true);
});

test("CLI messages that quote the agent's input are cut to a label", () => {
  const blocked = describeToolError("<tool_use_error>Blocked: sleep 60 followed by: cat /tmp/claude-1001/-workspaces-abc/tasks/x.output. To wait for a condition, use Monitor</tool_use_error>");
  assert.equal(blocked.message, "Blocked");
  assert.equal(describeToolError("<tool_use_error>InputValidationError: Monitor failed due to the following issue:\nThe required parameter `command` is missing</tool_use_error>").message, "InputValidationError");
  assert.equal(
    describeToolError("<tool_use_error>File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.</tool_use_error>").message,
    "File has been modified since read, either by the user or by a linter",
  );
});

test("timeouts, permissions and interrupts are named", () => {
  assert.equal(describeToolError("Command timed out after 2m 0.0s").message, "Command timed out");
  assert.equal(describeToolError("Claude requested permissions to use Bash, but you haven't granted it yet.").message, "Permission denied");
  assert.equal(describeToolError("[Request interrupted by user for tool use]").message, "Interrupted");
});

test("in-process tool errors never leak the command or path", () => {
  assert.equal(describeToolError("Error: Command failed: curl -H 'Authorization: x'").message, "Command failed");
  assert.equal(describeToolError("Error reading file: ENOENT: no such file, open '/secret/path'").message, "ENOENT");
});

test("anything unrecognised gets the generic message", () => {
  assert.match(describeToolError("some arbitrary tool output with a token").message, /output not recorded/);
  assert.match(describeToolError(undefined).message, /output not recorded/);
  assert.equal(describeToolError("some arbitrary tool output").failed, true);
});

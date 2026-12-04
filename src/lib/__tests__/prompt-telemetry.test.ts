import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PROMPT_MESSAGES, anthropicPrompt, clipPromptText, openaiPrompt, promptAttributes, promptLogBody, textPrompt,
} from "../prompt-telemetry";

const parse = (s: string | undefined) => (s ? JSON.parse(s) : undefined);

test("textPrompt maps system + user onto the gen_ai content attributes", () => {
  const attrs = promptAttributes(textPrompt("You are an agent.", "Fix the bug"));
  assert.deepEqual(parse(attrs["gen_ai.system_instructions"]), [{ type: "text", content: "You are an agent." }]);
  assert.deepEqual(parse(attrs["gen_ai.input.messages"]), [{ role: "user", parts: [{ type: "text", content: "Fix the bug" }] }]);
});

test("empty parts are left out", () => {
  assert.deepEqual(promptAttributes(textPrompt("", "  ")), {});
  assert.deepEqual(Object.keys(promptAttributes(textPrompt(null, "hi"))), ["gen_ai.input.messages"]);
});

test("secrets are masked and long text is truncated", () => {
  assert.match(clipPromptText("export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123"), /GITHUB_TOKEN=\*\*\*/);
  const long = clipPromptText("x".repeat(100), 10);
  assert.equal(long, "xxxxxxxxxx… [truncated 90 chars]");
});

test("anthropicPrompt handles string and block systems, tool calls and media", () => {
  const p = anthropicPrompt({
    system: [{ type: "text", text: "Be brief." }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Look" }, { type: "image", source: { type: "base64", data: "AAAA" } }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "search", input: { q: "cats" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "3 cats" }] }] },
    ],
  });
  assert.deepEqual(p.system, [{ type: "text", content: "Be brief." }]);
  assert.deepEqual(p.messages[0].parts, [{ type: "text", content: "Look" }, { type: "image" }]);
  assert.deepEqual(p.messages[1].parts, [{ type: "tool_call", id: "t1", name: "search", arguments: '{"q":"cats"}' }]);
  assert.deepEqual(p.messages[2].parts, [{ type: "tool_call_response", id: "t1", response: "3 cats" }]);
  assert.deepEqual(anthropicPrompt({ system: "Hi", messages: [] }).system, [{ type: "text", content: "Hi" }]);
});

test("openaiPrompt moves system/developer messages into system instructions", () => {
  const p = openaiPrompt({
    messages: [
      { role: "system", content: "Rules" },
      { role: "user", content: [{ type: "text", text: "Hello" }, { type: "image_url", image_url: { url: "data:..." } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{\"a\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
  });
  assert.deepEqual(p.system, [{ type: "text", content: "Rules" }]);
  assert.deepEqual(p.messages.map((m) => m.role), ["user", "assistant", "tool"]);
  assert.deepEqual(p.messages[0].parts, [{ type: "text", content: "Hello" }, { type: "image_url" }]);
  assert.deepEqual(p.messages[1].parts, [{ type: "tool_call", id: "c1", name: "f", arguments: "{\"a\":1}" }]);
  assert.deepEqual(p.messages[2].parts, [{ type: "tool_call_response", id: "c1", response: "ok" }]);
});

test("only the latest messages of a long conversation are kept", () => {
  const messages = Array.from({ length: MAX_PROMPT_MESSAGES + 5 }, (_, i) => ({ role: "user", content: `m${i}` }));
  const p = anthropicPrompt({ messages });
  assert.equal(p.messages.length, MAX_PROMPT_MESSAGES);
  assert.equal(promptLogBody(p), `m${MAX_PROMPT_MESSAGES + 4}`);
});

test("promptLogBody falls back when there is no user message", () => {
  assert.equal(promptLogBody(textPrompt("sys", "")), "(no user message)");
});

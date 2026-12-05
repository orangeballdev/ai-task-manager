import test from "node:test";
import assert from "node:assert/strict";
import { cliUserMessageLine, formatLiveUserMessage, undeliveredMessagesNote } from "../live-message";

test("formatLiveUserMessage frames the message and asks for a direct reply", () => {
  const text = formatLiveUserMessage("  what model are you?  ");
  assert.match(text, /Message from the user/);
  assert.match(text, /\nwhat model are you\?\n/);
  assert.match(text, /answer it/);
  assert.match(text, /visible text/);
  assert.match(text, /completion marker/);
});

test("cliUserMessageLine is one stream-json user turn per line", () => {
  const line = cliUserMessageLine('say "hi"\nthen stop');
  assert.ok(line.endsWith("\n"));
  assert.equal(line.trimEnd().split("\n").length, 1, "embedded newlines must be escaped");
  assert.deepEqual(JSON.parse(line), {
    type: "user",
    message: { role: "user", content: [{ type: "text", text: 'say "hi"\nthen stop' }] },
  });
});

test("undeliveredMessagesNote pluralises", () => {
  assert.match(undeliveredMessagesNote(1), /^Your message arrived/);
  assert.match(undeliveredMessagesNote(3), /^3 messages arrived/);
});

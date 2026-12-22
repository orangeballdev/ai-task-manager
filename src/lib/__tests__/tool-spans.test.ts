import { test } from "node:test";
import assert from "node:assert/strict";
import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { ToolSpanTracker } from "../providers/tool-spans";

const exporter = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

test("tool_use → tool_result becomes one execute_tool span under the agent span", () => {
  exporter.reset();
  const agent = trace.getTracer("t").startSpan("invoke_agent Developer");
  const tracker = context.with(trace.setSpan(context.active(), agent), () => new ToolSpanTracker());
  tracker.start("toolu_1", "Bash");
  tracker.start("toolu_1", "Bash"); // duplicate event: ignored
  tracker.start("toolu_2", "mcp__github__create_issue");
  tracker.start("toolu_3", "Bash");
  tracker.end("toolu_1");
  tracker.end("toolu_2", true, "Exit code 127\nboom");
  tracker.end("toolu_3", true, "Exit code 1\n");
  tracker.end("toolu_unknown");
  agent.end();

  const spans = exporter.getFinishedSpans().filter((s) => s.name.startsWith("execute_tool"));
  assert.deepEqual(spans.map((s) => s.name), ["execute_tool Bash", "execute_tool mcp__github__create_issue", "execute_tool Bash"]);
  const [bash, mcp, grep] = spans;
  assert.equal(bash.parentSpanContext?.spanId, agent.spanContext().spanId);
  assert.equal(bash.attributes["gen_ai.operation.name"], "execute_tool");
  assert.equal(bash.attributes["gen_ai.tool.type"], "function");
  assert.equal(bash.attributes["gen_ai.tool.call.id"], "toolu_1");
  assert.equal(mcp.attributes["gen_ai.tool.type"], "extension");
  assert.equal(mcp.attributes["ctm.tool.mcp_server"], "github");
  assert.equal(mcp.attributes["error.type"], "tool_error");
  assert.equal(mcp.status.code, SpanStatusCode.ERROR);
  assert.equal(mcp.status.message, "Exit code 127");
  assert.equal(mcp.attributes["process.exit.code"], 127);
  // A plain non-zero exit keeps its code but isn't an error span.
  assert.equal(grep.status.code, SpanStatusCode.UNSET);
  assert.equal(grep.attributes["error.type"], undefined);
  assert.equal(grep.attributes["process.exit.code"], 1);
});

test("endAll closes calls the run never finished", () => {
  exporter.reset();
  const tracker = new ToolSpanTracker();
  tracker.start("toolu_9", "Edit");
  tracker.endAll();
  const [span] = exporter.getFinishedSpans();
  assert.equal(span.attributes["ctm.tool.unfinished"], true);
});

test("tool arguments are recorded, redacted, only when the setting is on", () => {
  const g = globalThis as unknown as { __ctmOtel?: { config: { toolArguments: boolean } } };
  const saved = g.__ctmOtel;
  try {
    for (const on of [false, true]) {
      exporter.reset();
      g.__ctmOtel = { config: { toolArguments: on } };
      const tracker = new ToolSpanTracker();
      tracker.start("toolu_a", "Bash", { command: "GH_TOKEN=abc123 gh pr list", description: "List PRs" });
      tracker.end("toolu_a");
      const [span] = exporter.getFinishedSpans();
      const args = span.attributes["gen_ai.tool.call.arguments"];
      if (!on) assert.equal(args, undefined);
      else assert.deepEqual(JSON.parse(String(args)), { command: "GH_TOKEN=*** gh pr list", description: "List PRs" });
    }
  } finally {
    g.__ctmOtel = saved;
  }
});

test("each assistant message becomes one chat span with its own usage, timed from its request", () => {
  exporter.reset();
  // A real epoch time: OTel reads a number below the process's uptime as relative to its start.
  const T0 = 1_700_000_000_000;
  let now = T0 + 1_000;
  const agent = trace.getTracer("t").startSpan("invoke_agent Task");
  const tracker = context.with(trace.setSpan(context.active(), agent), () => new ToolSpanTracker({ conversationId: "task-1", now: () => now }));
  tracker.turnInput(); // prompt sent at T0 + 1000
  now = T0 + 3_000;
  tracker.modelTurn("msg_1", "claude-opus-5-5", { inputTokens: 5, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 20_000 });
  now = T0 + 4_000; // same message, next content block: usage only grows
  tracker.modelTurn("msg_1", "claude-opus-5-5", { inputTokens: 5, outputTokens: 120, cacheReadTokens: 0, cacheCreationTokens: 20_000 }, { stopReason: "tool_use" });
  now = T0 + 9_000;
  tracker.turnInput(); // tool results sent back
  now = T0 + 11_000;
  tracker.modelTurn("msg_2", "claude-opus-5-5", { inputTokens: 3, outputTokens: 40, cacheReadTokens: 20_000, cacheCreationTokens: 600 });
  tracker.modelTurn("msg_x", "<synthetic>", { inputTokens: 0, outputTokens: 0 });
  now = T0 + 12_000;
  // Final modelUsage: the streamed calls plus a background Haiku call the stream never showed.
  tracker.backgroundUsage({
    "claude-opus-5-5": { inputTokens: 8, outputTokens: 160, cacheReadTokens: 20_000, cacheCreationTokens: 20_600 },
    "claude-haiku-5-5": { inputTokens: 900, outputTokens: 30 },
  });
  agent.end();

  const calls = exporter.getFinishedSpans().filter((s) => s.name.startsWith("chat "));
  assert.deepEqual(calls.map((s) => s.name), ["chat claude-opus-5-5", "chat claude-opus-5-5", "chat claude-haiku-5-5"]);
  assert.equal(tracker.callCount, 3);
  const [first, second, background] = calls;
  assert.equal(first.parentSpanContext?.spanId, agent.spanContext().spanId);
  assert.equal(first.attributes["gen_ai.operation.name"], "chat");
  assert.equal(first.attributes["gen_ai.conversation.id"], "task-1");
  assert.equal(first.attributes["gen_ai.usage.output_tokens"], 120);
  assert.deepEqual(first.attributes["gen_ai.response.finish_reasons"], ["tool_use"]);
  assert.equal(first.startTime[0] * 1000 + first.startTime[1] / 1e6, T0 + 1_000);
  assert.equal(first.endTime[0] * 1000 + first.endTime[1] / 1e6, T0 + 4_000);
  assert.equal(second.startTime[0] * 1000 + second.startTime[1] / 1e6, T0 + 9_000);
  assert.equal(second.attributes["gen_ai.usage.cache_read.input_tokens"], 20_000);
  assert.equal(background.attributes["ctm.llm.background"], true);
  assert.equal(background.attributes["gen_ai.usage.input_tokens"], 900);
  // The streamed Opus calls already account for all its usage: no extra Opus span.
  const total = calls.reduce((n, s) => n + Number(s.attributes["gen_ai.usage.output_tokens"] ?? 0), 0);
  assert.equal(total, 190);
});

test("subagent calls are tracked on their own thread", () => {
  exporter.reset();
  const tracker = new ToolSpanTracker();
  tracker.modelTurn("msg_a", "claude-opus-5-5", { inputTokens: 1, outputTokens: 1 });
  tracker.modelTurn("msg_s", "claude-sonnet-5-5", { inputTokens: 2, outputTokens: 2 }, { thread: "toolu_agent" });
  tracker.modelTurn("msg_a", "claude-opus-5-5", { inputTokens: 1, outputTokens: 5 });
  tracker.endAll();
  const calls = exporter.getFinishedSpans().filter((s) => s.name.startsWith("chat "));
  assert.equal(calls.length, 2);
  const sub = calls.find((s) => s.name === "chat claude-sonnet-5-5")!;
  assert.equal(sub.attributes["ctm.llm.subagent"], true);
  assert.equal(calls.find((s) => s.name === "chat claude-opus-5-5")!.attributes["gen_ai.usage.output_tokens"], 5);
});

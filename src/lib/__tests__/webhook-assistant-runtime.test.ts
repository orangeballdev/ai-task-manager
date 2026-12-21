// Assistant-mode webhooks end to end (src/lib/webhook-assistant-runtime.ts) against a
// throwaway database, the real assistant loop (runAssistantTurn / decideAssistantAction)
// and a scripted model: signature checks, the 202 + background run, auto-approval of a
// pending action through the assistant's own decision flow, denied actions and the task cap
// coming back to the model as errors, the rate limit, idempotent retries, the audit trail
// and task labels.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { createHmac, randomUUID } from "crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { createTempDatabase } from "./helpers/temp-db";
import type { AssistantModel } from "../assistant-runtime";

const tmp = createTempDatabase("ctm-webhook-assistant-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let runtime: typeof import("../webhook-assistant-runtime");
/* eslint-enable @typescript-eslint/no-explicit-any */
let ownerId = "";
let botId = "";

const SECRET = "webhook-secret";
const ORIGIN = "https://tasks.example.com";

type Step = Anthropic.ContentBlock[] | ((messages: Anthropic.MessageParam[]) => Anthropic.ContentBlock[]);

function scriptedModel(steps: Step[]): AssistantModel & { requests: Anthropic.MessageParam[][] } {
  const queue = [...steps];
  const requests: Anthropic.MessageParam[][] = [];
  return {
    model: "claude-opus-5-5",
    requests,
    async respond(params, onText) {
      requests.push(structuredClone(params.messages));
      const step = queue.shift();
      if (!step) throw new Error("scripted model ran out of replies");
      const content = typeof step === "function" ? step(params.messages) : step;
      for (const b of content) if (b.type === "text") onText(b.text);
      return {
        id: `msg_${requests.length}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content,
        stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      } as unknown as Anthropic.Message;
    },
  };
}

const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.ContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Anthropic.ContentBlock;

function lastToolResult(messages: Anthropic.MessageParam[]): { content: string; is_error?: boolean } {
  const last = messages[messages.length - 1];
  const blocks = Array.isArray(last.content) ? last.content : [];
  const r = blocks.filter((b) => b.type === "tool_result").pop() as Anthropic.ToolResultBlockParam;
  return { content: String(r.content), is_error: r.is_error };
}

function lastUserText(messages: Anthropic.MessageParam[]): string {
  const last = messages[messages.length - 1];
  const blocks = Array.isArray(last.content) ? last.content : [];
  return blocks.filter((b): b is Anthropic.TextBlockParam => b.type === "text").map((b) => b.text).join("\n");
}

async function newWebhook(data: Record<string, unknown> = {}) {
  return prisma.webhook.create({
    data: {
      name: "Sentry",
      publicId: randomUUID(),
      secretToken: SECRET,
      taskTitle: "",
      taskDescription: "",
      mode: "assistant",
      assistantInstructions: "For errors, create fix tasks.",
      createdByUserId: ownerId,
      ...data,
    },
  });
}

function signed(body: unknown, headers: Record<string, string> = {}) {
  const rawBody = JSON.stringify(body);
  const sig = createHmac("sha256", SECRET).update(rawBody).digest("hex");
  return { rawBody, headers: { "content-type": "application/json", "x-webhook-signature": `sha256=${sig}`, ...headers } };
}

/** Delivers and waits for the background run. */
async function deliver(webhook: unknown, request: { rawBody: string; headers: Record<string, string> }, model?: AssistantModel) {
  const runs: Promise<void>[] = [];
  const res = await runtime.acceptAssistantDelivery(webhook as never, request, { origin: ORIGIN, model, background: (run) => runs.push(run()) });
  await Promise.all(runs);
  return { res, ran: runs.length };
}

before(async () => {
  prisma = (await import("../db")).prisma;
  runtime = await import("../webhook-assistant-runtime");
  ownerId = (await prisma.user.create({ data: { email: "owner@example.com" } })).id;
  botId = (await prisma.user.create({ data: { email: "bot@example.com" } })).id;
});

beforeEach(async () => {
  await prisma.task.deleteMany({});
  await prisma.webhook.deleteMany({});
  await prisma.assistantConversation.deleteMany({});
});

after(async () => {
  await prisma.$disconnect();
  tmp.cleanup();
});

describe("assistant webhooks", () => {
  it("refuses unsigned and wrongly signed deliveries", async () => {
    const webhook = await newWebhook();
    const plain = await deliver(webhook, { rawBody: "{}", headers: { "x-webhook-secret": SECRET } });
    assert.equal(plain.res.status, 401);
    const bad = await deliver(webhook, { rawBody: "{}", headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` } });
    assert.equal(bad.res.status, 401);
    assert.equal(plain.ran + bad.ran, 0);
    assert.equal(await prisma.assistantConversation.count(), 0);
    assert.equal(await prisma.webhookEvent.count({ where: { webhookId: webhook.id, status: "unauthorized" } }), 2);
  });

  it("answers 202, runs the assistant, denies a destructive action and auto-approves a bulk create", async () => {
    const webhook = await newWebhook({ runAsUserId: botId });
    const model = scriptedModel([
      (messages) => {
        const prompt = lastUserText(messages);
        assert.match(prompt, /non-interactive webhook run/);
        assert.match(prompt, /For errors, create fix tasks\./);
        assert.match(prompt, /Type: error\.created/);
        assert.match(prompt, /TypeError in logs-saas/);
        assert.ok(!prompt.includes("x-webhook-signature"), "signature headers aren't shown to the model");
        return [toolUse("tu1", "delete_task", { id: "some-task" })];
      },
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, true);
        assert.match(r.content, /Denied by this webhook's guardrails: 'delete_task' isn't an allowed action/);
        return [toolUse("tu2", "create_tasks", { tasks: [{ title: "Fix A", description: "Fix A", workload: "general" }, { title: "Fix B", description: "Fix B", workload: "general" }] })];
      },
      (messages) => {
        assert.equal(JSON.parse(lastToolResult(messages).content).status, "awaiting_confirmation");
        return [text("Prepared two fix tasks.")];
      },
      // After the run approves it through decideAssistantAction(): the real result.
      (messages) => {
        const note = lastUserText(messages);
        assert.match(note, /approved action .* It was executed/);
        assert.match(note, /"created":2/);
        return [text("Created two fix tasks.")];
      },
    ]);
    const { res, ran } = await deliver(webhook, signed({ action: "created", data: { error: { title: "TypeError in logs-saas" } } }, { "sentry-hook-resource": "error" }), model);
    assert.equal(res.status, 202);
    assert.equal(ran, 1);
    assert.equal(res.body.accepted, true);
    assert.equal(model.requests.length, 4);

    const conversation = await prisma.assistantConversation.findUnique({ where: { id: res.body.conversationId } });
    assert.equal(conversation.source, "webhook");
    assert.equal(conversation.createdByUserId, botId, "runs as the chosen account");
    assert.equal(conversation.title, "Webhook · Sentry · error.created");

    const tasks = await prisma.task.findMany({ orderBy: { position: "asc" } });
    assert.deepEqual(tasks.map((t: { title: string }) => t.title), ["Fix A", "Fix B"]);
    for (const t of tasks) {
      assert.equal(t.createdByUserId, botId);
      assert.deepEqual(JSON.parse(t.labels), ["webhook", "webhook:sentry"]);
    }

    const actions = await prisma.assistantAction.findMany({ where: { conversationId: conversation.id } });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].status, "executed");
    assert.equal(actions[0].autoApproved, true);

    const event = await prisma.webhookEvent.findUnique({ where: { id: res.body.eventId } });
    assert.equal(event.status, "success");
    assert.equal(event.conversationId, conversation.id);
    assert.equal(event.eventType, "error.created");
    assert.deepEqual(JSON.parse(event.taskIds).sort(), tasks.map((t: { id: string }) => t.id).sort());
    const log = JSON.parse(event.log) as { type: string; tool?: string; denied?: boolean }[];
    assert.ok(log.some((e) => e.type === "tool_result" && e.tool === "delete_task" && e.denied));
    assert.ok(log.some((e) => e.type === "auto_approved" && e.tool === "create_tasks"));
    assert.ok(log.some((e) => e.type === "action_result" && e.tool === "create_tasks"));
    assert.ok(JSON.parse(event.payload).body.includes("TypeError in logs-saas"));
  });

  it("caps tasks per event: an over-cap create comes back as an error and nothing is created", async () => {
    const webhook = await newWebhook({ maxTasksPerEvent: 1 });
    const model = scriptedModel([
      [toolUse("tu1", "create_tasks", { tasks: [{ description: "One" }, { description: "Two" }] })],
      (messages) => {
        const r = lastToolResult(messages);
        assert.equal(r.is_error, true);
        assert.match(r.content, /at most 1/);
        return [text("The cap allows only one task, so I created none.")];
      },
    ]);
    const { res } = await deliver(webhook, signed({ type: "alert" }), model);
    assert.equal(res.status, 202);
    assert.equal(await prisma.task.count(), 0);
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: res.body.conversationId } }), 0, "a denied call isn't even queued");
  });

  it("deduplicates retried deliveries by their delivery id", async () => {
    const webhook = await newWebhook();
    const model = scriptedModel([[text("Nothing to do.")]]);
    const request = signed({ type: "ping-like" }, { "x-github-delivery": "d-1", "x-github-event": "issues" });
    const first = await deliver(webhook, request, model);
    assert.equal(first.res.status, 202);
    const retry = await deliver(webhook, request, model);
    assert.equal(retry.res.status, 200);
    assert.equal(retry.ran, 0);
    assert.equal(retry.res.body.duplicate, true);
    assert.equal(retry.res.body.eventId, first.res.body.eventId);
    assert.equal(retry.res.body.conversationId, first.res.body.conversationId);
    assert.equal(model.requests.length, 1, "the assistant ran once");
    assert.equal(await prisma.assistantConversation.count(), 1);
    assert.equal(await prisma.webhookEvent.count({ where: { webhookId: webhook.id, status: "duplicate" } }), 1);
  });

  it("rate-limits deliveries per webhook", async () => {
    const webhook = await newWebhook({ rateLimitPerHour: 1 });
    const model = scriptedModel([[text("Done.")]]);
    assert.equal((await deliver(webhook, signed({ n: 1 }), model)).res.status, 202);
    const second = await deliver(webhook, signed({ n: 2 }), model);
    assert.equal(second.res.status, 429);
    assert.equal(second.ran, 0);
    assert.equal(await prisma.webhookEvent.count({ where: { webhookId: webhook.id, status: "rate_limited" } }), 1);
  });

  it("acknowledges GitHub's ping without starting a conversation", async () => {
    const webhook = await newWebhook();
    const { res, ran } = await deliver(webhook, signed({ zen: "hi" }, { "x-github-event": "ping" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.ignored, true);
    assert.equal(ran, 0);
  });
});

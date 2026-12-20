// Rule suggestions against a throwaway database: feedback grouped per repo and across repos,
// no model call below the threshold, accept writing to the right destination (merged, no
// duplicates, size warning), dismissed groups staying suppressed, snooze, and the MCP tools.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-rule-suggestions-");

type Store = typeof import("../rule-suggestions-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/acme/web.git";

/** A drafter that counts its calls and replies like the fast model would. */
function fakeDrafter(reply = '{"rule": "Run pnpm lint before pushing.", "title": "Lint before pushing", "howto": false}') {
  const calls: string[] = [];
  const drafter: import("../rule-suggestions-store").Drafter = async (msg) => {
    calls.push(msg);
    return { text: reply, model: "fake-haiku", inputTokens: 100, outputTokens: 20, cost: 0.0001 };
  };
  return { drafter, calls };
}

async function task(title: string, urls: string[] = [API]): Promise<string> {
  const t = await prisma.task.create({
    data: { title, description: "d", status: "completed", repos: { create: urls.map((url, i) => ({ url, alias: `r${i}` })) } },
  });
  return t.id;
}

async function saveRepo(url: string, defaultContext?: string) {
  const { addRepository, updateRepository } = await import("../repo-service");
  const r = await addRepository({ url, defaultTeamId: null });
  assert.ok(r.ok, JSON.stringify(r));
  if (defaultContext) assert.ok((await updateRepository({ url, defaultContext })).ok);
}

async function call(name: string, args: Record<string, unknown>) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: "write", ctx: {} },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text: string = result.content?.[0]?.text ?? result.message ?? "";
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError) || "code" in result, data: data as any, text };
}

before(async () => {
  store = await import("../rule-suggestions-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.feedbackSignal.deleteMany({});
  await prisma.ruleSuggestion.deleteMany({});
  await prisma.memory.deleteMany({});
  await prisma.skill.deleteMany({});
  await prisma.taskLog.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

const LINT = ["You forgot to run lint before pushing.", "CI failed: run the linter before pushing please.", "Run lint before you push, again."];

describe("grouping and threshold", () => {
  it("makes no model call below the threshold and one when it is reached", async () => {
    await saveRepo(API);
    const { drafter, calls } = fakeDrafter();
    const r1 = await store.recordFeedback(await task("A"), LINT[0], { drafter });
    const r2 = await store.recordFeedback(await task("B"), LINT[1], { drafter });
    assert.equal(r1!.groups[0], r2!.groups[0]);
    assert.equal(calls.length, 0);
    const initial = await store.listSuggestions();
    assert.ok(initial.ok);
    assert.equal(initial.value.suggestions.length, 0);

    const r3 = await store.recordFeedback(await task("C"), LINT[2], { drafter });
    assert.deepEqual(r3!.drafted, [r1!.groups[0]]);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].length < 1200, "draft input is capped");

    const list = await store.listSuggestions();
    assert.ok(list.ok);
    const [s] = list.value.suggestions;
    assert.equal(s.rule, "Run pnpm lint before pushing.");
    assert.equal(s.taskCount, 3);
    assert.equal(s.comments.length, 3);
    assert.match(s.comments[0].taskPath, /^\/tasks\//);
    assert.equal(s.recommended.destination, "repo_context");
    assert.equal(s.recommended.repoUrl, API);

    // More of the same feedback while pending: no second draft.
    await store.recordFeedback(await task("D"), "Please run lint before pushing", { drafter });
    assert.equal(calls.length, 1);
  });

  it("counts distinct tasks, not repeated comments on one task", async () => {
    const { drafter, calls } = fakeDrafter();
    const id = await task("Same");
    for (const t of LINT) await store.recordFeedback(id, t, { drafter });
    assert.equal(calls.length, 0);
    const row = await prisma.ruleSuggestion.findFirst();
    assert.equal(row.taskCount, 1);
    assert.equal(row.status, "collecting");
  });

  it("respects a configured threshold and the off switch", async () => {
    assert.ok((await store.updateSuggestionSettings({ threshold: 2 })).ok);
    const { drafter, calls } = fakeDrafter();
    await store.recordFeedback(await task("A"), LINT[0], { drafter });
    await store.recordFeedback(await task("B"), LINT[1], { drafter });
    assert.equal(calls.length, 1);

    await prisma.feedbackSignal.deleteMany({});
    await prisma.ruleSuggestion.deleteMany({});
    await store.updateSuggestionSettings({ enabled: false });
    assert.equal(await store.recordFeedback(await task("C"), LINT[0], { drafter }), null);
    assert.equal(await prisma.feedbackSignal.count(), 0);
    assert.equal((await store.updateSuggestionSettings({ threshold: 1 })).ok, false);
  });

  it("groups the same feedback across repos and recommends a skill", async () => {
    await saveRepo(API);
    await saveRepo(WEB);
    const { drafter } = fakeDrafter();
    await store.recordFeedback(await task("A", [API]), LINT[0], { drafter });
    await store.recordFeedback(await task("B", [WEB]), LINT[1], { drafter });
    await store.recordFeedback(await task("C", [API]), LINT[2], { drafter });
    const list = await store.listSuggestions();
    assert.ok(list.ok);
    const [s] = list.value.suggestions;
    assert.equal(s.repos.length, 2);
    assert.equal(s.recommended.destination, "skill");
    assert.equal(s.recommended.skillName, "lint-before-pushing");
  });

  it("keeps unrelated feedback in separate groups", async () => {
    const { drafter, calls } = fakeDrafter();
    await store.recordFeedback(await task("A"), "Run lint before pushing.\nUse the shadcn Button component.", { drafter });
    await store.recordFeedback(await task("B"), "Use the shadcn Button component, not raw buttons.", { drafter });
    await store.recordFeedback(await task("C"), "Lint before pushing please.", { drafter });
    assert.equal(await prisma.ruleSuggestion.count(), 2);
    assert.equal(calls.length, 0);
  });

  it("falls back to a comment when no model is usable", async () => {
    const drafter: import("../rule-suggestions-store").Drafter = async () => null;
    for (const [i, t] of LINT.entries()) await store.recordFeedback(await task(`T${i}`), t, { drafter });
    const list = await store.listSuggestions();
    assert.ok(list.ok);
    assert.match(list.value.suggestions[0].rule ?? "", /lint/i);
  });
});

async function pendingSuggestion(urls: string[][] = [[API], [API], [API]]): Promise<string> {
  const { drafter } = fakeDrafter();
  for (const [i, t] of LINT.entries()) await store.recordFeedback(await task(`T${i}`, urls[i]), t, { drafter });
  const row = await prisma.ruleSuggestion.findFirst({ where: { status: "pending" } });
  assert.ok(row, "a pending suggestion");
  return row.id;
}

describe("accept", () => {
  it("appends to the repo's default context without duplicating, and archives covered lessons", async () => {
    await saveRepo(API, "Next.js app.\n\n- Use pnpm, not npm.");
    await prisma.memory.create({ data: { scope: "repo", scopeKey: "github.com/acme/api", text: "Run pnpm lint before pushing changes.", source: "auto" } });
    const id = await pendingSuggestion();
    const r = await store.acceptSuggestion(id, {}, null);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.value.applied.destination, "repo_context");
    assert.equal(r.value.applied.outcome, "added");
    assert.equal(r.value.applied.warning, null);
    assert.equal(r.value.applied.archivedLessons, 1);
    const { getSavedRepos } = await import("../repos");
    const repo = (await getSavedRepos()).find((x) => x.url === API)!;
    assert.equal(repo.defaultContext, "Next.js app.\n\n- Use pnpm, not npm.\n- Run pnpm lint before pushing.");
    assert.equal(r.value.suggestion.status, "accepted");
    // Accepted: absorbs more feedback, never suggested again, can't be accepted twice.
    const { drafter, calls } = fakeDrafter();
    for (let i = 0; i < 6; i++) await store.recordFeedback(await task(`more${i}`), LINT[i % 3], { drafter });
    assert.equal(calls.length, 0);
    assert.equal((await store.acceptSuggestion(id, {}, null)).ok, false);
  });

  it("leaves an identical rule alone and warns when the context is large", async () => {
    await saveRepo(API, `${"Background. ".repeat(180)}\n\n- Run pnpm lint before pushing.`);
    const id = await pendingSuggestion();
    const r = await store.acceptSuggestion(id, {}, null);
    assert.ok(r.ok);
    assert.equal(r.value.applied.outcome, "unchanged");
    assert.match(r.value.applied.warning ?? "", /sent with every task/);
  });

  it("creates a skill, or appends to an existing manual one; refuses a git skill", async () => {
    await saveRepo(API);
    let id = await pendingSuggestion();
    let r = await store.acceptSuggestion(id, { destination: "skill", skillName: "lint-rules", rule: "please run pnpm lint before every push" }, null);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.value.applied.outcome, "created");
    let skill = await prisma.skill.findUnique({ where: { name: "lint-rules" } });
    assert.match(skill.content, /## Rules from reviews\n\n- Run pnpm lint before every push\./);
    assert.equal(skill.source, "manual");

    await prisma.feedbackSignal.deleteMany({});
    await prisma.ruleSuggestion.deleteMany({});
    id = await pendingSuggestion();
    r = await store.acceptSuggestion(id, { destination: "skill", skillName: "lint-rules", rule: "Never skip the pre-push typecheck." }, null);
    assert.ok(r.ok);
    assert.equal(r.value.applied.outcome, "added");
    skill = await prisma.skill.findUnique({ where: { name: "lint-rules" } });
    assert.match(skill.content, /- Run pnpm lint before every push\.\n- Never skip the pre-push typecheck\./);

    await prisma.skill.create({ data: { name: "synced", description: "", content: "x", source: "git" } });
    await prisma.feedbackSignal.deleteMany({});
    await prisma.ruleSuggestion.deleteMany({});
    id = await pendingSuggestion();
    const g = await store.acceptSuggestion(id, { destination: "skill", skillName: "synced" }, null);
    assert.equal(g.ok, false);
    assert.equal(!g.ok && g.status, 409);
  });

  it("saves a preference", async () => {
    const id = await pendingSuggestion();
    const r = await store.acceptSuggestion(id, { destination: "preference", rule: "Keep commit subjects under 60 characters." }, null);
    assert.ok(r.ok, JSON.stringify(r));
    const prefs = await prisma.memory.findMany({ where: { scope: "user", scopeKey: "local" } });
    assert.deepEqual(prefs.map((p: { text: string }) => p.text), ["Keep commit subjects under 60 characters."]);
  });

  it("refuses repo_context for an unsaved repo", async () => {
    const id = await pendingSuggestion();
    const r = await store.acceptSuggestion(id, { destination: "repo_context", repoUrl: "https://github.com/acme/nope.git" }, null);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, 404);
  });
});

describe("dismiss and snooze", () => {
  it("keeps a dismissed group suppressed until it grows a lot", async () => {
    const id = await pendingSuggestion();
    const d = await store.dismissSuggestion(id);
    assert.ok(d.ok);
    assert.equal(d.value.resurfacesAtCount, 6);
    const { drafter, calls } = fakeDrafter();
    // Two more tasks (5 total): still suppressed, and no new group starts for the same topic.
    await store.recordFeedback(await task("D"), LINT[0], { drafter });
    await store.recordFeedback(await task("E"), LINT[1], { drafter });
    assert.equal(calls.length, 0);
    assert.equal(await prisma.ruleSuggestion.count(), 1);
    const pending = await store.listSuggestions();
    assert.ok(pending.ok);
    assert.equal(pending.value.suggestions.length, 0);
    // Sixth task: resurfaces with a fresh draft.
    await store.recordFeedback(await task("F"), LINT[2], { drafter });
    assert.equal(calls.length, 1);
    const again = await store.listSuggestions();
    assert.ok(again.ok);
    assert.equal(again.value.suggestions[0].id, id);
    assert.equal(again.value.suggestions[0].taskCount, 6);
  });

  it("snoozes until the date passes", async () => {
    const id = await pendingSuggestion();
    const now = new Date();
    assert.ok((await store.snoozeSuggestion(id, { days: 3 })).ok);
    const hidden = await store.listSuggestions({}, prisma, now);
    assert.ok(hidden.ok);
    assert.equal(hidden.value.suggestions.length, 0);
    const snoozed = await store.listSuggestions({ status: "snoozed" }, prisma, now);
    assert.ok(snoozed.ok);
    assert.equal(snoozed.value.suggestions.length, 1);
    const later = await store.listSuggestions({}, prisma, new Date(now.getTime() + 4 * 86_400_000));
    assert.ok(later.ok);
    assert.equal(later.value.suggestions.length, 1);
    assert.equal(await store.countPendingSuggestions(prisma, now), 0);
  });
});

describe("MCP tools", () => {
  it("lists, accepts and dismisses", async () => {
    await saveRepo(API);
    const id = await pendingSuggestion();
    const list = await call("list_rule_suggestions", {});
    assert.equal(list.isError, false);
    assert.equal(list.data.suggestions[0].id, id);
    const acc = await call("accept_rule_suggestion", { id, rule: "Run pnpm lint and pnpm test before pushing." });
    assert.equal(acc.isError, false, acc.text);
    assert.equal(acc.data.applied.destination, "repo_context");
    const dis = await call("dismiss_rule_suggestion", { id });
    assert.equal(dis.isError, true);
    const missing = await call("dismiss_rule_suggestion", { id: "nope" });
    assert.match(missing.text, /list_rule_suggestions/);
    const settings = await call("snooze_rule_suggestion", { threshold: 5 });
    assert.equal(settings.data.settings.threshold, 5);
  });
});

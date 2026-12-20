// User preferences against a throwaway database: the toggle (off = zero injection), budgeted
// selection filtered by the task's outputs, newest-wins consolidation, the hard cap, profile
// isolation per user, and the MCP tools the assistant also uses.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-user-prefs-");

type Store = typeof import("../user-preferences-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: "write", ctx },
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
  store = await import("../user-preferences-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.memory.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

/** Preference texts that share no content words, so none merges into another. */
const WORDS = ["apple", "brick", "cedar", "delta", "ember", "fjord", "grain", "harbor", "igloo", "jasper", "kettle", "lemon", "maple", "nectar", "orbit", "pepper", "quartz", "raven", "saddle", "timber"];
const distinct = (i: number) => `Mention ${WORDS[i]}stone and ${WORDS[i]}field in replies.`;

const pushTask = { id: "t1", ownerUserId: null, hasRepos: true, outputType: "repository", createPR: true };
const resultTask = { id: "t2", ownerUserId: null, hasRepos: false, outputType: "result" };

describe("injection", () => {
  it("injects only the categories the task's outputs need, within the budget", async () => {
    await store.addUserPreference(null, { text: "Use Conventional Commits in the imperative.", category: "commit" });
    await store.addUserPreference(null, { text: "Keep the final summary under 5 bullets.", category: "summary" });
    const push = await store.selectPreferencesForTask(pushTask);
    assert.equal(push.ids.length, 2);
    assert.equal(push.budget, 200);
    assert.ok(push.tokens > 0 && push.tokens <= 200);
    const result = await store.selectPreferencesForTask(resultTask);
    assert.equal(result.ids.length, 1);
    assert.doesNotMatch(result.section, /Commit messages/);
  });

  it("toggle off means zero injection", async () => {
    await store.addUserPreference(null, { text: "Keep the final summary under 5 bullets.", category: "summary" });
    await store.updatePreferenceSettings(null, { enabled: false });
    const sel = await store.selectPreferencesForTask(pushTask);
    assert.deepEqual([sel.section, sel.ids, sel.tokens], ["", [], 0]);
    assert.equal((await store.preferencesForChat(null)).section, "");
    await store.updatePreferenceSettings(null, { enabled: true });
    assert.equal((await store.selectPreferencesForTask(pushTask)).ids.length, 1);
  });

  it("a small budget is never exceeded; zero injects nothing", async () => {
    for (let i = 0; i < 10; i++) await store.addUserPreference(null, { text: distinct(i), category: "general" });
    await store.updatePreferenceSettings(null, { tokenBudget: 40 });
    const sel = await store.selectPreferencesForTask(resultTask);
    assert.ok(sel.tokens <= 40, String(sel.tokens));
    await store.updatePreferenceSettings(null, { tokenBudget: 0 });
    assert.equal((await store.selectPreferencesForTask(resultTask)).section, "");
  });

  it("recordPreferenceInjection stores tokens + ids on the task", async () => {
    await store.addUserPreference(null, { text: "Keep the final summary under 5 bullets.", category: "summary" });
    await prisma.task.create({ data: { id: "t1", title: "x", description: "y" } });
    const sel = await store.selectPreferencesForTask(pushTask);
    await store.recordPreferenceInjection("t1", sel);
    const t = await prisma.task.findUnique({ where: { id: "t1" } });
    assert.equal(t.preferenceTokens, sel.tokens);
    assert.deepEqual(JSON.parse(t.preferenceIds), sel.ids);
    await prisma.task.deleteMany({});
  });
});

describe("consolidation", () => {
  it("a newer conflicting preference replaces the older one", async () => {
    const a = await store.addUserPreference(null, { text: "Keep summaries short.", category: "summary" });
    assert.ok(a.ok);
    const b = await store.addUserPreference(null, { text: "Write detailed summaries with full context.", category: "summary" });
    assert.ok(b.ok);
    assert.deepEqual(b.value.replaced, [a.value.preference.id]);
    const profile = await store.getPreferenceProfile(null);
    assert.ok(profile.ok);
    assert.deepEqual(profile.value.preferences.map((p) => p.text), ["Write detailed summaries with full context."]);
  });

  it("the profile never exceeds the hard cap", async () => {
    for (let i = 0; i < 20; i++) {
      await store.savePreferences("local", [{ text: distinct(i), category: "general" }], { source: "auto" });
    }
    assert.equal(await prisma.memory.count({ where: { scope: "user", scopeKey: "local" } }), 15);
  });

  it("profiles are per user, and one user can't edit another's preference", async () => {
    const mine = await store.addUserPreference("u1", { text: "No emoji in PR titles.", category: "pr" });
    assert.ok(mine.ok);
    assert.equal((await store.selectPreferencesForTask({ ...pushTask, ownerUserId: "u2" })).ids.length, 0);
    assert.equal((await store.selectPreferencesForTask({ ...pushTask, ownerUserId: "u1" })).ids.length, 1);
    const other = await store.deleteUserPreference("u2", mine.value.preference.id);
    assert.equal(other.ok, false);
  });

  it("validates text and category", async () => {
    assert.equal((await store.addUserPreference(null, { text: "x".repeat(200) })).ok, false);
    assert.equal((await store.addUserPreference(null, { text: "Keep it short.", category: "nope" })).ok, false);
    assert.equal((await store.updatePreferenceSettings(null, { tokenBudget: 5000 })).ok, false);
  });
});

describe("MCP tools", () => {
  it("list / add / update / delete and the toggle, as the context's user", async () => {
    const added = await call("add_user_preference", { text: "Always keep summaries short." }, { createdByUserId: "u1" });
    assert.equal(added.isError, false, added.text);
    assert.equal(added.data.preference.category, "summary");
    const listed = await call("list_user_preferences", {}, { createdByUserId: "u1" });
    assert.equal(listed.data.preferences.length, 1);
    assert.equal((await call("list_user_preferences", {})).data.preferences.length, 0, "MCP tokens use the local profile");
    const id = added.data.preference.id;
    const upd = await call("update_user_preference", { id, text: "Keep summaries to three bullets." }, { createdByUserId: "u1" });
    assert.equal(upd.data.preference.text, "Keep summaries to three bullets.");
    const off = await call("update_user_preference", { enabled: false }, { createdByUserId: "u1" });
    assert.equal(off.data.enabled, false);
    const del = await call("delete_user_preference", { id }, { createdByUserId: "u1" });
    assert.equal(del.data.deleted, true);
  });
});

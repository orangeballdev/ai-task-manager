// Pure half of the platform assistant (src/lib/assistant.ts): create_tasks fan-out,
// the confirmation policy, action summaries and history helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import {
  CHAT_CONFIRMATION,
  CHAT_EXCLUDED_TOOLS,
  CREATE_TASKS_META,
  MAX_BULK_TASKS,
  appendUserContent,
  isChatTool,
  conversationOwnerFilter,
  decisionNote,
  expandCreateTasks,
  needsConfirmation,
  repairHistory,
  resolveRepositories,
  summarizeAction,
  titleFromMessage,
  transcriptForDisplay,
} from "../assistant";

const SAVED = [
  { url: "git@github.com:acme/api.git", alias: "api" },
  { url: "https://github.com/acme/web.git", alias: "web" },
  { url: "https://gitlab.com/acme/infra.git", alias: "Infra" },
];

test("'all' fans a template out to one task per saved repository", () => {
  const r = expandCreateTasks(
    { template: { title: "Rename CLAUDE.md to AGENTS.md", description: "In {repo} ({repoUrl}), rename CLAUDE.md to AGENTS.md." }, repositories: "all" },
    SAVED,
  );
  assert.ok(r.ok);
  assert.equal(r.fanOut, true);
  assert.equal(r.tasks.length, 3);
  assert.deepEqual(r.tasks.map((t) => t.repos), [[SAVED[0].url], [SAVED[1].url], [SAVED[2].url]]);
  // Title without {repo} gets the repo name appended so tasks are distinguishable.
  assert.deepEqual(r.tasks.map((t) => t.title), [
    "Rename CLAUDE.md to AGENTS.md (api)",
    "Rename CLAUDE.md to AGENTS.md (web)",
    "Rename CLAUDE.md to AGENTS.md (Infra)",
  ]);
  assert.equal(r.tasks[1].description, "In web (https://github.com/acme/web.git), rename CLAUDE.md to AGENTS.md.");
});

test("['all'] means all too, and a {repo} title placeholder is filled instead of suffixed", () => {
  const r = expandCreateTasks({ template: { title: "{repo}: bump deps", description: "Bump deps" }, repositories: ["all"] }, SAVED);
  assert.ok(r.ok);
  assert.deepEqual(r.tasks.map((t) => t.title), ["api: bump deps", "web: bump deps", "Infra: bump deps"]);
});

test("repositories resolve by alias (any case) and by either URL form; duplicates drop", () => {
  const r = resolveRepositories(["infra", "https://github.com/acme/api", "git@github.com:acme/api.git"], SAVED);
  assert.ok(r.ok);
  assert.deepEqual(r.repos.map((x) => x.alias), ["Infra", "api"]);
  assert.equal(r.repos[1].url, SAVED[0].url); // the saved URL is used, not the caller's form
});

test("an unsaved Git URL is used as given; an unknown name is an error naming the saved repos", () => {
  const ok = resolveRepositories(["https://github.com/other/thing.git"], SAVED);
  assert.ok(ok.ok);
  assert.deepEqual(ok.repos, [{ url: "https://github.com/other/thing.git", alias: "thing" }]);

  const bad = resolveRepositories(["api", "mobile"], SAVED);
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.message : "", /Unknown repository: mobile\. Saved repositories: api, web, Infra/);
});

const RECENT = [
  { url: "git@github.com:joe/whosfreewhen-app.git", alias: "whosfreewhen-app" },
  { url: "https://github.com/acme/api", alias: "api-old-name" }, // same repo as a saved one
];

test("names and URLs resolve against recently used unsaved repos after the saved ones", () => {
  const r = resolveRepositories(["WhosFreeWhen-App", "api"], SAVED, RECENT);
  assert.ok(r.ok);
  assert.deepEqual(r.repos, [
    { url: "git@github.com:joe/whosfreewhen-app.git", alias: "whosfreewhen-app" },
    { url: SAVED[0].url, alias: "api" },
  ]);
  // A recent repo's other URL form maps to its recorded URL and name.
  const byUrl = resolveRepositories(["https://github.com/joe/whosfreewhen-app"], SAVED, RECENT);
  assert.ok(byUrl.ok);
  assert.deepEqual(byUrl.repos, [RECENT[0]]);
  // Saved wins when both lists know the URL.
  const both = resolveRepositories(["https://github.com/acme/api"], SAVED, RECENT);
  assert.ok(both.ok);
  assert.equal(both.repos[0].alias, "api");
});

test("an unknown name lists the recent repos too; 'all' never includes them", () => {
  const bad = resolveRepositories(["mobile"], SAVED, RECENT);
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.message : "", /Recently used \(unsaved\): whosfreewhen-app, api-old-name/);

  const all = expandCreateTasks({ template: { description: "x" }, repositories: "all" }, SAVED, RECENT);
  assert.ok(all.ok);
  assert.equal(all.tasks.length, SAVED.length);
  assert.equal(resolveRepositories("all", [], RECENT).ok, false);
});

test("create_tasks fans a template out over a recently used unsaved repo by name", () => {
  const r = expandCreateTasks({ template: { title: "{repo}: fix login", description: "Fix login in {repo}" }, repositories: ["whosfreewhen-app"] }, SAVED, RECENT);
  assert.ok(r.ok);
  assert.deepEqual(r.tasks, [{ title: "whosfreewhen-app: fix login", description: "Fix login in whosfreewhen-app", repos: [RECENT[0].url] }]);
});

test("'all' with no saved repositories is an error", () => {
  const r = resolveRepositories("all", []);
  assert.equal(r.ok, false);
});

test("exactly one of tasks/template, and repositories only with template", () => {
  assert.equal(expandCreateTasks({}, SAVED).ok, false);
  assert.equal(expandCreateTasks({ tasks: [{ description: "a" }], template: { description: "b" } }, SAVED).ok, false);
  assert.equal(expandCreateTasks({ tasks: [{ description: "a" }], repositories: "all" }, SAVED).ok, false);
  assert.equal(expandCreateTasks({ template: { description: "a", repos: ["x"] }, repositories: "all" }, SAVED).ok, false);
});

test("explicit task lists pass through; every task needs a description", () => {
  const r = expandCreateTasks({ tasks: [{ description: "one", repos: [SAVED[0].url] }, { description: "two", outputType: "result" }] }, SAVED);
  assert.ok(r.ok);
  assert.equal(r.fanOut, false);
  assert.equal(r.tasks.length, 2);
  const bad = expandCreateTasks({ tasks: [{ description: "one" }, { title: "no description" }] }, SAVED);
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.message : "", /Task 2 has no description/);
});

test("a template without repositories is a single task", () => {
  const r = expandCreateTasks({ template: { description: "Write a report", outputType: "file" } }, SAVED);
  assert.ok(r.ok);
  assert.deepEqual(r.tasks, [{ description: "Write a report", outputType: "file" }]);
});

test("bulk creation is capped", () => {
  const many = Array.from({ length: MAX_BULK_TASKS + 1 }, (_, i) => ({ description: `t${i}` }));
  const r = expandCreateTasks({ tasks: many }, SAVED);
  assert.equal(r.ok, false);
});

const read = (name: string) => ({ name, access: "read" as const });
const write = (name: string, destructive = false) => ({ name, access: "write" as const, annotations: { destructiveHint: destructive } });

test("confirmation: bulk, destructive and shared-settings writes only", () => {
  assert.equal(needsConfirmation(CREATE_TASKS_META, {}, 1), false);
  assert.equal(needsConfirmation(CREATE_TASKS_META, {}, 2), true);
  assert.equal(needsConfirmation(write("cancel_task", true), { id: "t1" }), true);
  assert.equal(needsConfirmation(write("delete_task", true), { id: "t1" }), true);
  assert.equal(needsConfirmation(write("update_task"), { id: "t1", priority: "high" }), false);
  assert.equal(needsConfirmation(write("update_task"), { ids: ["t1"] }), false);
  assert.equal(needsConfirmation(write("update_task"), { ids: ["t1", "t2"] }), true);
  assert.equal(needsConfirmation(write("start_task"), { id: "t1" }), false);
  assert.equal(needsConfirmation(write("send_task_message"), { id: "t1", message: "hi" }), false);
  assert.equal(needsConfirmation(write("review_task"), { id: "t1", decision: "approve" }), false);
  assert.equal(needsConfirmation(write("delete_file", true), { path: "a" }), true);
  // Saved-repository settings apply to every future task: always asked.
  assert.equal(needsConfirmation(write("update_repository"), { url: "x", defaultGitMode: "target" }), true);
  assert.equal(needsConfirmation(write("add_repository"), { url: "x" }), true);
  assert.equal(needsConfirmation(write("remove_repository", true), { url: "x" }), true);
  // Provider connection settings apply to every later task on it: always asked.
  assert.equal(needsConfirmation(write("update_provider"), { id: "p1", defaultModel: "claude-opus-5-6" }), true);
  // Reads never wait, even ones not named anywhere.
  for (const name of ["list_files", "search_files", "get_task_logs", "some_future_read"]) {
    assert.equal(needsConfirmation(read(name), {}), false, name);
  }
  // A write tool nobody classified yet waits for the user (safe by default).
  assert.equal(needsConfirmation(write("some_future_write"), {}), true);
});

test("the chat policy only names real decisions", () => {
  assert.equal(isChatTool("create_task"), false, "create_task is wrapped by create_tasks");
  assert.equal(isChatTool("list_files"), true);
  for (const reason of Object.values(CHAT_EXCLUDED_TOOLS)) assert.ok(reason.length > 20);
  // Every destructive tool the chat knows of asks first.
  for (const name of ["cancel_task", "delete_task", "delete_file", "remove_repository", "delete_team", "remove_team_member", "delete_skill", "remove_skill_file", "grant_agent_secret", "revoke_agent_secret", "create_agent", "update_agent", "propose_memory_note"]) {
    assert.equal(CHAT_CONFIRMATION[name], true, name);
  }
});

test("summaries list every affected item", () => {
  const s = summarizeAction("create_tasks", {}, [
    { title: "Rename (api)", description: "x", repos: [SAVED[0].url] },
    { description: "y", repos: [{ url: SAVED[1].url }], autoStart: true },
  ]);
  assert.equal(s.title, "Create 2 tasks and queue them to run");
  assert.deepEqual(s.lines, ["Rename (api): api", "y: web"]);
  assert.equal(s.count, 2);
  assert.equal(s.destructive, false);

  const c = summarizeAction("cancel_task", { id: "t9", reason: "wrong repo" });
  assert.equal(c.destructive, true);
  assert.deepEqual(c.lines, ["Task t9 (reason: wrong repo)"]);

  const u = summarizeAction("update_task", { ids: ["a", "b"], priority: "high" });
  assert.equal(u.title, "Edit 2 tasks: priority");

  const r = summarizeAction("update_repository", { url: "git@github.com:acme/logs-saas.git", defaultGitMode: "target", defaultTargetBranch: "develop", defaultLabels: null });
  assert.equal(r.title, "Change saved repository settings: logs-saas");
  assert.deepEqual(r.lines, [
    "defaultGitMode → target",
    "defaultTargetBranch → develop",
    "defaultLabels → cleared (system default)",
    "Applies to every future task for this repository.",
  ]);
  assert.equal(r.destructive, false);

  const p = summarizeAction("update_provider", { id: "prov1", defaultModel: "claude-opus-5-6", usageCapPercent: null });
  assert.equal(p.title, "Change AI provider settings: prov1");
  assert.deepEqual(p.lines, [
    "defaultModel → claude-opus-5-6",
    "usageCapPercent → no cap",
    "Applies to every later task that runs on this connection.",
  ]);
  assert.equal(p.destructive, false);
  assert.equal(summarizeAction("update_provider", { id: "prov1", defaultModel: null }).lines[0], "defaultModel → the provider's default");

  // Any other tool: its MCP title, what it acts on, and its arguments.
  const d = summarizeAction("delete_file", { path: "Task outputs/old", recursive: true }, undefined, {
    name: "delete_file",
    title: "Delete a file or folder",
    access: "write",
    annotations: { destructiveHint: true },
  });
  assert.equal(d.title, "Delete a file or folder: Task outputs/old");
  assert.deepEqual(d.lines, ["path: Task outputs/old", "recursive: true"]);
  assert.equal(d.destructive, true);
});

test("appendUserContent merges into a trailing user message and never edits earlier blocks", () => {
  const h: Anthropic.MessageParam[] = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }];
  const a = appendUserContent(h, [{ type: "text", text: "next" }]);
  assert.equal(a.length, 3);
  assert.equal(h.length, 2); // input untouched
  const b = appendUserContent(a, [{ type: "text", text: "more" }]);
  assert.equal(b.length, 3);
  assert.deepEqual(b[2].content, [{ type: "text", text: "next" }, { type: "text", text: "more" }]);
  const c = appendUserContent([{ role: "user", content: "plain" }], [{ type: "text", text: "x" }]);
  assert.deepEqual(c[0].content, [{ type: "text", text: "plain" }, { type: "text", text: "x" }]);
});

test("repairHistory drops a trailing assistant tool_use without results", () => {
  const h: Anthropic.MessageParam[] = [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "list_tasks", input: {} }] },
  ];
  assert.equal(repairHistory(h).length, 1);
  const done: Anthropic.MessageParam[] = [...h, { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "[]" }] }];
  assert.equal(repairHistory(done).length, 3);
});

test("transcriptForDisplay keeps text and tool calls (with a result summary), hides raw tool results and thinking", () => {
  const h: Anthropic.MessageParam[] = [
    { role: "user", content: "rename claude.md everywhere" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "Looking up your repositories." },
        { type: "tool_use", id: "tu1", name: "list_repositories", input: {} },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "{}" }] },
    { role: "assistant", content: [{ type: "text", text: "Ready for approval." }] },
    { role: "user", content: [{ type: "text", text: decisionNote("a1", { title: "Create 2 tasks", lines: [], destructive: false, count: 2 }, "reject") }] },
  ];
  const t = transcriptForDisplay(h);
  assert.deepEqual(t.map((m) => m.role), ["user", "assistant", "assistant", "user"]);
  assert.deepEqual(t[1].toolCalls, [{ id: "tu1", name: "list_repositories", input: {}, result: { isError: false, tasks: [] } }]);
  assert.equal(t[3].system, true);
});

test("titles and owner filter", () => {
  assert.equal(titleFromMessage("  rename   claude.md\n to agents.md "), "rename claude.md to agents.md");
  assert.equal(titleFromMessage("x".repeat(100)).length, 58);
  assert.deepEqual(conversationOwnerFilter("u1"), { createdByUserId: "u1" });
  assert.deepEqual(conversationOwnerFilter(null), { createdByUserId: null });
});

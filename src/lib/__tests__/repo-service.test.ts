// Saved-repository management through all three entry points that share
// src/lib/repo-service.ts — the public /api/v1/repos route (API-key auth), the MCP
// repository tools (through the real JSON-RPC dispatcher) and the internal /api/repos
// route — against a throwaway database.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-repo-service-");

type V1 = typeof import("../../app/api/v1/repos/route");
type Internal = typeof import("../../app/api/repos/route");
type Service = typeof import("../repo-service");
let v1: V1;
let internal: Internal;
let service: Service;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let NextRequestCtor: typeof import("next/server").NextRequest;
let apiKey: string;
let config: McpServerConfig<unknown>;
let nextId = 1;

function req(url: string, method = "GET", body?: unknown, key: string | null = apiKey) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key) headers.authorization = `Bearer ${key}`;
  return new NextRequestCtor(`http://localhost${url}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function call(name: string, args: Record<string, unknown>, access: "read" | "write" = "write") {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access, ctx: {} },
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
  NextRequestCtor = (await import("next/server")).NextRequest;
  v1 = await import("../../app/api/v1/repos/route");
  internal = await import("../../app/api/repos/route");
  service = await import("../repo-service");
  prisma = (await import("../db")).prisma;
  const { generateApiKey } = await import("../api-keys");
  const key = generateApiKey();
  apiKey = key.key;
  await prisma.apiKey.create({ data: { name: "test", keyHash: key.keyHash, keyPrefix: key.keyPrefix } });
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.setting.deleteMany({ where: { key: "saved_repo_presets" } });
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("repo-service", () => {
  it("adds a repo with a derived alias and returns every setting key", async () => {
    const r = await service.addRepository({ url: "https://github.com/acme/api.git", defaultPriority: "high" });
    assert.ok(r.ok);
    assert.equal(r.value.alias, "api");
    assert.equal(r.value.defaultPriority, "high");
    assert.equal(r.value.defaultBranch, null);
    assert.equal(r.value.maxConcurrentTasks, null);
    const { REPO_SETTING_KEYS } = await import("../repos");
    for (const key of REPO_SETTING_KEYS) assert.ok(key in r.value, key);
  });

  it("gives a new repo the seeded default Coder team unless the caller chose otherwise", async () => {
    const coder = await prisma.team.findUnique({ where: { id: "default_coder_team" }, include: { members: true } });
    assert.ok(coder, "fresh installs seed a Coder team");
    assert.equal(coder.isDefault, true);
    assert.deepEqual(coder.members.map((m: { name: string }) => m.name), ["Coder"]);

    const plain = await service.addRepository({ url: "https://github.com/acme/plain.git" });
    assert.ok(plain.ok);
    assert.equal(plain.value.defaultTeamId, "default_coder_team");

    const optedOut = await service.addRepository({ url: "https://github.com/acme/solo.git", defaultTeamId: null });
    assert.ok(optedOut.ok);
    assert.equal(optedOut.value.defaultTeamId, null);

    const video = await service.addRepository({ url: "https://github.com/acme/clips.git", defaultWorkload: "video" });
    assert.ok(video.ok);
    assert.equal(video.value.defaultTeamId, null, "the coding team isn't applied to another workload");
  });

  it("rejects the same repo in SSH vs HTTPS form as a duplicate", async () => {
    assert.ok((await service.addRepository({ url: "https://github.com/acme/api.git" })).ok);
    const dup = await service.addRepository({ url: "git@github.com:acme/api.git" });
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.status, 409);
      assert.equal(dup.code, "repo_exists");
    }
    const exact = await service.addRepository({ url: "https://github.com/acme/api.git" });
    assert.equal(exact.ok, false);
  });

  it("validates values instead of silently dropping them", async () => {
    for (const body of [
      {},
      { url: "x", defaultPriority: "asap" },
      { url: "x", defaultGitMode: "yolo" },
      { url: "x", defaultGitMode: "target" },
      { url: "x", maxConcurrentTasks: 0 },
      { url: "x", defaultCostBudget: -1 },
      { url: "x", defaultLabels: "bug" },
      { url: "x", defaultUseSmartProvider: "yes" },
    ]) {
      const r = await service.addRepository(body);
      assert.equal(r.ok, false, JSON.stringify(body));
      if (!r.ok) assert.equal(r.status, 400);
    }
  });

  it("updates only the keys given, null clears, and matches the other URL form", async () => {
    await service.addRepository({
      url: "https://github.com/acme/web.git",
      alias: "web",
      defaultBranch: "develop",
      defaultModel: "claude-opus-5-5",
      maxConcurrentTasks: 2,
    });
    const r = await service.updateRepository({ url: "git@github.com:acme/web.git", defaultModel: null, defaultPriority: "urgent" });
    assert.ok(r.ok);
    assert.equal(r.value.url, "https://github.com/acme/web.git");
    assert.equal(r.value.alias, "web");
    assert.equal(r.value.defaultBranch, "develop");
    assert.equal(r.value.maxConcurrentTasks, 2);
    assert.equal(r.value.defaultModel, null);
    assert.equal(r.value.defaultPriority, "urgent");
  });

  it("renames with newUrl, and refuses a newUrl another saved repo uses", async () => {
    await service.addRepository({ url: "https://github.com/acme/a.git" });
    await service.addRepository({ url: "https://github.com/acme/b.git" });
    const renamed = await service.updateRepository({ url: "https://github.com/acme/a.git", newUrl: "https://github.com/acme/a2.git" });
    assert.ok(renamed.ok);
    assert.equal(renamed.value.url, "https://github.com/acme/a2.git");
    // alias was derived and isn't touched by the rename unless asked
    assert.equal(renamed.value.alias, "a");

    const clash = await service.updateRepository({ url: "https://github.com/acme/a2.git", newUrl: "git@github.com:acme/b.git" });
    assert.equal(clash.ok, false);
    if (!clash.ok) assert.equal(clash.status, 409);
    const list = await service.listRepositories();
    assert.deepEqual(list.map((r) => r.url).sort(), ["https://github.com/acme/a2.git", "https://github.com/acme/b.git"]);
  });

  it("404s on updating or removing an unknown repo, and removes a saved one", async () => {
    const up = await service.updateRepository({ url: "https://github.com/acme/none.git", alias: "x" });
    assert.equal(up.ok, false);
    if (!up.ok) assert.equal(up.status, 404);
    assert.equal((await service.listRepositories()).length, 0, "update never creates");

    await service.addRepository({ url: "https://github.com/acme/api.git" });
    const rm = await service.removeRepository({ url: "git@github.com:acme/api.git" });
    assert.ok(rm.ok);
    assert.equal((await service.listRepositories()).length, 0);
    const again = await service.removeRepository({ url: "https://github.com/acme/api.git" });
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.status, 404);
  });
});

describe("/api/v1/repos", () => {
  it("requires an API key", async () => {
    for (const [method, handler] of [["GET", v1.GET], ["POST", v1.POST], ["PATCH", v1.PATCH], ["DELETE", v1.DELETE]] as const) {
      const body = method === "GET" ? undefined : { url: "https://github.com/acme/api.git" };
      const missing = await handler(req("/api/v1/repos", method, body, null));
      assert.equal(missing.status, 401, method);
      assert.equal((await missing.json()).error.code, "missing_api_key");
      const bad = await handler(req("/api/v1/repos", method, body, "tm_live_nope"));
      assert.equal(bad.status, 401, method);
      assert.equal((await bad.json()).error.code, "invalid_api_key");
    }
    assert.equal((await service.listRepositories()).length, 0);
  });

  it("creates (201), lists, updates and deletes", async () => {
    const created = await v1.POST(req("/api/v1/repos", "POST", { url: "https://github.com/acme/api.git", defaultLabels: ["Backend"] }));
    assert.equal(created.status, 201);
    const body = await created.json();
    assert.equal(body.data.alias, "api");
    assert.deepEqual(body.data.defaultLabels, ["backend"]);

    const list = await (await v1.GET(req("/api/v1/repos"))).json();
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].defaultBranch, null);

    const patched = await v1.PATCH(req("/api/v1/repos", "PATCH", { url: "https://github.com/acme/api.git", defaultLabels: null, maxConcurrentTasks: 1 }));
    assert.equal(patched.status, 200);
    const p = (await patched.json()).data;
    assert.equal(p.defaultLabels, null);
    assert.equal(p.maxConcurrentTasks, 1);

    const del = await v1.DELETE(req("/api/v1/repos?url=" + encodeURIComponent("git@github.com:acme/api.git"), "DELETE"));
    assert.equal(del.status, 200);
    assert.equal((await del.json()).data.url, "https://github.com/acme/api.git");
    assert.equal((await service.listRepositories()).length, 0);
  });

  it("uses the error envelope: 409 duplicate, 400 validation, 404 unknown", async () => {
    await v1.POST(req("/api/v1/repos", "POST", { url: "https://github.com/acme/api.git" }));
    const dup = await v1.POST(req("/api/v1/repos", "POST", { url: "git@github.com:acme/api.git" }));
    assert.equal(dup.status, 409);
    const dupBody = await dup.json();
    assert.equal(dupBody.error.code, "repo_exists");
    assert.match(dupBody.error.message, /PATCH/);

    const invalid = await v1.POST(req("/api/v1/repos", "POST", { url: "https://github.com/acme/b.git", defaultEffort: "huge" }));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "invalid_request");

    const missing = await v1.PATCH(req("/api/v1/repos", "PATCH", { url: "https://github.com/acme/none.git" }));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "repo_not_found");
    const missingDel = await v1.DELETE(req("/api/v1/repos", "DELETE", { url: "https://github.com/acme/none.git" }));
    assert.equal(missingDel.status, 404);
  });
});

describe("MCP repository tools", () => {
  it("are registered, with remove_repository marked destructive", async () => {
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "tools/list" }, config, { access: "write", ctx: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools = (res as any).result.tools as { name: string; annotations?: { destructiveHint?: boolean } }[];
    for (const n of ["list_repositories", "add_repository", "update_repository", "remove_repository"]) {
      assert.ok(tools.some((t) => t.name === n), n);
    }
    assert.equal(tools.find((t) => t.name === "remove_repository")?.annotations?.destructiveHint, true);
    const readOnly = await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "tools/list" }, config, { access: "read", ctx: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readNames = (readOnly as any).result.tools.map((t: { name: string }) => t.name);
    assert.ok(readNames.includes("list_repositories"));
    assert.ok(!readNames.includes("add_repository"));
  });

  it("accepts every setting list_repositories returns in its input schema", async () => {
    const { MCP_TOOLS } = await import("../mcp/tools");
    const { REPO_SETTING_KEYS } = await import("../repos");
    for (const name of ["add_repository", "update_repository"]) {
      const props = Object.keys(MCP_TOOLS.find((t) => t.name === name)!.inputSchema.properties ?? {});
      for (const key of REPO_SETTING_KEYS) assert.ok(props.includes(key), `${name}.${key}`);
    }
  });

  it("adds, refuses duplicates (pointing at update_repository), updates and removes", async () => {
    const added = await call("add_repository", { url: "git@github.com:acme/api.git", defaultGitMode: "pr" });
    assert.equal(added.isError, false, added.text);
    assert.equal(added.data.repository.alias, "api");

    const dup = await call("add_repository", { url: "https://github.com/acme/api" });
    assert.equal(dup.isError, true);
    assert.match(dup.text, /update_repository/);

    const updated = await call("update_repository", { url: "https://github.com/acme/api.git", defaultGitMode: null, alias: "backend" });
    assert.equal(updated.isError, false, updated.text);
    assert.equal(updated.data.repository.defaultGitMode, null);
    assert.equal(updated.data.repository.alias, "backend");

    const listed = await call("list_repositories", {}, "read");
    assert.equal(listed.data.repositories.length, 1);
    assert.equal(listed.data.repositories[0].alias, "backend");

    const unknown = await call("update_repository", { url: "https://github.com/acme/none.git" });
    assert.equal(unknown.isError, true);

    const denied = await call("remove_repository", { url: "git@github.com:acme/api.git" }, "read");
    assert.equal(denied.isError, true);
    const removed = await call("remove_repository", { url: "git@github.com:acme/api.git" });
    assert.equal(removed.isError, false, removed.text);
    assert.equal((await service.listRepositories()).length, 0);
  });
});

describe("recently used unsaved repositories", () => {
  beforeEach(async () => {
    await prisma.task.deleteMany({});
  });

  async function taskOn(url: string, alias: string, createdAt: Date, branch: string | null = null) {
    await prisma.task.create({
      data: { title: `t ${alias}`, description: "d", createdAt, repos: { create: [{ url, alias, branch }] } },
    });
  }

  it("list_repositories returns them separately, deduped by normalised URL, newest first, without defaults", async () => {
    const now = Date.now();
    const ago = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000);
    await service.addRepository({ url: "https://github.com/acme/api.git" });
    await taskOn("git@github.com:acme/api.git", "api", ago(1)); // saved, other URL form → not recent
    await taskOn("https://github.com/joe/whosfreewhen-app.git", "whosfreewhen-app", ago(5), "main");
    await taskOn("git@github.com:joe/whosfreewhen-app.git", "whosfreewhen-app", ago(2), "feature/x"); // same repo, newer
    await taskOn("https://github.com/joe/blog", "blog", ago(3));
    await taskOn("https://github.com/joe/ancient.git", "ancient", ago(400)); // too old

    const listed = await call("list_repositories", {}, "read");
    assert.equal(listed.isError, false, listed.text);
    assert.deepEqual(listed.data.repositories.map((r: { alias: string }) => r.alias), ["api"]);
    assert.ok(!("saved" in listed.data.repositories[0]), "saved repos keep their shape");
    const recent = listed.data.recentRepositories;
    assert.deepEqual(recent.map((r: { alias: string }) => r.alias), ["whosfreewhen-app", "blog"]);
    assert.equal(recent[0].saved, false);
    assert.equal(recent[0].url, "git@github.com:joe/whosfreewhen-app.git");
    assert.equal(recent[0].lastBranch, "feature/x");
    assert.equal(recent[0].recentTaskCount, 2);
    assert.equal(recent[0].lastUsedAt, ago(2).toISOString());
    assert.equal(recent[1].lastBranch, null);
    assert.ok(!("defaultBranch" in recent[0]), "no faked defaults");

    const savedOnly = await call("list_repositories", { includeRecent: false }, "read");
    assert.equal(savedOnly.data.recentRepositories, undefined);
  });

  it("caps the list at the most recent ones", async () => {
    for (let i = 0; i < 25; i++) await taskOn(`https://github.com/joe/r${i}.git`, `r${i}`, new Date(Date.now() - i * 60_000));
    const recent = await service.listRecentRepositories({ savedUrls: [] });
    assert.equal(recent.length, 20);
    assert.equal(recent[0].alias, "r0");
    assert.equal(recent[19].alias, "r19");
    assert.equal((await service.listRecentRepositories({ savedUrls: [], limit: 3 })).length, 3);
  });
});

describe("internal /api/repos", () => {
  it("shares the service: 409 on duplicates, 404 when updating an unknown repo", async () => {
    const ok = await internal.POST(req("/api/repos", "POST", { url: "https://github.com/acme/api.git" }, null));
    assert.equal(ok.status, 200);
    const dup = await internal.POST(req("/api/repos", "POST", { url: "git@github.com:acme/api.git" }, null));
    assert.equal(dup.status, 409);
    assert.equal(typeof (await dup.json()).error, "string");
    const missing = await internal.PATCH(req("/api/repos", "PATCH", { url: "https://github.com/acme/none.git", alias: "x" }, null));
    assert.equal(missing.status, 404);
    const del = await internal.DELETE(req("/api/repos", "DELETE", { url: "https://github.com/acme/api.git" }, null));
    assert.equal(del.status, 200);
    assert.equal((await service.listRepositories()).length, 0);
  });
});

// MCP skill tools through the real JSON-RPC dispatcher and a throwaway database:
// access levels, CRUD, duplicate names and the read-only rule for Git-sourced skills.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-mcp-skills-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>, access: "read" | "write" = "write") {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access, ctx: {} },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text = result.content?.[0]?.text;
  return { isError: Boolean(result.isError) || "code" in result, data: result.structuredContent ?? (text ? safeJson(text) : result), raw: result };
}
function safeJson(text: string) {
  try { return JSON.parse(text); } catch { return text; }
}

before(async () => {
  const { SKILL_TOOLS } = await import("../mcp/skill-tools");
  config = { tools: SKILL_TOOLS, instructions: "test" };
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("MCP skill tools", () => {
  it("are registered in the server's tool list", async () => {
    const { MCP_TOOLS } = await import("../mcp/tools");
    const names = MCP_TOOLS.map((t) => t.name);
    for (const n of ["list_skills", "get_skill", "create_skill", "update_skill", "delete_skill", "get_skill_file", "add_skill_file", "remove_skill_file"]) assert.ok(names.includes(n), n);
    assert.equal(new Set(names).size, names.length, "no duplicate tool names");
  });

  it("hides write tools from read-only tokens", async () => {
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "tools/list" }, config, { access: "read", ctx: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const names = (res as any).result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(names.sort(), ["get_skill", "get_skill_file", "list_skills"]);
    const denied = await call("create_skill", { name: "x" }, "read");
    assert.equal(denied.isError, true);
    assert.equal(await prisma.skill.count(), 0);
  });

  it("creates, lists, gets, updates and deletes a manual skill", async () => {
    const created = await call("create_skill", { name: "pdf-forms", description: "Fill PDFs", content: "Use pdftk." });
    assert.equal(created.isError, false, JSON.stringify(created.raw));
    assert.equal(created.data.skill.source, "manual");
    const id = created.data.skill.id;

    const list = await call("list_skills", { query: "pdf" }, "read");
    assert.equal(list.data.count, 1);
    assert.equal(list.data.skills[0].name, "pdf-forms");

    const got = await call("get_skill", { id: "pdf-forms" }, "read");
    assert.equal(got.data.content, "Use pdftk.");

    const updated = await call("update_skill", { id, content: "Use qpdf." });
    assert.equal(updated.data.skill.content, "Use qpdf.");
    assert.equal(updated.data.skill.description, "Fill PDFs");

    const deleted = await call("delete_skill", { id: "pdf-forms" });
    assert.deepEqual([deleted.data.deleted, deleted.data.name], [true, "pdf-forms"]);
    const missing = await call("get_skill", { id }, "read");
    assert.equal(missing.isError, true);
  });

  it("reports duplicate names and bad input as tool errors", async () => {
    await call("create_skill", { name: "dup" });
    const dup = await call("create_skill", { name: "dup" });
    assert.equal(dup.isError, true);
    assert.match(JSON.stringify(dup.raw), /already exists/);
    const bad = await call("list_skills", { source: "svn" }, "read");
    assert.equal(bad.isError, true);
  });

  it("refuses to update or delete Git-sourced skills", async () => {
    const repo = await prisma.skillRepo.create({ data: { url: "https://github.com/acme/skills.git" } });
    await prisma.skill.create({
      data: { name: "synced", content: "orig", source: "git", repoId: repo.id, repoUrl: repo.url, repoPath: "skills/synced/SKILL.md", commitSha: "abc" },
    });
    const update = await call("update_skill", { id: "synced", content: "changed" });
    assert.equal(update.isError, true);
    assert.match(JSON.stringify(update.raw), /read-only/);
    const del = await call("delete_skill", { id: "synced" });
    assert.equal(del.isError, true);
    const row = await prisma.skill.findUnique({ where: { name: "synced" } });
    assert.equal(row.content, "orig");

    const listed = await call("list_skills", { source: "git" }, "read");
    assert.deepEqual(
      listed.data.skills.map((s: { name: string; readOnly: boolean; repoUrl: string; commitSha: string }) => [s.name, s.readOnly, s.repoUrl, s.commitSha]),
      [["synced", true, "https://github.com/acme/skills.git", "abc"]],
    );
  });
});

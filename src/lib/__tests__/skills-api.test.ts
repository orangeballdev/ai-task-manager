// /api/skills* and /api/skill-repos* route handlers against a real throwaway database:
// CRUD, 409 on duplicate names, 403 for Git-sourced (read-only) skills, filters.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-skills-api-");

type Collection = typeof import("../../app/api/skills/route");
type Item = typeof import("../../app/api/skills/[id]/route");
type Repos = typeof import("../../app/api/skill-repos/route");
type RepoItem = typeof import("../../app/api/skill-repos/[id]/route");
let collection: Collection;
let item: Item;
let repos: Repos;
let repoItem: RepoItem;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let NextRequestCtor: typeof import("next/server").NextRequest;

function req(url: string, method = "GET", body?: unknown) {
  return new NextRequestCtor(`http://localhost${url}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

before(async () => {
  NextRequestCtor = (await import("next/server")).NextRequest;
  collection = await import("../../app/api/skills/route");
  item = await import("../../app/api/skills/[id]/route");
  repos = await import("../../app/api/skill-repos/route");
  repoItem = await import("../../app/api/skill-repos/[id]/route");
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("manual skills CRUD", () => {
  let id: string;

  it("creates a skill (201) and lists it", async () => {
    const res = await collection.POST(req("/api/skills", "POST", { name: "pdf-forms", description: "Fill PDFs", content: "Use pdftk." }));
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.name, "pdf-forms");
    assert.equal(body.source, "manual");
    assert.equal(body.readOnly, false);
    id = body.id;

    const list = await (await collection.GET(req("/api/skills"))).json();
    // The built-in Voice skill is always listed.
    assert.deepEqual(list.skills.map((s: { name: string }) => s.name), ["pdf-forms", "voice"]);
    assert.equal(list.skills.find((s: { name: string }) => s.name === "voice").builtIn, "voice");
  });

  it("refuses to delete or rename the built-in Voice skill", async () => {
    const del = await item.DELETE(req("/api/skills/voice", "DELETE"), ctx("voice"));
    assert.equal(del.status, 403);
    const rename = await item.PATCH(req("/api/skills/voice", "PATCH", { name: "tone" }), ctx("voice"));
    assert.equal(rename.status, 403);
    const edit = await item.PATCH(req("/api/skills/voice", "PATCH", { content: "Be brief." }), ctx("voice"));
    assert.equal(edit.status, 200);
  });

  it("returns 409 for a duplicate name, on create and on rename", async () => {
    const dup = await collection.POST(req("/api/skills", "POST", { name: "pdf-forms" }));
    assert.equal(dup.status, 409);
    assert.match((await dup.json()).error, /already exists/);

    const other = await (await collection.POST(req("/api/skills", "POST", { name: "other" }))).json();
    const rename = await item.PATCH(req(`/api/skills/${other.id}`, "PATCH", { name: "pdf-forms" }), ctx(other.id));
    assert.equal(rename.status, 409);
  });

  it("returns 400 for invalid input", async () => {
    assert.equal((await collection.POST(req("/api/skills", "POST", { description: "no name" }))).status, 400);
    assert.equal((await item.PATCH(req(`/api/skills/${id}`, "PATCH", {}), ctx(id))).status, 400);
    assert.equal((await collection.GET(req("/api/skills?source=svn"))).status, 400);
  });

  it("gets by id or name, updates and deletes", async () => {
    const byId = await item.GET(req(`/api/skills/${id}`), ctx(id));
    assert.equal(byId.status, 200);
    const byName = await item.GET(req("/api/skills/pdf-forms"), ctx("pdf-forms"));
    assert.equal((await byName.json()).id, id);

    const patched = await item.PATCH(req(`/api/skills/${id}`, "PATCH", { content: "Use qpdf." }), ctx(id));
    assert.equal(patched.status, 200);
    const body = await patched.json();
    assert.equal(body.content, "Use qpdf.");
    assert.equal(body.description, "Fill PDFs", "fields left out are unchanged");

    const del = await item.DELETE(req(`/api/skills/${id}`, "DELETE"), ctx(id));
    assert.equal(del.status, 200);
    assert.equal((await item.GET(req(`/api/skills/${id}`), ctx(id))).status, 404);
    assert.equal((await item.DELETE(req(`/api/skills/${id}`, "DELETE"), ctx(id))).status, 404);
    assert.equal((await item.PATCH(req(`/api/skills/${id}`, "PATCH", { content: "x" }), ctx(id))).status, 404);
  });
});

describe("Git-sourced skills are read-only", () => {
  let gitSkillId: string;

  before(async () => {
    const repo = await prisma.skillRepo.create({ data: { url: "https://github.com/acme/skills.git", subdirectory: "skills" } });
    const skill = await prisma.skill.create({
      data: {
        name: "synced", description: "From git", content: "body", source: "git", repoId: repo.id,
        repoUrl: repo.url, repoPath: "skills/synced/SKILL.md", commitSha: "abc1234",
      },
    });
    gitSkillId = skill.id;
  });

  it("shows repo and commit, flagged read-only", async () => {
    const body = await (await item.GET(req(`/api/skills/${gitSkillId}`), ctx(gitSkillId))).json();
    assert.equal(body.readOnly, true);
    assert.equal(body.repoUrl, "https://github.com/acme/skills.git");
    assert.equal(body.repoPath, "skills/synced/SKILL.md");
    assert.equal(body.commitSha, "abc1234");
  });

  it("refuses PATCH and DELETE with 403", async () => {
    const patch = await item.PATCH(req(`/api/skills/${gitSkillId}`, "PATCH", { content: "hacked" }), ctx(gitSkillId));
    assert.equal(patch.status, 403);
    assert.match((await patch.json()).error, /read-only/);
    const del = await item.DELETE(req(`/api/skills/${gitSkillId}`, "DELETE"), ctx(gitSkillId));
    assert.equal(del.status, 403);
    const still = await prisma.skill.findUnique({ where: { id: gitSkillId } });
    assert.equal(still.content, "body");
  });

  it("can't be created by passing source: git", async () => {
    const res = await collection.POST(req("/api/skills", "POST", { name: "fake-git", source: "git", repoUrl: "https://x" }));
    const body = await res.json();
    assert.equal(body.source, "manual");
    assert.equal(body.repoUrl, null);
  });

  it("filters by source and searches", async () => {
    const git = await (await collection.GET(req("/api/skills?source=git"))).json();
    assert.deepEqual(git.skills.map((s: { name: string }) => s.name), ["synced"]);
    const manual = await (await collection.GET(req("/api/skills?source=manual"))).json();
    assert.ok(manual.skills.every((s: { source: string }) => s.source === "manual"));
    const search = await (await collection.GET(req("/api/skills?q=FROM%20GIT"))).json();
    assert.deepEqual(search.skills.map((s: { name: string }) => s.name), ["synced"]);
  });
});

describe("watched repositories", () => {
  it("creates, rejects duplicates and embedded credentials, updates and deletes", async () => {
    const res = await repos.POST(req("/api/skill-repos", "POST", { url: "https://github.com/acme/more.git", branch: "dev", subdirectory: "skills" }));
    assert.equal(res.status, 201);
    const repo = await res.json();
    assert.equal(repo.intervalMinutes, 5, "default interval is 5 minutes");
    assert.equal(repo.lastSyncStatus, "never");

    const dup = await repos.POST(req("/api/skill-repos", "POST", { url: "https://github.com/acme/more.git", branch: "dev", subdirectory: "skills/" }));
    assert.equal(dup.status, 409);
    const creds = await repos.POST(req("/api/skill-repos", "POST", { url: "https://me:ghp_secret@github.com/acme/x.git" }));
    assert.equal(creds.status, 400);

    const patched = await repoItem.PATCH(req(`/api/skill-repos/${repo.id}`, "PATCH", { intervalMinutes: 15, enabled: false }), ctx(repo.id));
    assert.equal(patched.status, 200);
    assert.equal((await patched.json()).intervalMinutes, 15);

    const list = await (await repos.GET()).json();
    const listed = list.repos.find((r: { id: string }) => r.id === repo.id);
    assert.equal(listed.skillCount, 0);
    assert.equal(listed.enabled, false);

    assert.equal((await repoItem.DELETE(req(`/api/skill-repos/${repo.id}`, "DELETE"), ctx(repo.id))).status, 200);
    assert.equal((await repoItem.DELETE(req(`/api/skill-repos/${repo.id}`, "DELETE"), ctx(repo.id))).status, 404);
  });
});

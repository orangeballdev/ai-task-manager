// Files attached to skills: the pure rules, then add/replace/remove/serve through the route
// handlers and MCP tools, staging into a task's workspace, and the Git sync of a skill's folder,
// against a real throwaway database and attachments folder.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import {
  SKILL_FILE_MAX_BYTES, SKILL_FILES_MAX_COUNT, checkSkillFileFits, describeSkillFiles, normalizeSkillFilePath, skillAttachmentUrl,
} from "../skill-files";

const tmp = createTempDatabase("ctm-skill-files-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
let store: typeof import("../skills-store");
let files: typeof import("../skill-files-store");
let sync: typeof import("../skills-sync");
let runtime: typeof import("../skills-runtime");
let uploads: typeof import("../local-uploads");
let filesRoute: typeof import("../../app/api/skills/[id]/files/route");
let fileRoute: typeof import("../../app/api/skills/[id]/files/[fileId]/route");
let download: typeof import("../../app/api/v1/downloads/[token]/route");
let tools: typeof import("../mcp/skill-tools");
let NextRequestCtor: typeof import("next/server").NextRequest;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

before(async () => {
  NextRequestCtor = (await import("next/server")).NextRequest;
  store = await import("../skills-store");
  files = await import("../skill-files-store");
  sync = await import("../skills-sync");
  runtime = await import("../skills-runtime");
  uploads = await import("../local-uploads");
  filesRoute = await import("../../app/api/skills/[id]/files/route");
  fileRoute = await import("../../app/api/skills/[id]/files/[fileId]/route");
  download = await import("../../app/api/v1/downloads/[token]/route");
  tools = await import("../mcp/skill-tools");
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

async function upload(name: string, bytes: Buffer): Promise<string> {
  const u = await uploads.createUpload(name, bytes.length);
  assert.ok(u.ok);
  assert.ok((await uploads.appendUploadChunk(u.value.id, 0, bytes)).ok);
  return u.value.id;
}

async function newSkill(name: string): Promise<string> {
  const r = await store.createSkill({ name, description: "d", content: "See ![x](images/a.png)" });
  assert.ok(r.ok);
  return r.value.id;
}

const skillDir = (id: string) => path.join(process.env.ATTACHMENTS_PATH!, "skills", id);
const req = (url: string, method = "GET", body?: unknown) =>
  new NextRequestCtor(`http://localhost${url}`, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });

describe("path and limit rules", () => {
  it("accepts relative paths and refuses anything that could escape or hide", () => {
    assert.deepEqual(normalizeSkillFilePath("./images//a b.png"), { ok: true, value: "images/a b.png" });
    assert.deepEqual(normalizeSkillFilePath("images\\a.png"), { ok: true, value: "images/a.png" });
    for (const bad of ["", "/etc/passwd", "C:\\x", "../a", "a/../../b", ".env", "a/.git/config", "SKILL.md", "skill.MD", "a\u0000b", 5, "x".repeat(400)]) {
      assert.equal(normalizeSkillFilePath(bad).ok, false, String(bad));
    }
    assert.equal(normalizeSkillFilePath("nested/SKILL.md").ok, true);
  });

  it("enforces size, count and clashes, but lets a file replace itself", () => {
    assert.match(checkSkillFileFits([], "a", SKILL_FILE_MAX_BYTES + 1)!, /at most/);
    const full = Array.from({ length: SKILL_FILES_MAX_COUNT }, (_, i) => ({ path: `f${i}`, size: 1 }));
    assert.match(checkSkillFileFits(full, "new", 1)!, /at most 100/);
    assert.equal(checkSkillFileFits(full, "f1", 2), null);
    const big = Array.from({ length: 4 }, (_, i) => ({ path: `b${i}`, size: SKILL_FILE_MAX_BYTES }));
    assert.match(checkSkillFileFits(big, "c", 1)!, /together/);
    assert.match(checkSkillFileFits([{ path: "A.png", size: 1 }], "a.png", 1)!, /clashes/);
    assert.match(checkSkillFileFits([{ path: "images", size: 1 }], "images/a.png", 1)!, /clashes/);
    assert.match(checkSkillFileFits([{ path: "images/a.png", size: 1 }], "images", 1)!, /clashes/);
  });

  it("names a capped number of files in the prompt and resolves relative links", () => {
    assert.equal(describeSkillFiles([]), "");
    assert.match(describeSkillFiles(Array.from({ length: 15 }, (_, i) => ({ path: `f${i}` }))), /`f11` and 3 more$/);
    const skill = { id: "s", files: [{ id: "f", path: "images/a b.png", size: 1 }] };
    assert.equal(skillAttachmentUrl(skill, "images/a%20b.png"), "/api/skills/s/files/f?inline=1");
    assert.equal(skillAttachmentUrl(skill, "https://example.com/a.png"), "https://example.com/a.png");
  });
});

describe("attaching files to a manual skill", () => {
  it("adds, serves, replaces, stages and removes a file", async () => {
    const id = await newSkill("pictures");
    const ctx = { params: Promise.resolve({ id }) };
    const res = await filesRoute.POST(req("/x", "POST", { uploadId: await upload("a.png", PNG), path: "images/a.png" }), ctx);
    assert.equal(res.status, 201);
    const added = await res.json();
    assert.deepEqual([added.path, added.size, added.replaced], ["images/a.png", PNG.length, false]);

    const fctx = { params: Promise.resolve({ id, fileId: added.id }) };
    const got = await fileRoute.GET(req("/x?inline=1"), fctx);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);

    const again = await files.addSkillFile(id, { text: "new bytes", path: "images/a.png" });
    assert.ok(again.ok && again.value.replaced && again.value.file.id === added.id);
    assert.equal((await store.findSkill(id))!.files!.length, 1);
    assert.deepEqual(fs.readdirSync(skillDir(id)), [added.id], "no temporary files left");

    const ws = path.join(tmp.dir, "ws");
    const staged = await runtime.stageSkillsForTask(ws);
    assert.deepEqual(staged.warnings, []);
    assert.equal(fs.readFileSync(path.join(ws, ".claude/skills/pictures/images/a.png"), "utf8"), "new bytes");
    assert.match(staged.promptSection, /pictures\/SKILL\.md`\) — attached files: `images\/a\.png`/);

    assert.equal((await fileRoute.DELETE(req("/x", "DELETE"), fctx)).status, 200);
    assert.equal((await fileRoute.GET(req("/x"), fctx)).status, 404);
    assert.deepEqual(fs.readdirSync(skillDir(id)), []);
    await runtime.stageSkillsForTask(ws);
    assert.ok(!fs.existsSync(path.join(ws, ".claude/skills/pictures/images")), "a removed file is gone from the next run");
  });

  it("reports a file whose bytes are missing and still stages the skill", async () => {
    const id = await newSkill("lost");
    const r = await files.addSkillFile(id, { text: "x", path: "gone.txt" });
    assert.ok(r.ok);
    fs.rmSync(path.join(skillDir(id), r.value.file.id));
    const staged = await runtime.stageSkillsForTask(path.join(tmp.dir, "ws2"));
    assert.match(staged.warnings.join(), /gone\.txt/);
    assert.ok(!staged.promptSection.includes("gone.txt"));
    assert.ok(fs.existsSync(path.join(tmp.dir, "ws2/.claude/skills/lost/SKILL.md")));
  });

  it("refuses bad input, unfinished uploads, Git skills and the built-in skill", async () => {
    const id = await newSkill("strict");
    const status = async (target: string, body: object) => {
      const r = await files.addSkillFile(target, body);
      return r.ok ? 200 : r.status;
    };
    assert.equal(await status(id, {}), 400);
    assert.equal(await status(id, { text: "x" }), 400, "text needs a path");
    assert.equal(await status(id, { text: "x", path: "../x" }), 400);
    assert.equal(await status("nope", { text: "x", path: "x" }), 404);
    const u = await uploads.createUpload("a.png", 10);
    assert.ok(u.ok);
    assert.equal(await status(id, { uploadId: u.value.id }), 409);
    await prisma.skill.create({ data: { name: "git-one", source: "git" } });
    await prisma.skill.create({ data: { name: "built-in", builtIn: "test" } });
    assert.equal(await status("git-one", { text: "x", path: "x" }), 403);
    assert.equal(await status("built-in", { text: "x", path: "x" }), 403);
  });

  it("deletes the bytes with the skill", async () => {
    const id = await newSkill("doomed");
    assert.ok((await files.addSkillFile(id, { text: "x", path: "x.txt" })).ok);
    assert.ok(fs.existsSync(skillDir(id)));
    assert.ok((await store.deleteSkill(id)).ok);
    assert.ok(!fs.existsSync(skillDir(id)));
    assert.equal(await prisma.skillFile.count({ where: { skillId: id } }), 0);
  });

  it("works over MCP, including a signed link for a binary file", async () => {
    const id = await newSkill("over-mcp");
    const call = (name: string, args: Record<string, unknown>) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tools.SKILL_TOOLS.find((t) => t.name === name)!.handler(args, { origin: "http://localhost" }) as Promise<any>;
    await call("add_skill_file", { id: "over-mcp", path: "notes.md", text: "hello" });
    await call("add_skill_file", { id, uploadId: await upload("a.png", PNG) });
    const got = await call("get_skill", { id });
    assert.deepEqual(got.files.map((f: { path: string }) => f.path), ["a.png", "notes.md"]);
    assert.equal((await call("get_skill_file", { id, path: "notes.md" })).content, "hello");
    const png = await call("get_skill_file", { id, path: "a.png" });
    assert.equal(png.content, undefined);
    const token = png.url.split("/").pop();
    const res = await download.GET(req(`/api/v1/downloads/${token}`), { params: Promise.resolve({ token }) });
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
    await call("remove_skill_file", { id, path: "a.png" });
    await assert.rejects(call("get_skill_file", { id, path: "a.png" }), /no attached file/);
  });
});

describe("Git skills", () => {
  const root = path.join(tmp.dir, "checkout");
  const write = (rel: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), data);
  };
  const paths = async (name: string) => (await store.findSkill(name))!.files!.map((f) => f.path);

  it("syncs the files in a skill's folder, follows changes and removes them with the repo", async () => {
    write("skills/pdf/SKILL.md", "---\nname: g-pdf\n---\nBody");
    write("skills/pdf/images/a.png", PNG);
    write("skills/pdf/run.sh", "echo hi");
    fs.chmodSync(path.join(root, "skills/pdf/run.sh"), 0o755);
    write("skills/pdf/.hidden", "no");
    write("skills/pdf/inner/SKILL.md", "---\nname: g-inner\n---\nBody");
    write("skills/pdf/inner/own.txt", "inner's");
    write("secret.txt", "outside");
    fs.symlinkSync(path.join(root, "secret.txt"), path.join(root, "skills/pdf/link.txt"));

    const repo = await store.createSkillRepo({ url: "https://github.com/acme/skills.git", subdirectory: "skills" });
    assert.ok(repo.ok);
    const run = (sha: string) => sync.syncSkillRepo(repo.value.id, { checkout: async () => ({ dir: root, commitSha: sha }) });
    assert.equal((await run("1")).message, "2 added, 0 unchanged, 3 attached files changed");
    assert.deepEqual(await paths("g-pdf"), ["images/a.png", "run.sh"]);
    assert.deepEqual(await paths("g-inner"), ["own.txt"]);
    assert.equal((await run("2")).message, "2 unchanged");

    const ws = path.join(tmp.dir, "ws3");
    await runtime.stageSkillsForTask(ws);
    assert.ok(fs.statSync(path.join(ws, ".claude/skills/g-pdf/run.sh")).mode & 0o100, "scripts stay executable");

    write("skills/pdf/images/a.png", "changed");
    fs.rmSync(path.join(root, "skills/pdf/run.sh"));
    write("skills/pdf/huge.bin", Buffer.alloc(SKILL_FILE_MAX_BYTES + 1));
    const r = await run("3");
    assert.equal(r.status, "warning");
    assert.match(r.message, /2 attached files changed[^]*huge\.bin/);
    const skill = (await store.findSkill("g-pdf"))!;
    assert.deepEqual(skill.files!.map((f) => f.path), ["images/a.png"]);
    assert.equal(skill.commitSha, "3");
    assert.equal(fs.readFileSync(path.join(skillDir(skill.id), skill.files![0].id), "utf8"), "changed");

    assert.ok((await store.deleteSkillRepo(repo.value.id)).ok);
    assert.ok(!fs.existsSync(skillDir(skill.id)));
  });

  it("only takes the conventional folders for a SKILL.md at the repository's root", async () => {
    const r2 = path.join(tmp.dir, "root-skill");
    for (const f of ["SKILL.md", "README.md", "src/app.ts", "references/guide.md"]) {
      fs.mkdirSync(path.dirname(path.join(r2, f)), { recursive: true });
      fs.writeFileSync(path.join(r2, f), "x");
    }
    assert.deepEqual((await sync.collectSkillAttachments(r2, "SKILL.md")).files.map((f) => f.path), ["references/guide.md"]);
  });
});

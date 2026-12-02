// Git sync end to end: a real local Git repository (file:// URL), a real throwaway database,
// and the same syncSkillRepo() the worker and "Sync now" call. Covers the upsert/delete
// rules, conflict handling, the status recorded on the repo, and that sync never pushes.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-skills-sync-");
process.env.SKILL_REPOS_PATH = path.join(tmp.dir, "cache");
const origin = path.join(tmp.dir, "origin");

type Store = typeof import("../skills-store");
type Sync = typeof import("../skills-sync");
let store: Store;
let sync: Sync;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: origin,
    encoding: "utf8",
  }).trim();
}

function writeSkill(rel: string, name: string | null, description: string, body: string) {
  const file = path.join(origin, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\n${name ? `name: ${name}\n` : ""}description: ${description}\n---\n\n${body}\n`);
}

function commit(message: string): string {
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

async function skillsByName() {
  const rows = await prisma.skill.findMany({ where: { source: "git" }, orderBy: { name: "asc" } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return Object.fromEntries(rows.map((s: any) => [s.name, s]));
}

before(async () => {
  fs.mkdirSync(origin, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  store = await import("../skills-store");
  sync = await import("../skills-sync");
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("collectSkillFiles", () => {
  it("finds SKILL.md files (any case) under the subdirectory only", async () => {
    const root = path.join(tmp.dir, "walk");
    fs.mkdirSync(path.join(root, "skills/a"), { recursive: true });
    fs.mkdirSync(path.join(root, "skills/b/deeper"), { recursive: true });
    fs.mkdirSync(path.join(root, "other"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills/a/SKILL.md"), "a");
    fs.writeFileSync(path.join(root, "skills/b/deeper/skill.md"), "b");
    fs.writeFileSync(path.join(root, "skills/README.md"), "not a skill");
    fs.writeFileSync(path.join(root, "other/SKILL.md"), "outside");
    fs.symlinkSync(path.join(root, "other/SKILL.md"), path.join(root, "skills/a/linked.md"));
    const files = await sync.collectSkillFiles(root, "skills");
    assert.deepEqual(files.map((f) => f.repoPath), ["skills/a/SKILL.md", "skills/b/deeper/skill.md"]);
    await assert.rejects(sync.collectSkillFiles(root, "missing"), /doesn't exist/);
  });
});

describe("syncSkillRepo", () => {
  let repoId: string;
  let firstSha: string;

  it("adds every skill in the watched subdirectory on the first sync", async () => {
    writeSkill("skills/pdf/SKILL.md", "pdf-forms", "Fill PDF forms", "Use pdftk.");
    writeSkill("skills/review/SKILL.md", null, "Review code", "Check tests.");
    writeSkill("docs/SKILL.md", "outside", "Not watched", "x");
    firstSha = commit("initial skills");

    const created = await store.createSkillRepo({ url: `file://${origin}`, branch: "main", subdirectory: "skills" });
    assert.ok(created.ok);
    repoId = created.value.id;

    const result = await sync.syncSkillRepo(repoId);
    assert.equal(result.status, "success", result.message);
    assert.equal(result.message, "2 added, 0 unchanged");
    const skills = await skillsByName();
    assert.deepEqual(Object.keys(skills), ["pdf-forms", "review"]);
    assert.equal(skills["pdf-forms"].description, "Fill PDF forms");
    assert.equal(skills["pdf-forms"].content, "Use pdftk.");
    assert.equal(skills["pdf-forms"].repoPath, "skills/pdf/SKILL.md");
    assert.equal(skills["pdf-forms"].repoUrl, `file://${origin}`);
    assert.equal(skills["pdf-forms"].commitSha, firstSha);
    assert.equal(skills.review.name, "review", "falls back to the directory name");

    const repo = await prisma.skillRepo.findUnique({ where: { id: repoId } });
    assert.equal(repo.lastSyncStatus, "success");
    assert.equal(repo.lastCommitSha, firstSha);
    assert.ok(repo.lastSyncedAt);
    assert.equal(repo.lastSyncError, null);
  });

  it("never stores a usable push URL in the checkout", () => {
    const pushUrl = execFileSync("git", ["remote", "get-url", "--push", "origin"], {
      cwd: path.join(process.env.SKILL_REPOS_PATH!, repoId),
      encoding: "utf8",
    }).trim();
    assert.match(pushUrl, /^no-push:/);
  });

  it("updates changed skills after a commit and leaves unchanged ones at their commit", async () => {
    writeSkill("skills/pdf/SKILL.md", "pdf-forms", "Fill PDF forms", "Use qpdf instead.");
    writeSkill("skills/new/SKILL.md", "new-skill", "Brand new", "Hello.");
    const sha = commit("update pdf, add new");

    const result = await sync.syncSkillRepo(repoId);
    assert.equal(result.message, "1 added, 1 updated, 1 unchanged");
    const skills = await skillsByName();
    assert.equal(skills["pdf-forms"].content, "Use qpdf instead.");
    assert.equal(skills["pdf-forms"].commitSha, sha);
    assert.equal(skills.review.commitSha, firstSha);
    assert.equal(skills["new-skill"].commitSha, sha);
  });

  it("removes skills whose files were deleted", async () => {
    fs.rmSync(path.join(origin, "skills/review"), { recursive: true });
    commit("delete review");
    const result = await sync.syncSkillRepo(repoId);
    assert.equal(result.message, "1 removed, 2 unchanged");
    assert.deepEqual(Object.keys(await skillsByName()), ["new-skill", "pdf-forms"]);
  });

  it("skips files that clash with a manual skill or fail to parse, keeps their skills, and records a warning", async () => {
    assert.ok((await store.createSkill({ name: "taken", content: "manual" })).ok);
    writeSkill("skills/clash/SKILL.md", "taken", "Clashes", "x");
    fs.writeFileSync(path.join(origin, "skills/new/SKILL.md"), "---\nname: new-skill\nbroken frontmatter");
    commit("clash and break");

    const result = await sync.syncSkillRepo(repoId);
    assert.equal(result.status, "warning");
    const skills = await skillsByName();
    assert.equal(skills["new-skill"].content, "Hello.", "the broken file's skill is kept as it was");
    const manual = await prisma.skill.findUnique({ where: { name: "taken" } });
    assert.equal(manual.source, "manual");
    assert.equal(manual.content, "manual");
    const repo = await prisma.skillRepo.findUnique({ where: { id: repoId } });
    assert.equal(repo.lastSyncStatus, "warning");
    assert.match(repo.lastSyncError, /skills\/clash\/SKILL\.md: name "taken" is already taken by a manual skill/);
    assert.match(repo.lastSyncError, /skills\/new\/SKILL\.md: frontmatter/);
  });

  it("records an error (and keeps skills) when the branch doesn't exist", async () => {
    const bad = await store.createSkillRepo({ url: `file://${origin}`, branch: "nope", subdirectory: "skills" });
    assert.ok(bad.ok);
    const result = await sync.syncSkillRepo(bad.value.id);
    assert.equal(result.ok, false);
    assert.equal(result.status, "error");
    const repo = await prisma.skillRepo.findUnique({ where: { id: bad.value.id } });
    assert.equal(repo.lastSyncStatus, "error");
    assert.ok(repo.lastSyncError);
    assert.ok(repo.lastSyncedAt, "a failed sync waits for its interval before retrying");
    await store.deleteSkillRepo(bad.value.id);
  });

  it("refuses to run two syncs of one repo at once", async () => {
    await prisma.skillRepo.update({ where: { id: repoId }, data: { lastSyncStatus: "syncing" } });
    const result = await sync.syncSkillRepo(repoId);
    assert.equal(result.status, "busy");
    await prisma.skillRepo.update({ where: { id: repoId }, data: { lastSyncStatus: "success" } });
  });

  it("syncDueSkillRepos only syncs repos whose interval has elapsed", async () => {
    const calls: string[] = [];
    const checkout = async (r: { id: string }) => {
      calls.push(r.id);
      return { dir: path.join(process.env.SKILL_REPOS_PATH!, repoId), commitSha: "abc" };
    };
    await prisma.skillRepo.update({ where: { id: repoId }, data: { lastSyncedAt: new Date() } });
    assert.deepEqual(await sync.syncDueSkillRepos({ checkout }), []);
    await prisma.skillRepo.update({ where: { id: repoId }, data: { lastSyncedAt: new Date(Date.now() - 6 * 60_000) } });
    const results = await sync.syncDueSkillRepos({ checkout });
    assert.deepEqual(calls, [repoId]);
    assert.equal(results.length, 1);
  });

  it("removing the watched repo removes its skills but not manual ones", async () => {
    const r = await store.deleteSkillRepo(repoId);
    assert.ok(r.ok);
    assert.deepEqual(Object.keys(await skillsByName()), []);
    assert.ok(await prisma.skill.findUnique({ where: { name: "taken" } }));
  });
});

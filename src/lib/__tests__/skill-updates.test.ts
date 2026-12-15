// applyRequestedSkillUpdates() against a real throwaway database: a task agent's
// .skill-updates.json updates manual skills, creates new ones, and never touches Git-sourced ones.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-skill-updates-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let runtime: typeof import("../skills-runtime");
let skills: typeof import("../skills");
let ws: string;

before(async () => {
  prisma = (await import("../db")).prisma;
  runtime = await import("../skills-runtime");
  skills = await import("../skills");
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-skill-ws-"));
});

after(async () => {
  await prisma?.$disconnect?.();
  fs.rmSync(ws, { recursive: true, force: true });
  tmp.cleanup();
});

function write(rel: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), text);
}

describe("applyRequestedSkillUpdates", () => {
  it("updates a manual skill from an edited copy of its staged SKILL.md, creates a new one and refuses a Git one", async () => {
    await prisma.skill.create({ data: { name: "obistack-demo-video", description: "Old desc", content: "Old cover bullet.", source: "manual" } });
    await prisma.skill.create({ data: { name: "from-git", description: "d", content: "c", source: "git" } });

    const staged = await runtime.stageSkillsForTask(ws, { allowUpdates: true });
    assert.ok(staged.promptSection.includes(skills.SKILL_UPDATES_FILE));
    const copy = fs.readFileSync(path.join(ws, ".claude/skills/obistack-demo-video/SKILL.md"), "utf8");
    write("work/obi/SKILL.md", copy.replace("Old cover bullet.", "New cover bullet."));
    write("work/new/SKILL.md", "---\nname: whatever\ndescription: Brand new.\n---\n\nDo the thing.\n");
    write("work/git/SKILL.md", "Changed.");
    write("work/nodesc/SKILL.md", "No description.");
    write(skills.SKILL_UPDATES_FILE, JSON.stringify([
      { skill: "obistack-demo-video", path: "work/obi/SKILL.md" },
      { skill: "brand-new", path: "work/new/SKILL.md" },
      { skill: "from-git", path: "work/git/SKILL.md" },
      { skill: "needs-desc", path: "work/nodesc/SKILL.md" },
      { skill: "missing", path: "work/none.md" },
    ]));

    const logs: string[] = [];
    await runtime.applyRequestedSkillUpdates(ws, async (m) => void logs.push(m), prisma);

    const obi = await prisma.skill.findUnique({ where: { name: "obistack-demo-video" } });
    assert.equal(obi.content, "New cover bullet.");
    assert.equal(obi.description, "Old desc");
    const created = await prisma.skill.findUnique({ where: { name: "brand-new" } });
    assert.equal(created.description, "Brand new.");
    assert.equal(created.content, "Do the thing.");
    assert.equal((await prisma.skill.findUnique({ where: { name: "from-git" } })).content, "c");
    assert.equal(await prisma.skill.findUnique({ where: { name: "needs-desc" } }), null);

    assert.ok(logs.some((l) => l.startsWith('Updated skill "obistack-demo-video"')));
    assert.ok(logs.some((l) => l.startsWith('Added skill "brand-new"')));
    assert.ok(logs.some((l) => /from-git.*read-only/.test(l)));
    assert.ok(logs.some((l) => /needs-desc.*description/.test(l)));
    assert.ok(logs.some((l) => /missing.*doesn't exist/.test(l)));

    // Renamed, so a re-run doesn't apply it twice.
    assert.ok(!fs.existsSync(path.join(ws, skills.SKILL_UPDATES_FILE)));
    assert.ok(fs.existsSync(path.join(ws, skills.SKILL_UPDATES_PROCESSED_FILE)));
  });

  it("does nothing without a .skill-updates.json", async () => {
    const logs: string[] = [];
    await runtime.applyRequestedSkillUpdates(ws, async (m) => void logs.push(m), prisma);
    assert.deepEqual(logs, []);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  describeSyncProblems,
  filterSkills,
  isSyncDue,
  normalizeSubdirectory,
  parseFrontmatter,
  parseSkillFile,
  parseSkillInput,
  parseSkillListFilter,
  parseSkillRepoInput,
  planSkillSync,
  publicSkill,
  redactGitError,
  skillNameFromPath,
  summarizeSyncPlan,
  urlHasCredentials,
  agentSkillFile,
  agentSkillSlug,
  buildSkillsPrompt,
  planAgentSkills,
  parseSkillUpdateRequests,
  skillFieldsFromAgentFile,
  SKILL_UPDATES_FILE,
} from "../skills";

describe("parseSkillFile", () => {
  it("reads name and description from frontmatter and the body as content", () => {
    const parsed = parseSkillFile(
      "---\nname: pdf-forms\ndescription: Fill in PDF forms. Use when a task mentions a PDF form.\n---\n\n# PDF forms\n\nStep 1.\n",
    );
    assert.deepEqual(parsed, {
      name: "pdf-forms",
      description: "Fill in PDF forms. Use when a task mentions a PDF form.",
      content: "# PDF forms\n\nStep 1.",
    });
  });

  it("handles quoted values, comments, CRLF and a BOM", () => {
    const parsed = parseSkillFile(
      "\uFEFF---\r\nname: \"quoted: \\\"name\\\"\"\r\ndescription: 'it''s # not a comment' # a comment\r\n---\r\nBody\r\n",
    );
    assert.equal(parsed.name, 'quoted: "name"');
    assert.equal(parsed.description, "it's # not a comment");
    assert.equal(parsed.content, "Body");
    assert.equal(parseSkillFile("---\nname: plain # a comment\n---\n").name, "plain");
  });

  it("supports literal and folded block scalars", () => {
    const literal = parseSkillFile("---\nname: x\ndescription: |\n  line one\n  line two\n---\nbody");
    assert.equal(literal.description, "line one\nline two");
    const folded = parseSkillFile("---\nname: x\ndescription: >\n  folded\n  text\n\n  second para\nlicense: MIT\n---\nbody");
    assert.equal(folded.description, "folded text\nsecond para");
  });

  it("folds a plain scalar continued on indented lines", () => {
    assert.equal(parseSkillFile("---\nname: x\ndescription: one\n  two\n---\n").description, "one two");
  });

  it("ignores nested maps and other keys", () => {
    const parsed = parseSkillFile("---\nmetadata:\n  name: nested\n  version: 2\nallowed-tools: [Read]\nname: top\n---\nbody");
    assert.equal(parsed.name, "top");
    assert.equal(parsed.description, "");
  });

  it("returns a null name when the frontmatter has none, and treats a file without frontmatter as all body", () => {
    assert.equal(parseSkillFile("---\ndescription: d\n---\nbody").name, null);
    assert.deepEqual(parseSkillFile("# Just markdown\n\ntext"), { name: null, description: "", content: "# Just markdown\n\ntext" });
  });

  it("throws on frontmatter that is never closed", () => {
    assert.throws(() => parseSkillFile("---\nname: x\nbody without a close"), /never closed/);
  });

  it("parseFrontmatter skips comment and blank lines", () => {
    assert.deepEqual(parseFrontmatter("# comment\n\nname: a\n"), { name: "a" });
  });
});

describe("skill input validation", () => {
  it("requires a name on create and fills defaults", () => {
    assert.deepEqual(parseSkillInput({ name: "  a  " }, false), { ok: true, value: { name: "a", description: "", content: "" } });
    assert.equal(parseSkillInput({}, false).ok, false);
    assert.equal(parseSkillInput({ name: "   " }, false).ok, false);
    assert.equal(parseSkillInput("nope", false).ok, false);
  });

  it("rejects bad names and oversized fields", () => {
    assert.equal(parseSkillInput({ name: "a\nb" }, false).ok, false);
    assert.equal(parseSkillInput({ name: "x".repeat(101) }, false).ok, false);
    assert.equal(parseSkillInput({ name: "a", description: "d".repeat(1025) }, false).ok, false);
    assert.equal(parseSkillInput({ name: "a", content: 5 }, false).ok, false);
  });

  it("update only carries the fields given, and needs at least one", () => {
    assert.deepEqual(parseSkillInput({ content: "new" }, true), { ok: true, value: { content: "new" } });
    assert.deepEqual(parseSkillInput({ description: null }, true), { ok: true, value: { description: "" } });
    assert.equal(parseSkillInput({}, true).ok, false);
    // Sync-only fields can't be smuggled in.
    assert.deepEqual(parseSkillInput({ name: "a", source: "git", repoUrl: "x" }, false), {
      ok: true,
      value: { name: "a", description: "", content: "" },
    });
  });

  it("parses list filters", () => {
    assert.deepEqual(parseSkillListFilter(" pdf ", "git"), { ok: true, value: { q: "pdf", source: "git" } });
    assert.deepEqual(parseSkillListFilter(undefined, "all"), { ok: true, value: {} });
    assert.equal(parseSkillListFilter(undefined, "svn").ok, false);
  });
});

describe("filterSkills", () => {
  const skills = [
    { name: "zeta", description: "mentions pdf", content: "", source: "manual" },
    { name: "pdf-forms", description: "", content: "", source: "git" },
    { name: "alpha", description: "", content: "uses PDF too", source: "manual" },
    { name: "other", description: "", content: "", source: "manual" },
  ];
  it("matches name, description and content case-insensitively, name hits first", () => {
    assert.deepEqual(filterSkills(skills, { q: "PDF" }).map((s) => s.name), ["pdf-forms", "zeta", "alpha"]);
  });
  it("filters by source", () => {
    assert.deepEqual(filterSkills(skills, { source: "git" }).map((s) => s.name), ["pdf-forms"]);
    assert.deepEqual(filterSkills(skills, { q: "pdf", source: "manual" }).map((s) => s.name), ["zeta", "alpha"]);
  });
});

describe("publicSkill", () => {
  it("marks git skills read-only", () => {
    const base = {
      id: "1", name: "a", description: "", content: "", repoId: null, repoUrl: null, repoPath: null, commitSha: null,
      createdAt: new Date(0), updatedAt: new Date(0),
    };
    assert.equal(publicSkill({ ...base, source: "git" }).readOnly, true);
    assert.equal(publicSkill({ ...base, source: "manual" }).readOnly, false);
  });
});

describe("watched repo validation", () => {
  it("accepts https/ssh URLs with defaults", () => {
    const r = parseSkillRepoInput({ url: "https://github.com/acme/skills.git" }, false);
    assert.deepEqual(r, {
      ok: true,
      value: { url: "https://github.com/acme/skills.git", branch: "main", subdirectory: "", intervalMinutes: 5, enabled: true },
    });
    assert.equal(parseSkillRepoInput({ url: "git@github.com:acme/skills.git", subdirectory: "/skills/" }, false).ok, true);
  });

  it("refuses credentials in the URL", () => {
    assert.equal(urlHasCredentials("https://x-access-token:ghp_abc@github.com/a/b"), true);
    assert.equal(urlHasCredentials("https://ghp_abc@github.com/a/b"), true);
    assert.equal(urlHasCredentials("ssh://git@github.com/a/b"), false);
    assert.equal(urlHasCredentials("git@github.com:a/b.git"), false);
    const r = parseSkillRepoInput({ url: "https://user:pw@github.com/a/b" }, false);
    assert.equal(r.ok, false);
    assert.match((r as { error: string }).error, /Settings → Git/);
  });

  it("rejects bad URLs, branches, subdirectories and intervals", () => {
    assert.equal(parseSkillRepoInput({ url: "ftp://x/y" }, false).ok, false);
    assert.equal(parseSkillRepoInput({ url: "https://h/r", branch: "-evil" }, false).ok, false);
    assert.equal(parseSkillRepoInput({ url: "https://h/r", branch: "a..b" }, false).ok, false);
    assert.equal(parseSkillRepoInput({ url: "https://h/r", subdirectory: "../etc" }, false).ok, false);
    assert.equal(parseSkillRepoInput({ url: "https://h/r", intervalMinutes: 0 }, false).ok, false);
    assert.equal(parseSkillRepoInput({ url: "https://h/r", intervalMinutes: 2.5 }, false).ok, false);
    assert.deepEqual(parseSkillRepoInput({ intervalMinutes: "15" }, true), { ok: true, value: { intervalMinutes: 15 } });
    assert.equal(parseSkillRepoInput({}, true).ok, false);
  });

  it("normalizes subdirectories", () => {
    assert.deepEqual(normalizeSubdirectory("./skills//team\\x/"), { ok: true, value: "skills/team/x" });
    assert.deepEqual(normalizeSubdirectory(""), { ok: true, value: "" });
    assert.equal(normalizeSubdirectory(".git/hooks").ok, false);
  });
});

describe("isSyncDue", () => {
  const now = new Date("2026-12-02T12:00:00Z");
  const repo = { enabled: true, intervalMinutes: 5, lastSyncStatus: "success", lastSyncedAt: new Date("2026-12-02T11:56:00Z") };
  it("is due once the interval has elapsed or it never synced", () => {
    assert.equal(isSyncDue(repo, now), false);
    assert.equal(isSyncDue({ ...repo, lastSyncedAt: new Date("2026-12-02T11:55:00Z") }, now), true);
    assert.equal(isSyncDue({ ...repo, lastSyncedAt: null }, now), true);
  });
  it("is never due when disabled or already syncing (unless the sync is stale)", () => {
    assert.equal(isSyncDue({ ...repo, enabled: false, lastSyncedAt: null }, now), false);
    assert.equal(isSyncDue({ ...repo, lastSyncStatus: "syncing", lastSyncedAt: null, updatedAt: new Date("2026-12-02T11:50:00Z") }, now), false);
    assert.equal(isSyncDue({ ...repo, lastSyncStatus: "syncing", updatedAt: new Date("2026-12-02T11:00:00Z") }, now), true);
  });
});

describe("planSkillSync", () => {
  const repoUrl = "https://github.com/acme/skills.git";
  const file = (repoPath: string, name: string | null, body = "do it", description = "d") => ({
    repoPath,
    text: `---\n${name ? `name: ${name}\n` : ""}description: ${description}\n---\n${body}\n`,
  });

  it("creates new skills, updates changed ones, deletes removed ones and counts unchanged", () => {
    const plan = planSkillSync({
      repoUrl,
      files: [file("skills/a/SKILL.md", "a"), file("skills/b/SKILL.md", "b", "new body"), file("skills/c/SKILL.md", "c")],
      existing: [
        { id: "1", name: "b", description: "d", content: "old body", repoPath: "skills/b/SKILL.md" },
        { id: "2", name: "c", description: "d", content: "do it", repoPath: "skills/c/SKILL.md" },
        { id: "3", name: "gone", description: "", content: "", repoPath: "skills/gone/SKILL.md" },
      ],
      takenNames: new Map(),
    });
    assert.deepEqual(plan.create.map((s) => s.name), ["a"]);
    assert.deepEqual(plan.update.map((s) => [s.id, s.content]), [["1", "new body"]]);
    assert.deepEqual(plan.delete, ["3"]);
    assert.equal(plan.unchanged, 1);
    assert.deepEqual(plan.problems, []);
    assert.equal(summarizeSyncPlan(plan), "1 added, 1 updated, 1 removed, 1 unchanged");
  });

  it("detects a rename in place as an update", () => {
    const plan = planSkillSync({
      repoUrl,
      files: [file("skills/a/SKILL.md", "renamed", "do it")],
      existing: [{ id: "1", name: "a", description: "d", content: "do it", repoPath: "skills/a/SKILL.md" }],
      takenNames: new Map(),
    });
    assert.deepEqual(plan.update.map((s) => [s.id, s.name]), [["1", "renamed"]]);
    assert.deepEqual(plan.delete, []);
  });

  it("falls back to the directory name when frontmatter has no name", () => {
    const plan = planSkillSync({ repoUrl, files: [file("skills/my-skill/SKILL.md", null)], existing: [], takenNames: new Map() });
    assert.equal(plan.create[0].name, "my-skill");
    assert.equal(skillNameFromPath("SKILL.md", repoUrl), "skills");
    assert.equal(skillNameFromPath("SKILL.md", "git@github.com:acme/tools.git"), "tools");
  });

  it("reports clashes with other skills and within the repo, and keeps a broken file's existing skill", () => {
    const plan = planSkillSync({
      repoUrl,
      files: [
        file("skills/a/SKILL.md", "manual-one"),
        file("skills/b/SKILL.md", "dup"),
        file("skills/c/SKILL.md", "dup"),
        { repoPath: "skills/broken/SKILL.md", text: "---\nname: broken\nno close" },
      ],
      existing: [{ id: "9", name: "broken", description: "", content: "kept", repoPath: "skills/broken/SKILL.md" }],
      takenNames: new Map([["manual-one", "a manual skill"]]),
    });
    assert.deepEqual(plan.create.map((s) => s.repoPath), ["skills/b/SKILL.md"]);
    assert.deepEqual(plan.delete, [], "a file that fails to parse must not delete its skill");
    assert.deepEqual(plan.problems.map((p) => p.repoPath).sort(), ["skills/a/SKILL.md", "skills/broken/SKILL.md", "skills/c/SKILL.md"]);
    const text = describeSyncProblems(plan.problems)!;
    assert.match(text, /^Skipped 3 skill files:/);
    assert.match(text, /already taken by a manual skill/);
    assert.equal(describeSyncProblems([]), null);
  });
});

describe("redactGitError", () => {
  it("removes credentials from URLs and token-shaped strings", () => {
    const msg = "fatal: unable to access 'https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/a/b/': 403";
    const out = redactGitError(msg);
    assert.doesNotMatch(out, /ghp_/);
    assert.match(out, /https:\/\/\*\*\*@github.com/);
    assert.equal(redactGitError("token ghp_abcdefghijklmnopqrstuvwxyz0123 leaked"), "token *** leaked");
  });
});

describe("skillWebLinks", () => {
  it("links GitHub-style https and ssh URLs to the file and commit", async () => {
    const { skillWebLinks } = await import("../skills");
    assert.deepEqual(skillWebLinks("https://github.com/acme/skills.git", "skills/a/SKILL.md", "abc"), {
      commit: "https://github.com/acme/skills/commit/abc",
      file: "https://github.com/acme/skills/blob/abc/skills/a/SKILL.md",
    });
    assert.equal(skillWebLinks("git@gitlab.com:acme/skills.git", null, "abc").commit, "https://gitlab.com/acme/skills/commit/abc");
    assert.deepEqual(skillWebLinks("file:///tmp/x", "a", "abc"), { file: null, commit: null });
    assert.deepEqual(skillWebLinks("https://github.com/a/b", "a", null), { file: null, commit: null });
  });
});

describe("skills for task agents", () => {
  it("slugs names into Claude Code skill ids", () => {
    assert.equal(agentSkillSlug("Release Notes v2"), "release-notes-v2");
    assert.equal(agentSkillSlug("  Café — style guide! "), "cafe-style-guide");
    assert.equal(agentSkillSlug("!!!"), "skill");
    assert.equal(agentSkillSlug("a".repeat(80)).length, 64);
  });

  it("gives clashing slugs a numeric suffix, in name order", () => {
    const planned = planAgentSkills([
      { name: "deploy!", description: "", content: "b" },
      { name: "Deploy", description: "", content: "a" },
      { name: "Alpha", description: " Does alpha. ", content: "c" },
    ]);
    assert.deepEqual(planned.map((s) => [s.name, s.dir]), [["Alpha", "alpha"], ["Deploy", "deploy"], ["deploy!", "deploy-2"]]);
    assert.equal(planned[0].description, "Does alpha.");
  });

  it("writes a SKILL.md with parseable frontmatter", () => {
    const [skill] = planAgentSkills([{ name: "Write \"Docs\"", description: "Line one\nline: two", content: "Do the thing.\n" }]);
    const parsed = parseSkillFile(agentSkillFile(skill));
    assert.equal(parsed.name, "write-docs");
    assert.equal(parsed.description, "Line one line: two");
    assert.equal(parsed.content, "# Write \"Docs\"\n\nDo the thing.");
  });

  it("falls back to a generic description", () => {
    const [skill] = planAgentSkills([{ name: "Lint", description: "", content: "x" }]);
    assert.equal(parseSkillFile(agentSkillFile(skill)).description, '"Lint" from the Skills Library.');
  });

  it("lists every skill with its path, or nothing when the library is empty", () => {
    assert.equal(buildSkillsPrompt([], () => ""), "");
    const skills = planAgentSkills([{ name: "Lint", description: "x".repeat(400), content: "" }]);
    const prompt = buildSkillsPrompt(skills, (s) => `/ws/.claude/skills/${s.dir}/SKILL.md`);
    assert.match(prompt, /^## Skills Library/);
    assert.match(prompt, /- \*\*Lint\*\* — x+… \(`\/ws\/\.claude\/skills\/lint\/SKILL\.md`\)/);
  });
});

describe("buildSkillsPrompt with allowUpdates", () => {
  it("explains .skill-updates.json, even when the library is empty", () => {
    const empty = buildSkillsPrompt([], () => "", { allowUpdates: true });
    assert.match(empty, /is empty/);
    assert.ok(empty.includes(SKILL_UPDATES_FILE));
    const skills = planAgentSkills([{ name: "Lint", description: "d", content: "" }]);
    assert.ok(!buildSkillsPrompt(skills, () => "p").includes(SKILL_UPDATES_FILE));
    assert.ok(buildSkillsPrompt(skills, () => "p", { allowUpdates: true }).includes(SKILL_UPDATES_FILE));
  });
});

describe("parseSkillUpdateRequests", () => {
  it("keeps valid entries and explains the bad ones", () => {
    const { requests, warnings } = parseSkillUpdateRequests(JSON.stringify([
      { skill: "obistack-demo-video", path: "./work/skills/obistack/SKILL.md" },
      { skill: "", path: "a.md" },
      { skill: "x", path: "../outside.md" },
      { skill: "y", path: "/etc/passwd" },
      { skill: "obistack-demo-video", path: "b.md" },
      "nope",
    ]));
    assert.deepEqual(requests, [{ skill: "obistack-demo-video", path: "work/skills/obistack/SKILL.md" }]);
    assert.equal(warnings.length, 5);
  });

  it("rejects bad JSON and non-arrays", () => {
    assert.equal(parseSkillUpdateRequests("{").requests.length, 0);
    assert.match(parseSkillUpdateRequests("{}").warnings[0], /JSON array/);
  });
});

describe("skillFieldsFromAgentFile", () => {
  it("round-trips a staged SKILL.md without doubling the heading", () => {
    const [skill] = planAgentSkills([{ name: "Demo Video", description: "Make demos.", content: "Step 1.\n\nStep 2." }]);
    assert.deepEqual(skillFieldsFromAgentFile(agentSkillFile(skill), "Demo Video"), {
      description: "Make demos.",
      content: "Step 1.\n\nStep 2.",
    });
  });

  it("keeps the current description when the frontmatter has none, and other headings", () => {
    assert.deepEqual(skillFieldsFromAgentFile("# Other\n\nBody", "Demo Video"), { content: "# Other\n\nBody" });
  });
});

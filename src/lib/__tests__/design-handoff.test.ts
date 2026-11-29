import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDesignHandoff, isDesignTask } from "../design-handoff";

const source = {
  id: "d1",
  title: "Habit tracker",
  description: "Design a habit tracking app",
  context: null,
  status: "completed",
  workload: "design",
  outputType: "design",
  workloadOptions: JSON.stringify({ fidelity: "hi-fi", brand: "Use Inter" }),
  repos: [{ alias: "app", url: "https://github.com/acme/app.git", branch: "main" }],
};

describe("design hand-off", () => {
  it("builds a coding draft with the design files as context", () => {
    const r = buildDesignHandoff(source, ["02-home.html", "index.html", "design-notes.md", "hero.png"]);
    assert.ok(r.ok);
    assert.equal(r.draft.workload, "coding");
    assert.equal(r.draft.outputType, "repository");
    assert.equal(r.draft.sourceTaskId, "d1");
    assert.deepEqual(r.draft.repos, source.repos);
    assert.deepEqual(r.draft.contextFiles.map((f) => f.path), ["design/design-notes.md", "design/index.html", "design/02-home.html"]);
    assert.match(r.draft.context, /Design a habit tracking app/);
    assert.match(r.draft.context, /Fidelity: High fidelity/);
    assert.match(r.draft.context, /Use Inter/);
    assert.match(r.draft.context, /design\/hero.png/);
  });
  it("refuses unfinished or non-design tasks", () => {
    assert.equal(buildDesignHandoff({ ...source, status: "running" }, ["a.html"]).ok, false);
    assert.equal(buildDesignHandoff({ ...source, workload: "coding", outputType: "file" }, ["a.html"]).ok, false);
    assert.equal(buildDesignHandoff(source, []).ok, false);
  });
  it("treats legacy outputType design tasks as design", () => {
    assert.equal(isDesignTask({ workload: "coding", outputType: "design" }), true);
  });
});

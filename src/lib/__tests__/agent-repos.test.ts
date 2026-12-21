import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildRepoCatalog, matchRepos, mentionedRepos, resolveActionRepos } from "../agent-repos";

const API = { url: "https://github.com/acme/api.git", alias: "api" };
const WEB = { url: "git@github.com:acme/web.git", alias: "web" };
const OTHER = { url: "https://github.com/other/api.git", alias: "api" };

describe("buildRepoCatalog", () => {
  it("merges URL forms of one repo and tells same-named repos apart", () => {
    const c = buildRepoCatalog([API], [{ url: "git@github.com:acme/api.git", alias: "x" }, WEB, OTHER]);
    assert.deepEqual(c.map((r) => r.alias), ["acme-api", "web", "other-api"]);
  });
});

describe("matchRepos / mentionedRepos", () => {
  it("matches names, owner/name and any URL form, and reports the rest", () => {
    assert.deepEqual(matchRepos(["API", "acme/web", "https://github.com/acme/web", "nope"], [API, WEB]), { repos: [API, WEB], unknown: ["nope"] });
  });
  it("finds whole-word mentions only", () => {
    assert.deepEqual(mentionedRepos("Document acme/api.", [API, WEB]), [API]);
    assert.deepEqual(mentionedRepos("Improve the website and web-hooks", [API, WEB]), []);
  });
});

describe("resolveActionRepos", () => {
  it("drops a task with only unknown repos and the tasks chained to it", () => {
    const r = resolveActionRepos(JSON.stringify({
      tasks: [
        { title: "a", repos: ["https://evil.test/x.git"] },
        { title: "b", dependsOnPrevious: true },
        { title: "c", repos: ["acme/api", "nope"] },
      ],
      proposals: [{ title: "p", repo: "WEB" }],
    }), [API, WEB]);
    const d = JSON.parse(r.raw);
    assert.deepEqual(d.tasks, [{ title: "c", repos: ["api"] }]);
    assert.equal(d.proposals[0].repo, "web");
    assert.equal(r.warnings.length, 3);
  });
  it("leaves unreadable input alone", () => {
    assert.deepEqual(resolveActionRepos("{oops", [API]), { raw: "{oops", warnings: [] });
  });
});

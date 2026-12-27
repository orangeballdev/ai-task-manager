// The branch settings on the agent create and edit screens: which typed repositories get them,
// the default shown for an unset field, and what the form sends (src/lib/agent-repo-form.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_REPO_SETTINGS, draftsOf, formRepos, previewSentence, repoEntries, repoSettingsView, type RepoSettingsDrafts } from "../agent-repo-form";
import { normalizeScope } from "../git-urls";

const APP = "https://github.com/acme/app.git";
const WEB = "https://github.com/acme/web.git";
const NEW = "https://github.com/acme/new.git";
const catalog = [{ url: APP, alias: "app" }, { url: WEB, alias: "web" }];
const saved = [{ url: APP, defaultBranch: "develop", defaultGitMode: "target" as const, defaultTargetBranch: "develop" }];
const key = normalizeScope;
const target = { baseBranch: "agent", afterCompletion: "target" as const, targetBranch: "agent" };

test("settings are offered for known names and URLs, once per repository", () => {
  assert.deepEqual(formRepos(`app, git@github.com:acme/app.git ${NEW} typo`, catalog).map((r) => r.name), ["app", "acme/new"]);
  assert.deepEqual(formRepos("", catalog), []);
});

test("an unset field shows the repository's default, else the one from Settings", () => {
  const [app, web] = formRepos("app web", catalog);
  assert.deepEqual(repoSettingsView(app, EMPTY_REPO_SETTINGS, saved, "main").inherited, { baseBranch: "develop", destination: "Push to develop", fromRepository: { baseBranch: true, destination: true } });
  assert.deepEqual(repoSettingsView(web, EMPTY_REPO_SETTINGS, saved, "main").inherited, { baseBranch: "main", destination: "New branch", fromRepository: { baseBranch: false, destination: false } });
});

test("the preview says what the settings lead to", () => {
  const [app] = formRepos("app", catalog);
  const sentence = (draft: Partial<typeof EMPTY_REPO_SETTINGS>) => {
    const { preview } = repoSettingsView(app, { ...EMPTY_REPO_SETTINGS, ...draft }, saved, "main");
    return preview && previewSentence(preview);
  };
  assert.equal(sentence(target), "Its tasks start from agent. When finished: push to agent.");
  // Only a base branch: the repository's default still sends the work to develop.
  assert.equal(sentence({ baseBranch: "agent" }), "Its tasks start from develop, the branch they push to; only its planning reads agent. When finished: push to develop.");
  assert.equal(sentence({ afterCompletion: "target" }), null);
});

test("create: names without settings are sent as typed, settings with the repository's URL", () => {
  const empty = { text: "", drafts: {} };
  assert.deepEqual(repoEntries(empty, { text: `app, ${WEB}`, drafts: {} }, catalog), ["app", WEB]);
  assert.deepEqual(repoEntries(empty, { text: `app web ${NEW}`, drafts: { [key(APP)]: target, [key(NEW)]: { ...EMPTY_REPO_SETTINGS, baseBranch: " x " } } }, catalog), [
    { url: APP, alias: "app", ...target },
    "web",
    { url: NEW, baseBranch: "x", afterCompletion: null },
  ]);
  assert.equal(repoEntries(empty, empty, catalog), undefined);
});

test("edit: only changed settings are sent, cleared ones as null, and a repository keeps its alias", () => {
  const current = [{ url: APP, alias: "backend", ...target }, { url: WEB, alias: "web" }];
  const before = { text: `${APP}, ${WEB}`, drafts: draftsOf(current) };
  const after = (text: string, drafts: RepoSettingsDrafts) => repoEntries(before, { text, drafts: { ...before.drafts, ...drafts } }, catalog, current);

  assert.equal(after(before.text, {}), undefined);
  // The list alone changed: the settings of the one that stays aren't mentioned, so they're kept.
  assert.deepEqual(after(APP, {}), [{ url: APP, alias: "backend" }]);
  // The settings alone changed.
  assert.deepEqual(after(before.text, { [key(APP)]: { ...EMPTY_REPO_SETTINGS, targetBranch: "agent" } }), [
    { url: APP, alias: "backend", baseBranch: null, afterCompletion: null },
    { url: WEB, alias: "web" },
  ]);
  // Mode target without a branch reaches the server, which refuses it.
  assert.deepEqual(after(APP, { [key(APP)]: { ...target, targetBranch: "" } }), [{ url: APP, alias: "backend", baseBranch: "agent", afterCompletion: "target", targetBranch: null }]);
});

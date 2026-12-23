// The Repositories page's cards (src/lib/repo-card.ts): a successful save collapses the card
// and its summary shows what was stored, a rejected or failed one leaves it open with the edits,
// and saving one card never touches another. The summary is rendered with react-dom/server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { SavedRepoRow } from "@/app/repositories/RepositoriesClient";
import {
  initRepoCard,
  isRepoDraftDirty,
  matchesRepoQuery,
  repoCardReducer,
  replaceSavedRepo,
  saveRepoDraft,
  type RepoCardState,
  type RepoDraftPatch,
  type RepoItem,
} from "../repo-card";

const api: RepoItem = { url: "https://github.com/acme/api.git", alias: "api", saved: true, defaultBranch: "main" };
const web: RepoItem = { url: "https://github.com/acme/web.git", alias: "web", saved: true };

/** An expanded card with these edits. */
function editing(repo: RepoItem, patch: RepoDraftPatch): RepoCardState {
  return repoCardReducer(repoCardReducer(initRepoCard(repo), { type: "toggle" }), { type: "edit", patch });
}

/** A fetch that records the request body and answers with `status` and `body(request)`. */
function fakeFetch(status: number, body: (sent: Record<string, unknown>) => unknown) {
  const sent: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(body(sent[sent.length - 1])), { status });
  }) as typeof fetch;
  return { fetchFn, sent };
}

/** What the page does with "Save changes": only an accepted save changes the card. */
async function save(card: RepoCardState, fetchFn: typeof fetch) {
  const result = await saveRepoDraft(card.repo, card.draft, fetchFn);
  return { result, card: result.ok ? repoCardReducer(card, { type: "saved", repo: result.repo }) : card };
}

const renderRow = (repo: RepoItem) =>
  renderToStaticMarkup(
    <SavedRepoRow repo={repo} onSaved={() => {}} onRemoved={() => {}} defaultBaseBranch="main" teams={[]} teamsLoaded />,
  );

test("a successful save collapses the card and its summary shows the new values", async () => {
  const before = editing(api, { alias: " backend ", git: { branch: "develop" } });
  assert.equal(before.open, true);
  const { fetchFn, sent } = fakeFetch(200, () => ({
    ok: true,
    repo: { url: api.url, alias: "backend", defaultBranch: "develop", defaultGitMode: null, defaultPriority: null, memoryEnabled: true },
  }));

  const { result, card } = await save(before, fetchFn);
  assert.equal(sent[0].url, api.url);
  assert.equal(sent[0].newUrl, undefined);
  assert.equal(sent[0].alias, "backend");
  assert.equal(sent[0].defaultBranch, "develop");
  assert.ok(result.ok);
  assert.equal(card.open, false);
  assert.equal(card.draft.alias, "backend");
  assert.equal(isRepoDraftDirty(card.draft, result.repo), false);

  const [shown] = replaceSavedRepo([api, web], api.url, result.repo);
  const html = renderRow(shown);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, />backend</);
  assert.match(html, />develop</);
  assert.doesNotMatch(html, /Save changes|Unsaved changes/);
});

test("a changed clone URL replaces the same entry in the list", async () => {
  const moved = "git@github.com:acme/api-v2.git";
  const { fetchFn, sent } = fakeFetch(200, (body) => ({ ok: true, repo: { url: body.newUrl, alias: body.alias } }));
  const { result, card } = await save(editing(api, { url: ` ${moved} ` }), fetchFn);
  assert.equal(sent[0].url, api.url);
  assert.equal(sent[0].newUrl, moved);
  assert.ok(result.ok);
  assert.equal(card.open, false);
  assert.deepEqual(replaceSavedRepo([web, api], api.url, result.repo).map((r) => r.url), [web.url, moved]);
});

test("a failed save keeps the card open with the edits and says why", async () => {
  const before = editing(api, { alias: "backend", context: "Run lint", advanced: { labels: ["infra"] } });
  const offline = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  const cases: [typeof fetch, RegExp][] = [
    [fakeFetch(409, () => ({ error: "Already saved as web" })).fetchFn, /^Already saved as web$/],
    [fakeFetch(409, () => ({})).fetchFn, /already uses that clone URL/],
    [fakeFetch(500, () => null).fetchFn, /^Failed to save$/],
    [offline, /Check your connection/],
  ];
  for (const [fetchFn, error] of cases) {
    const { result, card } = await save(before, fetchFn);
    assert.ok(!result.ok);
    assert.match(result.error, error);
    assert.equal(card.open, true);
    assert.deepEqual(card.draft, before.draft);
    assert.equal(isRepoDraftDirty(card.draft, api), true);
  }
});

test("validation errors keep the card open and send nothing", async () => {
  const invalid: [RepoDraftPatch, RegExp][] = [
    [{ url: "  " }, /can't be empty/],
    [{ git: { gitMode: "target", targetBranch: " " } }, /Enter the branch to push to/],
  ];
  for (const [patch, error] of invalid) {
    const { fetchFn, sent } = fakeFetch(200, () => ({ ok: true, repo: api }));
    const { result, card } = await save(editing(api, patch), fetchFn);
    assert.ok(!result.ok);
    assert.match(result.error, error);
    assert.equal(card.open, true);
    assert.equal(sent.length, 0);
  }
});

test("saving one card leaves other expanded cards and their unsaved edits alone", () => {
  const other = editing(web, { alias: "frontend", git: { branch: "next" } });
  const list = replaceSavedRepo([api, web], api.url, { ...api, alias: "backend" });
  assert.equal(list[1], web); // same object, so the other card has nothing to sync

  // Even when the whole list is fetched again (after a clone URL change, an add or a removal).
  const reloaded = { ...web, defaultModel: "opus" };
  const synced = repoCardReducer(other, { type: "sync", repo: reloaded });
  assert.equal(synced.open, true);
  assert.deepEqual(synced.draft, other.draft);

  // "Discard" then goes back to the reloaded values.
  assert.equal(repoCardReducer(synced, { type: "discard" }).draft.advanced.model, "opus");
});

test("a reloaded repo updates a card without unsaved edits, without collapsing it", () => {
  const card = repoCardReducer(editing(web, {}), { type: "sync", repo: { ...web, alias: "frontend" } });
  assert.equal(card.open, true);
  assert.equal(card.draft.alias, "frontend");
});

test("an edit to one advanced or git option keeps the others", () => {
  const { draft } = repoCardReducer(editing(api, { advanced: { effort: "high" }, git: { gitMode: "pr" } }), {
    type: "edit",
    patch: { advanced: { model: "opus" } },
  });
  assert.equal(draft.advanced.effort, "high");
  assert.equal(draft.advanced.model, "opus");
  assert.deepEqual(draft.git, { branch: "main", gitMode: "pr", targetBranch: "" });
});

test("the filter matches the name or the clone URL", () => {
  assert.equal(matchesRepoQuery(api, " ACME/api "), true);
  assert.equal(matchesRepoQuery(api, "web"), false);
  assert.equal(matchesRepoQuery(api, ""), true);
});

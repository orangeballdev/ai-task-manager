import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PREFERENCE_TOKEN_BUDGET,
  PR_TITLE_INSTRUCTION,
  extractPrTitle,
  stripPrTitleLine,
  MAX_PREFERENCES,
  PREFERENCE_SECTION_HEADER,
  bodyHash,
  buildPreferenceExtractionInput,
  classifyFeedback,
  detectPrEdit,
  isExplicitPreferenceStatement,
  isStyleSentence,
  parsePreferenceBudget,
  parsePreferenceReply,
  parsePreferencesEnabled,
  planPreferenceCap,
  planPreferenceUpdate,
  relevantCategories,
  selectPreferences,
  sumPreferenceStats,
  supersedes,
  taskOutputKinds,
  taskPreferenceStats,
  userPreferenceKey,
  type StoredPreference,
} from "../user-preferences";
import { estimateTokens } from "../repo-memory";

let seq = 0;
function pref(text: string, category: string, over: Partial<StoredPreference> = {}): StoredPreference {
  seq++;
  const t = new Date(Date.UTC(2026, 0, 1, 0, seq));
  return { id: `p${seq}`, text, category, source: "auto", useCount: 0, createdAt: t, updatedAt: t, ...over };
}

describe("style vs non-style feedback", () => {
  const style = [
    "Use conventional commits for the commit messages.",
    "The PR description is way too long, keep it to a few bullets.",
    "Keep summaries short.",
    "Please write commit messages in the imperative mood.",
    "Too verbose — fewer words please.",
    "No emoji in the PR title.",
    "Don't include a test plan section in the summary.",
  ];
  const code = [
    "The parser drops the last row of the CSV.",
    "This function is too long, split it up.",
    "Add a test for the empty-input case to the PR.",
    "Fix the bug in `parseDate` before merging.",
    "Rename the variable in utils.ts.",
    "The build fails on Node 20.",
  ];
  for (const s of style) test(`style: ${s}`, () => assert.equal(isStyleSentence(s), true));
  for (const s of code) test(`not style: ${s}`, () => assert.equal(isStyleSentence(s), false));

  test("mixed feedback keeps only the style sentences", () => {
    const c = classifyFeedback("The date parser is off by one in parse.ts. Also, keep the summary to 3 bullets.\nFix the failing test.");
    assert.equal(c.style, true);
    assert.equal(c.styleText, "Also, keep the summary to 3 bullets.");
  });

  test("pure code feedback is not a style signal (no extraction input at all)", () => {
    const c = classifyFeedback("The endpoint returns 500 for an empty body. Handle null in the handler.");
    assert.deepEqual(c, { style: false, styleText: "" });
    assert.equal(buildPreferenceExtractionInput({ kind: "review_feedback", text: "The endpoint returns 500 for an empty body." }), null);
  });

  test("the style text is capped", () => {
    const long = Array.from({ length: 60 }, () => "Keep the summary shorter.").join(" ");
    assert.ok(classifyFeedback(long).styleText.length <= 700);
  });

  test("explicit chat statements need a standing rule about style", () => {
    assert.equal(isExplicitPreferenceStatement("Always keep summaries short"), true);
    assert.equal(isExplicitPreferenceStatement("From now on use conventional commits for commit messages."), true);
    assert.equal(isExplicitPreferenceStatement("Keep the summary short for this one"), false);
    assert.equal(isExplicitPreferenceStatement("Always validate input in the handler function"), false);
  });
});

describe("parsing the extraction reply", () => {
  test("keeps style preferences, drops code facts and task-specific items", () => {
    const out = parsePreferenceReply(
      'Here: [{"preference":"Use Conventional Commits in commit messages.","category":"commit"},' +
      '{"preference":"Run pnpm lint before every build.","category":"general"},' +
      '{"preference":"Link #123 in this PR","category":"pr"},' +
      '{"preference":"Keep the final summary under 5 bullets.","category":"weird"}]',
    );
    assert.deepEqual(out.map((p) => p.category), ["commit", "summary"]);
    assert.equal(out.length, 2);
  });
  test("garbage yields nothing", () => {
    assert.deepEqual(parsePreferenceReply("no json"), []);
    assert.deepEqual(parsePreferenceReply("[oops"), []);
  });
});

describe("consolidation", () => {
  test("a re-statement merges, keeping the newer wording", () => {
    const old = pref("Keep the final summary short.", "summary");
    const plan = planPreferenceUpdate([old], [{ text: "Keep the final summary short and plain.", category: "summary" }]);
    assert.equal(plan.add.length, 0);
    assert.deepEqual(plan.merge, [{ id: old.id, text: "Keep the final summary short and plain.", useCount: 1 }]);
  });

  test("conflict: a newer preference on the same topic overrides the older one", () => {
    const short = pref("Keep summaries short.", "summary");
    const bullets = pref("Use bullet lists in summaries.", "summary");
    const plan = planPreferenceUpdate([short, bullets], [{ text: "Write detailed summaries with full context.", category: "summary" }]);
    assert.deepEqual(plan.remove, [short.id]);
    assert.equal(plan.add[0].text, "Write detailed summaries with full context.");
  });

  test("conflict: opposite polarity overrides, even a user-written one (newest wins)", () => {
    const yes = pref("Include a test plan section in the PR description.", "pr", { source: "user" });
    const plan = planPreferenceUpdate([yes], [{ text: "Don't include a test plan section in the PR description.", category: "pr" }]);
    assert.deepEqual(plan.remove, [yes.id]);
    assert.equal(plan.add.length, 1);
  });

  test("different categories never conflict", () => {
    assert.equal(supersedes({ text: "Keep commit messages short.", category: "commit" }, { text: "Write detailed summaries.", category: "summary" }), null);
  });

  test("hard cap: the profile never exceeds the cap; oldest auto preferences go first", () => {
    const existing = Array.from({ length: MAX_PREFERENCES }, (_, i) => pref(`Distinct preference number ${"abcdefghijklmnopqrstuvwxyz"[i]}${i} wording`, "general", { source: i === 0 ? "user" : "auto" }));
    const plan = planPreferenceUpdate(existing, [{ text: "Never add emoji to anything.", category: "tone" }]);
    assert.equal(existing.length - plan.remove.length + plan.add.length, MAX_PREFERENCES);
    // existing[0] is the oldest but user-written; the oldest auto one (existing[1]) goes.
    assert.deepEqual(plan.remove, [existing[1].id]);
  });

  test("planPreferenceCap trims an over-full profile", () => {
    const existing = Array.from({ length: MAX_PREFERENCES + 3 }, (_, i) => pref(`Unique rule ${i} ${"qwertyuiopasdfghjklzxcvbnm"[i]}zz`, "general"));
    const ids = planPreferenceCap(existing);
    assert.equal(ids.length, 3);
    assert.deepEqual(ids, existing.slice(0, 3).map((p) => p.id));
  });
});

describe("injection", () => {
  const profile = () => [
    pref("Use Conventional Commits (feat:, fix:) in the imperative.", "commit"),
    pref("Title PRs like a changelog line; body = Why / What / Testing.", "pr"),
    pref("Keep the final summary under 5 bullet points.", "summary"),
    pref("Plain and direct; no emoji.", "tone"),
    pref("Never mention that you are an AI.", "general"),
  ];

  test("only categories relevant to the task's outputs are injected", () => {
    const noPush = relevantCategories(taskOutputKinds({ hasRepos: false, outputType: "result" }));
    const sel = selectPreferences(profile(), noPush, 400);
    assert.ok(!sel.section.includes("Commit messages"));
    assert.ok(!sel.section.includes("Pull requests"));
    assert.ok(sel.section.includes("Final summary"));

    const pushNoPr = relevantCategories(taskOutputKinds({ hasRepos: true, outputType: "repository", createPR: false }));
    assert.ok(selectPreferences(profile(), pushNoPr, 400).section.includes("Commit messages"));
    assert.ok(!selectPreferences(profile(), pushNoPr, 400).section.includes("Pull requests"));

    const pushPr = relevantCategories(taskOutputKinds({ hasRepos: true, outputType: "repository", createPR: true }));
    const all = selectPreferences(profile(), pushPr, 400);
    assert.equal(all.ids.length, 5);
    assert.ok(all.section.startsWith(PREFERENCE_SECTION_HEADER));
    assert.ok(all.section.indexOf("Commit messages") < all.section.indexOf("Final summary"));
  });

  test("read-only and review-only tasks get no commit/PR preferences", () => {
    assert.deepEqual(taskOutputKinds({ hasRepos: true, createPR: true, readOnly: true }), { commits: false, pr: false });
    assert.deepEqual(taskOutputKinds({ hasRepos: true, createPR: true, reviewOnly: true }), { commits: false, pr: false });
  });

  test("the injected section never exceeds the budget", () => {
    const many = Array.from({ length: MAX_PREFERENCES }, (_, i) => pref(`Preference ${i}: ${"x".repeat(100)}`, ["commit", "pr", "summary", "tone", "general"][i % 5]));
    for (const budget of [10, 30, 60, 100, 150, DEFAULT_PREFERENCE_TOKEN_BUDGET, 500]) {
      const sel = selectPreferences(many, ["commit", "pr", "summary", "tone", "general"], budget);
      assert.ok(sel.tokens <= budget, `budget ${budget}: ${sel.tokens}`);
      assert.equal(sel.tokens, estimateTokens(sel.section));
    }
    assert.deepEqual(selectPreferences(many, ["summary"], 10), { section: "", ids: [], tokens: 0 });
  });

  test("a zero budget or no preferences injects nothing", () => {
    assert.equal(selectPreferences(profile(), ["summary"], 0).section, "");
    assert.equal(selectPreferences([], ["summary"], 200).section, "");
  });

  test("the toggle is on unless switched off", () => {
    assert.equal(parsePreferencesEnabled(null), true);
    assert.equal(parsePreferencesEnabled("true"), true);
    assert.equal(parsePreferencesEnabled("false"), false);
  });

  test("budget parsing", () => {
    assert.equal(parsePreferenceBudget(null), DEFAULT_PREFERENCE_TOKEN_BUDGET);
    assert.equal(parsePreferenceBudget("0"), 0);
    assert.equal(parsePreferenceBudget("abc"), DEFAULT_PREFERENCE_TOKEN_BUDGET);
    assert.equal(parsePreferenceBudget("99999"), 1000);
  });

  test("sign-in off maps to the shared local profile", () => {
    assert.equal(userPreferenceKey(null), "local");
    assert.equal(userPreferenceKey("u1"), "u1");
  });
});

describe("PR title from the final message", () => {
  test("the PR-title instruction is added only when PR preferences are injected", () => {
    const pr = [pref("Title PRs like a changelog line.", "pr"), pref("Keep summaries short.", "summary")];
    assert.ok(selectPreferences(pr, ["commit", "pr", "summary"], 200).section.includes(PR_TITLE_INSTRUCTION));
    assert.ok(!selectPreferences(pr, ["summary"], 200).section.includes(PR_TITLE_INSTRUCTION));
  });
  test("extracts and strips the PR title line", () => {
    const msg = "PR title: feat(export): add CSV export\n\nAdded the export button.";
    assert.equal(extractPrTitle(msg), "feat(export): add CSV export");
    assert.equal(extractPrTitle("**PR title:** `fix: x`"), "fix: x");
    assert.equal(extractPrTitle("No title here"), null);
    assert.equal(stripPrTitleLine(msg), "Added the export button.");
  });
});

describe("edit detection", () => {
  test("a changed PR title or body is an edit signal, once", () => {
    const snap = { title: "Add CSV export", bodyHash: bodyHash("body") };
    assert.deepEqual(detectPrEdit(snap, { title: "feat: add CSV export", body: "body" }), { kind: "output_edit", what: "pr_title", before: "Add CSV export", after: "feat: add CSV export" });
    assert.equal(detectPrEdit(snap, { title: "Add CSV export", body: "body" }), null);
    assert.equal(detectPrEdit(snap, { title: "Add CSV export", body: "new body" })?.kind, "output_edit");
    assert.equal(detectPrEdit({ ...snap, learned: true }, { title: "other", body: "x" }), null);
    assert.equal(detectPrEdit(null, { title: "other" }), null);
  });
  test("an edit always produces extraction input", () => {
    assert.ok(buildPreferenceExtractionInput({ kind: "output_edit", what: "pr_title", before: "a", after: "feat: a" })?.includes("Before:"));
  });
});

describe("measurement", () => {
  test("taskPreferenceStats is null when untouched, reports injection and extraction apart", () => {
    assert.equal(taskPreferenceStats({}), null);
    const s = taskPreferenceStats({ preferenceTokens: 64, preferenceIds: '["a"]', preferenceExtractionInputTokens: 210, preferenceExtractionOutputTokens: 40, preferenceExtractionCost: 0.00031234 });
    assert.deepEqual(s, { injectedTokens: 64, injectedPreferenceIds: ["a"], extraction: { inputTokens: 210, outputTokens: 40, estimatedCostUsd: 0.0003 } });
  });
  test("sumPreferenceStats", () => {
    const s = sumPreferenceStats([{ preferenceTokens: 60 }, { preferenceTokens: 40, preferenceExtractionInputTokens: 100, preferenceExtractionOutputTokens: 10, preferenceExtractionCost: 0.001 }, {}]);
    assert.equal(s.injectedTokens, 100);
    assert.equal(s.avgInjectedTokens, 50);
    assert.equal(s.extraction.tasks, 1);
  });
});

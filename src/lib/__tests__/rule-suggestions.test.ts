// Rule suggestions — pure rules: keyword signatures, grouping, threshold / resurfacing, the
// draft reply, destination choice and merging a rule into existing text without duplicates.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CONTEXT_WARN_CHARS,
  DEFAULT_SUGGESTION_THRESHOLD,
  SKILL_RULES_HEADING,
  addKeywordCounts,
  buildDraftInput,
  contextSizeWarning,
  fallbackDraft,
  feedbackKeywords,
  groupSimilarity,
  mergeRuleIntoText,
  newSkillName,
  normalizeRuleText,
  parseDraftReply,
  parseThreshold,
  pickGroup,
  recommendDestination,
  resurfaceAt,
  shouldDraft,
  splitFeedbackItems,
  suggestionView,
  type GroupSignature,
} from "../rule-suggestions";

/** Runs items through grouping the way the store does, returning group id per item. */
function groupAll(texts: string[]): { assignments: string[]; groups: GroupSignature[] } {
  const groups: GroupSignature[] = [];
  const assignments: string[] = [];
  for (const t of texts) {
    const kw = feedbackKeywords(t);
    let id = pickGroup(kw, groups);
    if (!id) {
      id = `g${groups.length + 1}`;
      groups.push({ id, keywordCounts: {}, signalCount: 0 });
    }
    const g = groups.find((x) => x.id === id)!;
    g.keywordCounts = addKeywordCounts(g.keywordCounts, kw);
    g.signalCount++;
    assignments.push(id);
  }
  return { assignments, groups };
}

describe("signatures", () => {
  it("drops review chatter and stems variants together", () => {
    assert.deepEqual(feedbackKeywords("Please remove the emojis from the commit message again"), ["commit", "emoji", "message"]);
    assert.deepEqual(feedbackKeywords("Don't add emoji to commit messages."), ["commit", "emoji", "message"]);
    // linter/lint and pushing/push share a stem
    assert.deepEqual(feedbackKeywords("Run the linter before pushing"), ["lint", "push", "run"]);
  });

  it("splits a comment into items and skips ones with too few keywords", () => {
    const items = splitFeedbackItems("Looks good.\n- Run pnpm lint before committing.\n- The button colour is wrong on mobile. Also update the changelog entry.");
    assert.deepEqual(items.map((i) => i.text), ["Run pnpm lint before committing.", "The button colour is wrong on mobile.", "Also update the changelog entry."]);
  });

  it("ignores headings and code fences, de-duplicates and caps items", () => {
    const items = splitFeedbackItems("## Requested changes\n```\nRun lint lint\n```\nRun lint first.\nRun lint first.\n" + Array.from({ length: 10 }, (_, i) => `Topic${i} alpha${i} beta${i}.`).join("\n"));
    assert.equal(items.length, 5);
    assert.equal(items[0].text, "Run lint first.");
  });

  it("drops ids and numbers from the signature", () => {
    assert.deepEqual(feedbackKeywords("Revert 3f9a2c1d4e change on line 42 in prisma schema"), ["line", "prisma", "revert", "schema"]);
  });
});

describe("grouping", () => {
  it("groups similar feedback and keeps different topics apart", () => {
    const { assignments } = groupAll([
      "Don't add emoji to commit messages.",
      "Run the linter before pushing.",
      "Please remove the emojis from the commit message again",
      "You forgot to run lint again before you pushed",
      "No emoji in commit messages please",
      "Use the shadcn Button component, not a raw button element",
    ]);
    assert.equal(assignments[0], assignments[2]);
    assert.equal(assignments[0], assignments[4]);
    assert.equal(assignments[1], assignments[3]);
    assert.notEqual(assignments[0], assignments[1]);
    assert.notEqual(assignments[5], assignments[0]);
    assert.notEqual(assignments[5], assignments[1]);
  });

  it("needs at least two shared keywords", () => {
    const g: GroupSignature = { id: "g", keywordCounts: { test: 1, flaky: 1 }, signalCount: 1 };
    assert.equal(pickGroup(["test", "coverage"], [g]), null);
    assert.equal(groupSimilarity(["test", "flaky", "retry"], g).shared, 2);
    assert.equal(pickGroup(["test", "flaky", "retry"], [g]), "g");
  });

  it("matches against the group's core, not every keyword ever seen", () => {
    let counts = {};
    for (const t of ["commit emoji message", "commit emoji subject", "commit emoji body", "commit emoji wording"]) counts = addKeywordCounts(counts, t.split(" "));
    const g = { id: "g", keywordCounts: counts, signalCount: 4 };
    // "subject" appears once in four items: not core, so it alone doesn't attract unrelated feedback
    assert.equal(pickGroup(["subject", "line", "length"], [g]), null);
    assert.equal(pickGroup(["commit", "emoji"], [g]), "g");
  });

  it("can exclude a group (one comment counts once per group)", () => {
    const g: GroupSignature = { id: "g", keywordCounts: { lint: 1, run: 1 }, signalCount: 1 };
    assert.equal(pickGroup(["lint", "run"], [g], new Set(["g"])), null);
  });
});

describe("threshold", () => {
  it("drafts a collecting group only once it reaches the threshold of distinct tasks", () => {
    assert.equal(DEFAULT_SUGGESTION_THRESHOLD, 3);
    assert.equal(shouldDraft({ status: "collecting", taskCount: 2, dismissedAtCount: null }, 3), false);
    assert.equal(shouldDraft({ status: "collecting", taskCount: 3, dismissedAtCount: null }, 3), true);
    assert.equal(shouldDraft({ status: "collecting", taskCount: 4, dismissedAtCount: null }, 5), false);
  });

  it("never re-drafts pending or accepted groups", () => {
    assert.equal(shouldDraft({ status: "pending", taskCount: 10, dismissedAtCount: null }, 3), false);
    assert.equal(shouldDraft({ status: "accepted", taskCount: 50, dismissedAtCount: null }, 3), false);
  });

  it("keeps a dismissed group suppressed until it grows a lot", () => {
    assert.equal(resurfaceAt(3), 6);
    assert.equal(resurfaceAt(10), 20);
    assert.equal(resurfaceAt(1), 4);
    assert.equal(shouldDraft({ status: "dismissed", taskCount: 5, dismissedAtCount: 3 }, 3), false);
    assert.equal(shouldDraft({ status: "dismissed", taskCount: 6, dismissedAtCount: 3 }, 3), true);
  });

  it("clamps the configured threshold", () => {
    assert.equal(parseThreshold(null), 3);
    assert.equal(parseThreshold("1"), 2);
    assert.equal(parseThreshold("7"), 7);
    assert.equal(parseThreshold("999"), 20);
    assert.equal(parseThreshold("abc"), 3);
  });

  it("shows a snoozed suggestion as snoozed until the snooze runs out", () => {
    const now = new Date("2026-12-20T00:00:00Z");
    assert.equal(suggestionView({ status: "pending", snoozedUntil: new Date("2026-12-25T00:00:00Z") }, now), "snoozed");
    assert.equal(suggestionView({ status: "pending", snoozedUntil: new Date("2026-12-19T00:00:00Z") }, now), "pending");
    assert.equal(suggestionView({ status: "dismissed", snoozedUntil: null }, now), "dismissed");
  });
});

describe("drafting", () => {
  it("caps and de-duplicates the draft input", () => {
    const long = "x".repeat(1000);
    const input = buildDraftInput(["Run lint.", "run lint.", long, "a b", "c d", "e f", "g h", "i j"]);
    assert.equal(input.split("\n").length, 6); // header + 5 comments
    assert.ok(input.length < 5 * 260 + 40);
  });

  it("parses the reply, normalising the rule to a short imperative sentence", () => {
    const d = parseDraftReply('```json\n{"rule": "please always run pnpm lint before committing", "title": "Lint before commit", "howto": false}\n```');
    assert.deepEqual(d, { rule: "Always run pnpm lint before committing.", title: "Lint before commit", howto: false });
    assert.equal(parseDraftReply("no json"), null);
    assert.equal(parseDraftReply('{"rule": "Fix https://x.y/1 in this PR"}'), null);
    assert.ok(normalizeRuleText("You should " + "word ".repeat(80)).length <= 200);
    assert.equal(normalizeRuleText("you forgot to run lint before pushing"), "Run lint before pushing.");
  });

  it("falls back to the most representative comment", () => {
    const d = fallbackDraft(["Don't add emoji to commit messages.", "No emoji in commit messages please", "Remove the emoji from the commit message, it's in https://x.y"]);
    assert.match(d.rule, /emoji/i);
    assert.doesNotMatch(d.rule, /https/);
  });
});

describe("destination", () => {
  const savedRepos = new Map([["github.com/acme/api", "https://github.com/acme/api.git"]]);
  const base = { styleShare: 0, howto: false, savedRepos, skills: [], core: ["lint", "run"], title: "Lint before push", preferencesEnabled: true };

  it("one saved repo → its default context", () => {
    const d = recommendDestination({ ...base, memberRepoKeys: [["github.com/acme/api"], ["github.com/acme/api"], ["github.com/acme/api"]] });
    assert.equal(d.destination, "repo_context");
    assert.equal(d.repoUrl, "https://github.com/acme/api.git");
  });

  it("several repos → a new skill, or an existing manual one on the same topic", () => {
    const repos = [["github.com/acme/api"], ["github.com/acme/web"], ["github.com/acme/api"]];
    const d = recommendDestination({ ...base, memberRepoKeys: repos });
    assert.deepEqual([d.destination, d.skillName], ["skill", "lint-before-push"]);
    const e = recommendDestination({ ...base, memberRepoKeys: repos, skills: [{ name: "lint-and-run-checks", description: "How to run lint", source: "manual" }] });
    assert.equal(e.skillName, "lint-and-run-checks");
    // git skills are read-only: never appended to
    const f = recommendDestination({ ...base, memberRepoKeys: repos, skills: [{ name: "lint-and-run-checks", description: "How to run lint", source: "git" }] });
    assert.equal(f.skillName, "lint-before-push");
  });

  it("a how-to goes to a skill even on one repo; an unsaved repo can't take context", () => {
    assert.equal(recommendDestination({ ...base, howto: true, memberRepoKeys: [["github.com/acme/api"]] }).destination, "skill");
    assert.equal(recommendDestination({ ...base, memberRepoKeys: [["github.com/acme/other"]] }).destination, "skill");
  });

  it("output style → preferences (when that feature is on)", () => {
    assert.equal(recommendDestination({ ...base, styleShare: 0.7, memberRepoKeys: [["github.com/acme/api"]] }).destination, "preference");
    assert.equal(recommendDestination({ ...base, styleShare: 0.7, preferencesEnabled: false, memberRepoKeys: [["github.com/acme/api"]] }).destination, "repo_context");
  });

  it("makes new skill names unique", () => {
    assert.equal(newSkillName("Lint before push!", new Set(["lint-before-push"])), "lint-before-push-2");
    assert.equal(newSkillName("", new Set()), "review-rule");
  });
});

describe("merging", () => {
  it("appends a bullet, leaves an identical rule alone and rewords a near-duplicate", () => {
    assert.deepEqual(mergeRuleIntoText("", "Run pnpm lint before pushing."), { text: "- Run pnpm lint before pushing.", outcome: "added", replaced: null });
    const ctx = "This is a Next.js app.\n\n- Use pnpm, not npm.";
    const a = mergeRuleIntoText(ctx, "Run pnpm lint before pushing.");
    assert.equal(a.text, "This is a Next.js app.\n\n- Use pnpm, not npm.\n- Run pnpm lint before pushing.");
    assert.equal(mergeRuleIntoText(a.text, "run pnpm lint before pushing").outcome, "unchanged");
    const r = mergeRuleIntoText(a.text, "Run pnpm lint before pushing any commit.");
    assert.equal(r.outcome, "replaced");
    assert.equal(r.text.split("\n").filter((l) => /lint/.test(l)).length, 1);
    assert.match(r.text, /- Run pnpm lint before pushing any commit\./);
    assert.equal(mergeRuleIntoText("Some prose.", "Use pnpm.").text, "Some prose.\n\n- Use pnpm.");
  });

  it("puts skill rules under their heading", () => {
    const first = mergeRuleIntoText("# Lint\n\nRun the linter.", "Run pnpm lint before pushing.", SKILL_RULES_HEADING);
    assert.equal(first.text, `# Lint\n\nRun the linter.\n\n${SKILL_RULES_HEADING}\n\n- Run pnpm lint before pushing.`);
    const second = mergeRuleIntoText(`${first.text}\n\n## Other\n\nText`, "Never commit generated Prisma client files.", SKILL_RULES_HEADING);
    assert.match(second.text, /- Run pnpm lint before pushing\.\n- Never commit generated Prisma client files\.\n\n## Other/);
  });

  it("warns when the default context gets large", () => {
    assert.equal(contextSizeWarning("short"), null);
    assert.match(contextSizeWarning("x".repeat(CONTEXT_WARN_CHARS + 1))!, /sent with every task/);
  });
});

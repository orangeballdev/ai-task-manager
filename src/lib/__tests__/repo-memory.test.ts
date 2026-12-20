import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MEMORY_TOKEN_BUDGET,
  EMPTY_SELECTION,
  EXTRACTION_INPUT_CAPS,
  MAX_ACTIVE_LESSONS,
  MAX_LESSON_CHARS,
  MEMORY_SECTION_HEADER,
  buildExtractionInput,
  contradicts,
  estimateTokens,
  injectionLogLine,
  isTaskSpecific,
  lessonSimilarity,
  normalizeCategory,
  normalizeLessonText,
  parseExtractionReply,
  parseMemoryBudget,
  planArchival,
  planConsolidation,
  planExtraction,
  selectLessons,
  sumMemoryStats,
  taskMemoryStats,
  type StoredLesson,
} from "../repo-memory";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

let seq = 0;
function lesson(text: string, over: Partial<StoredLesson> = {}): StoredLesson {
  seq++;
  return {
    id: over.id ?? `m${seq}`,
    text,
    category: "gotcha",
    confidence: 0.5,
    useCount: 0,
    pinned: false,
    source: "auto",
    status: "active",
    sourceTaskIds: ["t0"],
    createdAt: new Date(NOW.getTime() - 10 * DAY),
    lastUsedAt: null,
    ...over,
  };
}

describe("planExtraction — only at meaningful moments", () => {
  const base = { hasRepos: true };

  test("a review requesting changes with feedback triggers", () => {
    assert.equal(planExtraction({ ...base, kind: "changes_requested", feedback: "Run the linter first" }), "changes_requested");
  });

  test("a change request without feedback does not", () => {
    assert.equal(planExtraction({ ...base, kind: "changes_requested", feedback: "  " }), null);
  });

  test("approval only triggers after changes were requested", () => {
    assert.equal(planExtraction({ ...base, kind: "approved", changeRequestCount: 0 }), null);
    assert.equal(planExtraction({ ...base, kind: "approved" }), null);
    assert.equal(planExtraction({ ...base, kind: "approved", changeRequestCount: 2 }), "approved_after_changes");
  });

  test("a completion only triggers when it fixes an earlier failure", () => {
    assert.equal(planExtraction({ ...base, kind: "completed", failedAttempts: 0 }), null);
    assert.equal(planExtraction({ ...base, kind: "completed", failedAttempts: 1 }), "fixed_after_failure");
  });

  test("tasks without repos and review-only tickets never trigger", () => {
    assert.equal(planExtraction({ hasRepos: false, kind: "changes_requested", feedback: "x" }), null);
    assert.equal(planExtraction({ ...base, reviewOnly: true, kind: "approved", changeRequestCount: 3 }), null);
  });
});

describe("extraction input and reply", () => {
  test("input is capped regardless of how long the feedback/summary are", () => {
    const huge = "x ".repeat(20_000);
    const msg = buildExtractionInput({ trigger: "changes_requested", title: huge, feedback: huge, prSummary: huge, diffStat: huge, errors: huge });
    const cap = Object.values(EXTRACTION_INPUT_CAPS).reduce((a, b) => a + b, 0) + 400;
    assert.ok(msg.length <= cap, `${msg.length} > ${cap}`);
    assert.ok(estimateTokens(msg) < 1000);
  });

  test("parses at most 3 lessons, tolerating a code fence, normalising categories", () => {
    const reply = "```json\n" + JSON.stringify([
      { lesson: "Run pnpm lint before committing.", category: "build" },
      { lesson: "UI uses shadcn/ui; don't add MUI.", category: "dependencies" },
      { lesson: "Keep API handlers thin; put logic in src/lib.", category: "architecture" },
      { lesson: "Use the shared fetchJson helper for API calls.", category: "style" },
    ]) + "\n```";
    const out = parseExtractionReply(reply);
    assert.equal(out.length, 3);
    assert.equal(out[0].category, "build/test");
    assert.equal(out[1].category, "dependencies");
  });

  test("drops task-specific, too-short and duplicate lessons; [] and junk yield nothing", () => {
    const out = parseExtractionReply(JSON.stringify([
      { lesson: "Fix the bug in #123 before merging", category: "process" },
      { lesson: "See https://example.com/x for details", category: "gotcha" },
      { lesson: "short", category: "gotcha" },
      { lesson: "Run pnpm lint before committing.", category: "build/test" },
      { lesson: "Always run pnpm lint before committing!", category: "build/test" },
    ]));
    assert.deepEqual(out.map((l) => l.text), ["Run pnpm lint before committing."]);
    assert.deepEqual(parseExtractionReply("[]"), []);
    assert.deepEqual(parseExtractionReply("Nothing reusable here."), []);
    assert.deepEqual(parseExtractionReply("[not json"), []);
  });

  test("lesson text is one line and hard-capped", () => {
    const t = normalizeLessonText(`- ${"word ".repeat(100)}`);
    assert.ok(t.length <= MAX_LESSON_CHARS);
    assert.ok(!t.includes("\n"));
    assert.ok(!t.startsWith("-"));
  });

  test("task-specific detector", () => {
    assert.ok(isTaskSpecific("Revert commit 3f9a2b1c4d5e6f7a"));
    assert.ok(isTaskSpecific("In this PR, rename the button"));
    assert.ok(!isTaskSpecific("Run npm run lint before committing."));
  });

  test("normalizeCategory falls back to gotcha", () => {
    assert.equal(normalizeCategory("whatever"), "gotcha");
    assert.equal(normalizeCategory("style"), "style");
  });
});

describe("consolidation — de-duplicate, merge, replace", () => {
  test("a near-duplicate merges into the existing lesson: confidence and useCount bump, no insert", () => {
    const existing = [lesson("Run pnpm lint before committing.", { id: "a", confidence: 0.5, useCount: 2 })];
    const plan = planConsolidation(existing, [{ text: "Always run pnpm lint before committing", category: "build/test" }], "t9");
    assert.equal(plan.add.length, 0);
    assert.equal(plan.merge.length, 1);
    assert.equal(plan.merge[0].id, "a");
    assert.equal(plan.merge[0].confidence, 0.65);
    assert.equal(plan.merge[0].useCount, 3);
    assert.deepEqual(plan.merge[0].sourceTaskIds, ["t0", "t9"]);
  });

  test("confidence never exceeds 1", () => {
    const plan = planConsolidation([lesson("Run pnpm lint before committing.", { id: "a", confidence: 0.95 })], [{ text: "Run pnpm lint before committing.", category: "build/test" }], "t1");
    assert.equal(plan.merge[0].confidence, 1);
  });

  test("an unrelated lesson is added", () => {
    const plan = planConsolidation([lesson("Run pnpm lint before committing.")], [{ text: "UI uses shadcn/ui; don't add MUI.", category: "dependencies" }], "t1");
    assert.equal(plan.add.length, 1);
    assert.equal(plan.merge.length, 0);
  });

  test("a contradicting lesson replaces the old auto lesson", () => {
    assert.ok(contradicts("Use yarn to install dependencies.", "Don't use yarn to install dependencies; use pnpm."));
    const plan = planConsolidation([lesson("Use yarn to install dependencies.", { id: "old" })], [{ text: "Don't use yarn to install dependencies; use pnpm.", category: "dependencies" }], "t1");
    assert.deepEqual(plan.replace, ["old"]);
    assert.equal(plan.add.length, 1);
  });

  test("a user-written or pinned lesson is never replaced by an extraction", () => {
    for (const over of [{ source: "user" }, { pinned: true }]) {
      const plan = planConsolidation([lesson("Use yarn to install dependencies.", { id: "keep", ...over })], [{ text: "Don't use yarn to install dependencies; use pnpm.", category: "dependencies" }], "t1");
      assert.deepEqual(plan.replace, []);
      assert.equal(plan.add.length, 0);
    }
  });

  test("archived lessons are ignored", () => {
    const plan = planConsolidation([lesson("Run pnpm lint before committing.", { status: "archived" })], [{ text: "Run pnpm lint before committing.", category: "build/test" }], "t1");
    assert.equal(plan.add.length, 1);
  });

  test("similarity is symmetric and 0 for nothing in common", () => {
    assert.equal(lessonSimilarity("Run pnpm lint", "pnpm lint run"), 1);
    assert.equal(lessonSimilarity("Run pnpm lint", "Prefer server components"), 0);
  });
});

describe("cap and archival", () => {
  test("nothing archived at or under the cap", () => {
    const ls = Array.from({ length: MAX_ACTIVE_LESSONS }, (_, i) => lesson(`Lesson number ${i} about topic${i}`));
    assert.deepEqual(planArchival(ls, NOW), []);
  });

  test("over the cap, the lowest-value lessons (low confidence, long unused) go first", () => {
    const strong = Array.from({ length: 4 }, (_, i) => lesson(`Strong ${i}`, { id: `s${i}`, confidence: 0.9, lastUsedAt: new Date(NOW.getTime() - DAY), useCount: 10 }));
    const weak = lesson("Weak", { id: "weak", confidence: 0.2, lastUsedAt: new Date(NOW.getTime() - 200 * DAY) });
    const stale = lesson("Stale", { id: "stale", confidence: 0.5, lastUsedAt: new Date(NOW.getTime() - 120 * DAY) });
    const archived = planArchival([...strong, weak, stale], NOW, 4);
    assert.deepEqual(archived.sort(), ["stale", "weak"]);
  });

  test("pinned lessons are never archived", () => {
    const pinned = lesson("Pinned weak", { id: "p", pinned: true, confidence: 0.1, lastUsedAt: new Date(NOW.getTime() - 400 * DAY) });
    const others = Array.from({ length: 3 }, (_, i) => lesson(`Other ${i}`, { id: `o${i}`, confidence: 0.8 }));
    const archived = planArchival([pinned, ...others], NOW, 3);
    assert.ok(!archived.includes("p"));
    assert.equal(archived.length, 1);
  });

  test("user-written lessons outrank equally weak auto lessons", () => {
    const user = lesson("Mine", { id: "u", source: "user", confidence: 0.3 });
    const auto = lesson("Auto", { id: "a", confidence: 0.3 });
    assert.deepEqual(planArchival([user, auto], NOW, 1), ["a"]);
  });
});

describe("budgeted selection", () => {
  const many = Array.from({ length: 60 }, (_, i) =>
    lesson(`Lesson ${i}: run the ${["lint", "tests", "build", "formatter"][i % 4]} for module${i} before committing changes.`, {
      id: `l${i}`, confidence: (i % 10) / 10, category: i % 2 ? "build/test" : "style",
    }));

  test("injection never exceeds the budget, for any budget", () => {
    for (const budget of [0, 1, 10, 20, 25, 50, 100, 200, 400, 1000, 4000]) {
      for (const pinnedCount of [0, 3, 60]) {
        const ls = many.map((l, i) => ({ ...l, pinned: i < pinnedCount }));
        const sel = selectLessons(ls, "Fix the failing tests in the build", budget);
        assert.ok(sel.tokens <= budget, `budget ${budget}, pinned ${pinnedCount}: ${sel.tokens}`);
        assert.equal(sel.tokens, estimateTokens(sel.section));
        assert.equal(sel.ids.length, sel.section ? sel.section.split("\n").filter((l) => l.startsWith("- ")).length : 0);
      }
    }
  });

  test("the default budget fits a useful number of lessons as a terse bullet list", () => {
    const sel = selectLessons(many, "Add a settings page", DEFAULT_MEMORY_TOKEN_BUDGET);
    assert.ok(sel.ids.length >= 10, `${sel.ids.length}`);
    assert.ok(sel.section.startsWith(MEMORY_SECTION_HEADER));
    for (const line of sel.section.trim().split("\n").slice(1)) assert.match(line, /^- /);
  });

  test("pinned lessons come first even with low confidence, and still count toward the budget", () => {
    const ls = [lesson("Pinned rule about migrations.", { id: "pin", pinned: true, confidence: 0.1 }), ...many];
    const sel = selectLessons(ls, "anything", 60);
    assert.equal(sel.ids[0], "pin");
    assert.ok(sel.tokens <= 60);
  });

  test("relevance to the task description lifts a matching lesson above a more confident unrelated one", () => {
    const ls = [
      lesson("Prefer server components for new pages.", { id: "pages", confidence: 0.6, category: "architecture" }),
      lesson("Use the date-fns helpers for timezone math.", { id: "dates", confidence: 0.7, category: "gotcha" }),
    ];
    const sel = selectLessons(ls, "Add a new settings page with server components", 28);
    assert.deepEqual(sel.ids, ["pages"]);
  });

  test("no lessons, archived only, or a zero budget add nothing", () => {
    assert.deepEqual(selectLessons([], "x", 400), EMPTY_SELECTION);
    assert.deepEqual(selectLessons([lesson("Run lint first.", { status: "archived" })], "x", 400), EMPTY_SELECTION);
    assert.deepEqual(selectLessons(many, "x", 0), EMPTY_SELECTION);
  });

  test("memory toggled off means zero injection: no enabled repo → no lessons passed → empty section", () => {
    // selectLessonsForTask() only loads lessons for repos with memory on (memoryEnabledRepoKeys()).
    // With the toggle off it passes no lessons at all, which must render nothing.
    const sel = selectLessons([], "Fix the tests", DEFAULT_MEMORY_TOKEN_BUDGET);
    assert.equal(sel.section, "");
    assert.equal(sel.tokens, 0);
    assert.deepEqual(sel.ids, []);
  });

  test("budget setting parsing: default, clamp, 0 = off", () => {
    assert.equal(parseMemoryBudget(undefined), DEFAULT_MEMORY_TOKEN_BUDGET);
    assert.equal(parseMemoryBudget(""), DEFAULT_MEMORY_TOKEN_BUDGET);
    assert.equal(parseMemoryBudget("abc"), DEFAULT_MEMORY_TOKEN_BUDGET);
    assert.equal(parseMemoryBudget("-5"), DEFAULT_MEMORY_TOKEN_BUDGET);
    assert.equal(parseMemoryBudget("0"), 0);
    assert.equal(parseMemoryBudget("250"), 250);
    assert.equal(parseMemoryBudget("999999"), 4000);
  });

  test("the transparency log line lists every injected id", () => {
    const sel = selectLessons(many.slice(0, 3), "x", 400);
    const line = injectionLogLine(sel, 400);
    for (const id of sel.ids) assert.ok(line.includes(id));
    assert.match(line, /^Repo memory: injected 3 lesson\(s\), ~\d+\/400 tokens \[/);
  });
});

describe("measurement", () => {
  test("taskMemoryStats is null when memory never touched the task", () => {
    assert.equal(taskMemoryStats({}), null);
  });

  test("taskMemoryStats reports injection and extraction apart", () => {
    const s = taskMemoryStats({ memoryTokens: 120, memoryLessonIds: '["a","b"]', memoryExtractionInputTokens: 500, memoryExtractionOutputTokens: 60, memoryExtractionCost: 0.000812345 });
    assert.deepEqual(s, { injectedTokens: 120, injectedLessonIds: ["a", "b"], extraction: { inputTokens: 500, outputTokens: 60, estimatedCostUsd: 0.0008 } });
  });

  test("sumMemoryStats aggregates for get_task_stats", () => {
    const s = sumMemoryStats([
      { memoryTokens: 100 },
      { memoryTokens: 300, memoryExtractionInputTokens: 400, memoryExtractionOutputTokens: 50, memoryExtractionCost: 0.001 },
      {},
    ]);
    assert.equal(s.injectedTokens, 400);
    assert.equal(s.tasksWithLessons, 2);
    assert.equal(s.avgInjectedTokens, 200);
    assert.deepEqual(s.extraction, { tasks: 1, inputTokens: 400, outputTokens: 50, estimatedCostUsd: 0.001 });
  });
});

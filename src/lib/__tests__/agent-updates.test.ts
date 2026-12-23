// The short update an agent's cycle sends to the Inbox: its length, what counts as "nothing to
// report", the text for a failed cycle / blocked agent, and when two failures are the same problem.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UPDATE_MAX_CHARS, blockedUpdateText, cleanUpdate, failedUpdateText, failureKey, sameUpdate } from "../agent-updates";

describe("cleanUpdate", () => {
  it("makes it one line and leaves a short one as it is", () => {
    assert.equal(cleanUpdate("  Signups are up 12%.\n\nTwo tasks wait for you. "), "Signups are up 12%. Two tasks wait for you.");
  });

  it("treats a missing or placeholder update as nothing to report", () => {
    for (const v of [undefined, null, 3, "", "  ", "None", "n/a", "-", "Nothing to report.", "No updates", "nothing new", "No change."]) assert.equal(cleanUpdate(v), "", String(v));
    assert.equal(cleanUpdate("No changes to pricing were needed, but two pages are down."), "No changes to pricing were needed, but two pages are down.");
  });

  it("ends a long one at a whole sentence, or at a word", () => {
    const first = `${"Traffic went up again this week because of the new post ".repeat(3).trim()}.`;
    assert.equal(cleanUpdate(`${first} ${"More detail follows here ".repeat(20)}`), first);
    const run = cleanUpdate("word ".repeat(100));
    assert.ok(run.length <= UPDATE_MAX_CHARS && run.endsWith("word…"), run);
    assert.ok(cleanUpdate("x".repeat(500)).length <= UPDATE_MAX_CHARS);
  });
});

describe("problems", () => {
  it("says in plain words what happened, within the limit", () => {
    assert.equal(failedUpdateText("The planning run ended as timedout."), "This cycle didn't finish. Its planning run took too long and was stopped.");
    assert.equal(failedUpdateText(null), "This cycle didn't finish. It stopped with an unknown error.");
    assert.ok(failedUpdateText("Something broke. ".repeat(60)).length <= UPDATE_MAX_CHARS);
    assert.match(blockedUpdateText("Weekly budget reached: 1,500 of 1,000 tokens."), /^Stopped working\. Weekly budget reached: 1,500 of 1,000 tokens\. Raise the budget/);
  });

  it("the same failure has the same key whatever its ids and numbers; another one doesn't", () => {
    assert.equal(failureKey("Task cmy05y4x6006x01mjvwx5qzvc failed after 12s"), failureKey("Task cmy05qj5s005001mj2154g6zt failed after 340s"));
    assert.notEqual(failureKey("The planning run ended as failed."), failureKey("The planning run ended as timedout."));
  });

  it("an update that only repeats the last one is the same update", () => {
    assert.equal(sameUpdate("The metric is at 40.", "the metric is at 40"), true);
    assert.equal(sameUpdate("The metric is at 40.", "The metric is at 41."), false);
  });
});

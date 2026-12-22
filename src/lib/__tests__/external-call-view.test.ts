// What someone approving an external call sees: every argument, labelled, as plain text.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { externalCallFields, externalCallTitle, externalCallView, humanizeName } from "../external-call-view";

describe("external call view", () => {
  it("titles a call by what it does and what it's for", () => {
    assert.equal(externalCallTitle("support", "reply", {}), "Reply on support");
    assert.equal(externalCallTitle("ai-task-manager", "create_task", { title: "Re-check\nthe fix" }), "Create task on ai-task-manager: “Re-check the fix”");
    assert.ok(externalCallTitle("s", "t", { name: "x".repeat(500) }).length < 150);
    assert.equal(humanizeName("scheduledFor"), "Scheduled for");
    assert.equal(humanizeName("odd key:"), '"odd key:"');
  });

  it("shows every argument, readable, long text last", () => {
    const long = "## Background\nline\n".repeat(20);
    const fields = externalCallFields({
      nested: { a: { b: 1 } }, description: long, scheduledFor: "2027-01-08T09:00:00Z", autoStart: true, labels: [], note: "", limit: 0,
      repos: [{ alias: "web", branch: "develop" }, { alias: "a · branch: main" }]
    });
    const by = Object.fromEntries(fields.map((f) => [f.label, f.value]));
    assert.equal(fields.length, 8);
    assert.deepEqual([fields.at(-1)?.label, fields.at(-1)?.value, fields.at(-1)?.long], ["Description", long, true]);
    assert.equal(by["Scheduled for"], "Fri, 8 Jan 2027, 09:00 UTC");
    assert.deepEqual([by["Auto start"], by.Labels, by.Note, by.Limit], ["Yes", "(none)", "(empty)", "0"]);
    assert.equal(by.Repos, 'alias: web · branch: develop\nalias: "a · branch: main"');
    assert.match(by.Nested, /"b": 1/);
  });

  it("leaves timestamps it can't show exactly as they are", () => {
    for (const t of ["2027-01-08T09:00:30Z", "2027-02-31T09:00:00Z", "2027-01-08"]) assert.equal(externalCallFields({ t })[0].value, t);
  });

  it("is null for a payload that isn't a call", () => {
    assert.equal(externalCallView({ branch: "main" }), null);
    assert.deepEqual(externalCallView({ server: "s", tool: "t" })?.fields, []);
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { changedFollowUpSettings, describeFollowUpSettings, followUpSettingsData, parseFollowUpSettings } from "../follow-up-settings";

test("parseFollowUpSettings keeps known keys and turns blanks into null", () => {
  assert.equal(parseFollowUpSettings(null), null);
  assert.equal(parseFollowUpSettings({}), null);
  assert.equal(parseFollowUpSettings({ foo: 1 }), null);
  assert.deepEqual(parseFollowUpSettings({ aiProviderId: " ", model: "claude-opus-5-5", effort: "high", useSmartProvider: false }), {
    aiProviderId: null,
    model: "claude-opus-5-5",
    effort: "high",
    useSmartProvider: false,
  });
  assert.deepEqual(parseFollowUpSettings({ model: 5, effort: null }), { effort: null });
});

test("followUpSettingsData validates effort and mirrors the smart-provider rules", () => {
  assert.deepEqual(followUpSettingsData({ effort: "smart" }), { ok: true, data: { effort: "smart" } });
  assert.deepEqual(followUpSettingsData({ effort: "" }), { ok: true, data: { effort: null } });
  assert.equal(followUpSettingsData({ effort: "huge" }).ok, false);
  assert.deepEqual(followUpSettingsData({ useSmartProvider: true, aiProviderId: "p1" }), { ok: true, data: { useSmartProvider: true, aiProviderId: null } });
  assert.deepEqual(followUpSettingsData({ aiProviderId: "p1" }), { ok: true, data: { aiProviderId: "p1", useSmartProvider: false } });
});

test("changedFollowUpSettings keeps only what differs", () => {
  const current = { aiProviderId: "p1", useSmartProvider: false, model: null, effort: "high" };
  assert.deepEqual(changedFollowUpSettings(current, { aiProviderId: "p1", useSmartProvider: false, model: null, effort: "high" }), {});
  assert.deepEqual(changedFollowUpSettings(current, { aiProviderId: "p1", useSmartProvider: false, model: "claude-sonnet-5", effort: "max" }), {
    model: "claude-sonnet-5",
    effort: "max",
  });
  assert.deepEqual(changedFollowUpSettings(current, { aiProviderId: null, useSmartProvider: true }), { aiProviderId: null, useSmartProvider: true });
});

test("describeFollowUpSettings names each change", () => {
  assert.equal(describeFollowUpSettings({}), null);
  assert.equal(
    describeFollowUpSettings({ aiProviderId: "p1", useSmartProvider: false, model: "claude-opus-5-5", effort: "xhigh" }, "Claude CLI"),
    "Settings for this follow-up: provider → Claude CLI, model → claude-opus-5-5, effort → Extra High.",
  );
  assert.equal(
    describeFollowUpSettings({ useSmartProvider: true, model: null, effort: "smart" }),
    "Settings for this follow-up: provider → Smart Provider, model → provider default, effort → smart.",
  );
});

// Suggested tasks — when an opted-in repo's scheduled scan is due, and the per-repo opt-in
// settings as stored on a saved repo (defaults, tri-state merge, the enabledAt stamp).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cronExpressionError, isScanDue, nextScanAt, type ScanScheduleState } from "../task-suggestions-schedule";
import { DEFAULT_SUGGESTIONS_SCHEDULE, mergeSuggestionFields, normalizeSuggestionsMaxProposals, repoSuggestionSettings } from "../repos";

// Local-time dates so the cron (evaluated in local time) lines up whatever TZ the test runs in.
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min);
// 2026-12-21 is a Monday.
const MON_0600 = at(2026, 12, 21, 6, 0);

function state(patch: Partial<ScanScheduleState> = {}): ScanScheduleState {
  return { enabled: true, schedule: DEFAULT_SUGGESTIONS_SCHEDULE, enabledAt: at(2026, 12, 16, 12), lastScanAt: null, inFlight: false, ...patch };
}

describe("isScanDue", () => {
  it("is never due while suggestions are off or a scan is in flight", () => {
    assert.equal(isScanDue(state({ enabled: false }), at(2027, 1, 30)), false);
    assert.equal(isScanDue(state({ inFlight: true }), at(2027, 1, 30)), false);
  });

  it("doesn't fire the moment a repo opts in — it waits for the first slot after enabledAt", () => {
    const s = state({ enabledAt: at(2026, 12, 16, 12) }); // a Wednesday
    assert.equal(isScanDue(s, at(2026, 12, 16, 12, 1)), false);
    assert.equal(isScanDue(s, at(2026, 12, 21, 5, 59)), false);
    assert.equal(isScanDue(s, MON_0600), true);
  });

  it("counts from the last scan: weekly means once a week", () => {
    const s = state({ lastScanAt: MON_0600 });
    assert.equal(isScanDue(s, at(2026, 12, 25)), false);
    assert.equal(isScanDue(s, at(2026, 12, 28, 6, 0)), true);
  });

  it("a manual scan pushes the next scheduled one to the following slot", () => {
    const s = state({ lastScanAt: at(2026, 12, 21, 5, 0) }); // "Scan now" an hour before the slot
    assert.equal(isScanDue(s, MON_0600), true); // the 06:00 slot is still after the manual scan
    const later = state({ lastScanAt: at(2026, 12, 21, 7, 0) }); // manual scan after the slot
    assert.equal(isScanDue(later, at(2026, 12, 22)), false);
  });

  it("fires once after downtime rather than once per missed slot", () => {
    const s = state({ lastScanAt: at(2026, 11, 2, 6) });
    assert.equal(isScanDue(s, MON_0600), true);
    // After that scan, the reference is now and the next slot is a week away.
    assert.equal(isScanDue(state({ lastScanAt: MON_0600 }), at(2026, 12, 21, 6, 1)), false);
  });

  it("follows a custom schedule", () => {
    const daily = state({ schedule: "0 6 * * *", lastScanAt: MON_0600 });
    assert.equal(isScanDue(daily, at(2026, 12, 22, 5)), false);
    assert.equal(isScanDue(daily, at(2026, 12, 22, 6)), true);
  });

  it("never fires on an invalid cron; scans on the next poll with no reference at all", () => {
    assert.equal(isScanDue(state({ schedule: "not a cron" }), at(2027, 6, 1)), false);
    assert.equal(isScanDue(state({ enabledAt: null, lastScanAt: null }), at(2026, 12, 17)), true);
  });
});

describe("nextScanAt", () => {
  it("is the next slot, never in the past, null when off", () => {
    assert.equal(nextScanAt(state({ enabled: false }), MON_0600), null);
    assert.deepEqual(nextScanAt(state({ lastScanAt: MON_0600 }), at(2026, 12, 22)), at(2026, 12, 28, 6));
    const now = at(2027, 1, 10);
    assert.deepEqual(nextScanAt(state({ lastScanAt: at(2026, 11, 2, 6) }), now), now);
  });
});

describe("cronExpressionError", () => {
  it("accepts five-field crons and explains bad ones", () => {
    assert.equal(cronExpressionError("0 6 * * 1"), null);
    assert.ok(cronExpressionError("nope"));
    assert.ok(cronExpressionError("  "));
  });
});

describe("saved-repo suggestion settings", () => {
  it("defaults to off, weekly on Mondays at 06:00, 5 proposals", () => {
    const s = repoSuggestionSettings({});
    assert.deepEqual(s, { enabled: false, schedule: "0 6 * * 1", maxProposals: 5, enabledAt: null });
  });

  it("validates the proposal cap", () => {
    assert.equal(normalizeSuggestionsMaxProposals(3), 3);
    assert.equal(normalizeSuggestionsMaxProposals("7"), 7);
    assert.equal(normalizeSuggestionsMaxProposals(0), undefined);
    assert.equal(normalizeSuggestionsMaxProposals(21), undefined);
    assert.equal(normalizeSuggestionsMaxProposals(null), undefined);
  });

  it("stamps enabledAt when switched on, keeps it while on, drops it when off", () => {
    const now = at(2026, 12, 16, 12);
    const on = mergeSuggestionFields(undefined, { suggestionsEnabled: true }, now);
    assert.deepEqual(on, { suggestionsEnabled: true, suggestionsEnabledAt: now.toISOString() });
    const repo = { url: "u", alias: "a", ...on };
    const later = mergeSuggestionFields(repo, { suggestionsMaxProposals: 3 }, at(2026, 12, 30));
    assert.equal(later.suggestionsEnabledAt, now.toISOString());
    assert.equal(later.suggestionsMaxProposals, 3);
    assert.deepEqual(mergeSuggestionFields({ ...repo, ...later }, { suggestionsEnabled: false }), { suggestionsMaxProposals: 3 });
  });

  it("stores only non-default values; null clears back to the default", () => {
    const repo = { url: "u", alias: "a", suggestionsEnabled: true as const, suggestionsSchedule: "0 6 * * *", suggestionsMaxProposals: 3, suggestionsEnabledAt: "2026-12-16T12:00:00.000Z" };
    const cleared = mergeSuggestionFields(repo, { suggestionsSchedule: null, suggestionsMaxProposals: null });
    assert.deepEqual(cleared, { suggestionsEnabled: true, suggestionsEnabledAt: "2026-12-16T12:00:00.000Z" });
    assert.deepEqual(mergeSuggestionFields(undefined, { suggestionsSchedule: DEFAULT_SUGGESTIONS_SCHEDULE, suggestionsMaxProposals: 5 }), {});
  });
});

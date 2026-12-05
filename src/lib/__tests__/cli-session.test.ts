import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSessionResumeMessage,
  isMissingSessionError,
  isValidSessionId,
  planSessionResume,
  resumeContextSections,
  shouldKeepSession,
  storedAgentSession,
} from "../providers/cli-session";

const ID = "3f1c2a9e-8b7d-4c6e-9a1b-2c3d4e5f6a7b";
const stored = { sessionId: ID, configDir: "/data/claude-a" };
const base = { stored, isResume: true, providerType: "cli", isTeam: false, isRebaseOnly: false, isReviewPr: false };

describe("cli session resume", () => {
  it("accepts only UUID session ids", () => {
    assert.ok(isValidSessionId(ID));
    assert.ok(!isValidSessionId("--help"));
    assert.equal(storedAgentSession({ agentSessionId: "x", agentSessionDir: "/d" }), null);
    assert.deepEqual(storedAgentSession({ agentSessionId: ID, agentSessionDir: "/data/claude-a" }), stored);
  });

  it("resumes only single-agent Claude CLI resumed runs", () => {
    assert.equal(planSessionResume(base).resume, true);
    assert.deepEqual(planSessionResume({ ...base, stored: null }), { resume: false, reason: "no-session" });
    assert.deepEqual(planSessionResume({ ...base, isResume: false }), { resume: false, reason: "not-resume" });
    assert.deepEqual(planSessionResume({ ...base, providerType: "codex-cli" }), { resume: false, reason: "not-cli" });
    assert.deepEqual(planSessionResume({ ...base, isTeam: true }), { resume: false, reason: "team" });
    assert.deepEqual(planSessionResume({ ...base, isReviewPr: true }), { resume: false, reason: "rebase-or-review" });
  });

  it("keeps the session only for interruptions that resume", () => {
    assert.ok(shouldKeepSession({ success: false, shouldRetry: true, sessionId: ID }));
    assert.ok(shouldKeepSession({ success: false, authFailed: true, sessionId: ID }));
    assert.ok(!shouldKeepSession({ success: true, sessionId: ID }));
    assert.ok(!shouldKeepSession({ success: false, sessionId: ID }));
    assert.ok(!shouldKeepSession({ success: false, shouldRetry: true }));
  });

  it("builds a short continue message with any new context", () => {
    const ctx = "Use pnpm.\n\n## Base Branch Has Moved (app)\nRebase before finishing.";
    const sections = resumeContextSections(ctx);
    assert.equal(sections.length, 1);
    const msg = buildSessionResumeMessage({ reason: "usage limit", extraSections: sections });
    assert.match(msg, /interrupted \(usage limit\)/);
    assert.match(msg, /Base Branch Has Moved/);
    assert.ok(!msg.includes("Use pnpm"));
  });

  it("recognises the CLI's missing-session error", () => {
    assert.ok(isMissingSessionError(`No conversation found with session ID: ${ID}`));
    assert.ok(!isMissingSessionError("Error: rate limit"));
  });
});

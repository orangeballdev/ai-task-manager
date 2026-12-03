import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  describeModelFallback,
  describeUnrecognizedModelWarning,
  detectCliModelRejection,
  parseUnrecognizedModelWarning,
} from "../providers/cli-model-errors";

// Real output of Claude Code 2.1.281.
const WARNING = '[claude-code:unrecognized_model] {"model":"claude-sonnet-5-5","query_source":"sdk"}';
const OUTDATED = "API Error: 400 Claude Code 2.1.281 does not support this model; version 2.1.290 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";
const MISSING = "There's an issue with the selected model (claude-sonnet-9-9). It may not exist or you may not have access to it. Run --model to pick a different model.";

describe("parseUnrecognizedModelWarning", () => {
  it("reads the model out of the CLI's warning", () => {
    assert.equal(parseUnrecognizedModelWarning(WARNING), "claude-sonnet-5-5");
  });
  it("ignores other lines, and tolerates a warning without a payload", () => {
    assert.equal(parseUnrecognizedModelWarning("Error: something else"), null);
    assert.equal(parseUnrecognizedModelWarning("[claude-code:unrecognized_model]"), "");
  });
  it("says the run continues on that model", () => {
    assert.match(describeUnrecognizedModelWarning("claude-sonnet-5-5"), /continues on "claude-sonnet-5-5"/);
  });
});

describe("detectCliModelRejection", () => {
  it("does not treat the unrecognized-model warning as a refusal", () => {
    assert.equal(detectCliModelRejection(WARNING), null);
    assert.equal(detectCliModelRejection(""), null);
  });
  it("recognises a CLI that's too old for the model", () => {
    assert.deepEqual(detectCliModelRejection(OUTDATED), { kind: "cli_outdated", requiredVersion: "2.1.290" });
    assert.match(describeModelFallback("claude-fable-5-2", detectCliModelRejection(OUTDATED)!), /2\.1\.290 or newer.*default model/);
  });
  it("recognises a model that doesn't exist or isn't available", () => {
    assert.deepEqual(detectCliModelRejection(MISSING), { kind: "unavailable" });
  });
});

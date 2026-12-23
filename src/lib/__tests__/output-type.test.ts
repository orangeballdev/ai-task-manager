import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isFileBasedOutput,
  isReadOnlyOutput,
  isResultOutput,
  normalizeOutputType,
  getTaskFilesHref,
  buildOutputNamingSection,
  suffixedVersionGroups,
} from "../output-type";

describe("output types", () => {
  it("normalizes known types and falls back to repository", () => {
    assert.equal(normalizeOutputType("result"), "result");
    assert.equal(normalizeOutputType("file"), "file");
    assert.equal(normalizeOutputType("design"), "design");
    assert.equal(normalizeOutputType("bogus"), "repository");
    assert.equal(normalizeOutputType(undefined), "repository");
  });

  it("treats result as read-only but not file-based", () => {
    assert.equal(isResultOutput("result"), true);
    assert.equal(isFileBasedOutput("result"), false);
    assert.equal(isReadOnlyOutput("result"), true);
    assert.equal(isReadOnlyOutput("file"), true);
    assert.equal(isReadOnlyOutput("design"), true);
    assert.equal(isReadOnlyOutput("repository"), false);
    assert.equal(isReadOnlyOutput(null), false);
  });
});

describe("View files link", () => {
  it("opens the latest version folder", () => {
    assert.equal(
      getTaskFilesHref([{ id: "task", isFolder: true, outputVersion: null }, { id: "v10", isFolder: true, outputVersion: 10 }, { id: "v9", isFolder: true, outputVersion: 9 }]),
      "/files?folder=v10",
    );
  });

  it("opens the newest folder of the older layout", () => {
    assert.equal(getTaskFilesHref([{ id: "a", isFolder: true }, { id: "b", isFolder: true }]), "/files?folder=b");
    assert.equal(getTaskFilesHref([{ id: "a", isFolder: true }]), "/files?folder=a");
    assert.equal(getTaskFilesHref([{ id: "a", isFolder: true }, { id: "f", isFolder: false }]), "/files");
    assert.equal(getTaskFilesHref([]), "/files");
  });
});

describe("output file naming", () => {
  it("asks for descriptive names without a version suffix", () => {
    const fresh = buildOutputNamingSection([]);
    assert.match(fresh, /after what it actually is/);
    assert.match(fresh, /Don't put a version in the name/);
    assert.doesNotMatch(fresh, /follow-up/);
    assert.equal(buildOutputNamingSection(["manifest.json"]), fresh);
  });

  it("on a follow-up, lists the current files and asks for changes in place", () => {
    const followUp = buildOutputNamingSection(["manifest.json", "launch-teaser.mp4"]);
    assert.match(followUp, /- `launch-teaser\.mp4`/);
    assert.match(followUp, /exactly the same name/);
    assert.match(followUp, /Never add a version suffix/);
    assert.match(followUp, /Leave the files you aren't asked to change/);
    assert.doesNotMatch(followUp, /- `manifest\.json`/);
    assert.doesNotMatch(followUp, /launch-teaser_v2|Tidy those up/);
  });

  it("asks for copies left by older runs to be tidied up", () => {
    const files = ["promo.mp4", "promo_v3.mp4", "promo_v2.mp4", "cuts/a.mov", "report_v2.md"];
    assert.deepEqual(suffixedVersionGroups(files), [{ name: "promo.mp4", files: ["promo.mp4", "promo_v2.mp4", "promo_v3.mp4"] }]);
    assert.match(buildOutputNamingSection(files), /`promo\.mp4`, `promo_v2\.mp4`, `promo_v3\.mp4`\)\. Tidy those up first/);
  });
});

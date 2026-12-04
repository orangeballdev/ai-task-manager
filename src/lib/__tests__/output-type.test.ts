import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isFileBasedOutput,
  isReadOnlyOutput,
  isResultOutput,
  normalizeOutputType,
  getTaskFilesHref,
  nextOutputVersion,
  outputVersionFolderName,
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

describe("versioned task output folders", () => {
  it("names the first run after the task and later runs with a version suffix", () => {
    assert.equal(outputVersionFolderName("Cut the trailer", 1), "Cut the trailer");
    assert.equal(outputVersionFolderName("Cut the trailer", 2), "Cut the trailer (v2)");
    assert.equal(outputVersionFolderName("   ", 3), "Output (v3)");
  });

  it("numbers the next run one past the highest existing version", () => {
    assert.equal(nextOutputVersion([]), 1);
    assert.equal(nextOutputVersion(["Cut the trailer"]), 2);
    assert.equal(nextOutputVersion(["Cut the trailer", "Cut the trailer (v2)"]), 3);
    // v2 deleted: never reuse v3's name.
    assert.equal(nextOutputVersion(["Cut the trailer", "Cut the trailer (v3)"]), 4);
    // Task renamed between runs: the suffix still counts.
    assert.equal(nextOutputVersion(["Old title", "New title (v2)"]), 3);
  });

  it("links View files to the latest version folder", () => {
    assert.equal(getTaskFilesHref([{ id: "a", isFolder: true }, { id: "b", isFolder: true }]), "/files?folder=b");
    assert.equal(getTaskFilesHref([{ id: "a", isFolder: true }]), "/files?folder=a");
    assert.equal(getTaskFilesHref([{ id: "a", isFolder: true }, { id: "f", isFolder: false }]), "/files");
    assert.equal(getTaskFilesHref([]), "/files");
  });
});

describe("output file naming", () => {
  it("leaves a free name alone and versions a taken one", async () => {
    const { nextVersionedFileName } = await import("../output-type");
    assert.equal(nextVersionedFileName("promo.mp4", []), "promo.mp4");
    assert.equal(nextVersionedFileName("promo.mp4", ["promo.mp4"]), "promo_v2.mp4");
    assert.equal(nextVersionedFileName("promo.mp4", ["promo.mp4", "promo_v2.mp4"]), "promo_v3.mp4");
    assert.equal(nextVersionedFileName("promo_v2.mp4", ["promo.mp4", "promo_v2.mp4"]), "promo_v3.mp4");
    assert.equal(nextVersionedFileName("cuts/a.b.mov", ["cuts/a.b.mov"]), "cuts/a.b_v2.mov");
    assert.equal(nextVersionedFileName("README", ["README"]), "README_v2");
  });

  it("asks for descriptive names and lists earlier files on a follow-up", async () => {
    const { buildOutputNamingSection } = await import("../output-type");
    const fresh = buildOutputNamingSection([]);
    assert.match(fresh, /descriptive|after what it actually is/);
    assert.match(fresh, /final\.mp4/);
    assert.doesNotMatch(fresh, /earlier runs/);
    assert.equal(buildOutputNamingSection(["manifest.json"]), fresh);

    const followUp = buildOutputNamingSection(["manifest.json", "launch-teaser.mp4"]);
    assert.match(followUp, /earlier runs/);
    assert.match(followUp, /`launch-teaser\.mp4`/);
    assert.match(followUp, /launch-teaser_v2\.mp4/);
    assert.match(followUp, /Never overwrite/);
    assert.doesNotMatch(followUp, /- `manifest\.json`/);
  });
});

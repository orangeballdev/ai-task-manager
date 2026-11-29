import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getWorkloadPlugin } from "../../plugins/registry";
import {
  applyComponentRequest,
  buildInstalledToolsPrompt,
  componentView,
  findComponent,
  parseDesiredComponents,
  parseWorkerComponentStatuses,
  planComponentActions,
} from "../plugin-components";

const now = new Date("2026-11-30T12:00:00Z");
const fresh = new Date("2026-11-30T11:59:00Z");
const video = getWorkloadPlugin("video")!;
const whisper = findComponent("whisper")!.component;
const ffmpeg = findComponent("ffmpeg")!.component;

describe("plugin components", () => {
  it("declares the video toolchain with FFmpeg as the only requirement", () => {
    assert.deepEqual(video.requires, ["ffmpeg", "ffprobe"]);
    assert.deepEqual(video.components!.filter((c) => c.required).map((c) => c.id), ["ffmpeg"]);
    assert.equal(whisper.option!.default, "small.en");
    // Every capability a component provides has a probe, or it could never show as installed.
    const probes = new Set(video.probes!.map((p) => p.id));
    for (const c of video.components!) for (const cap of c.provides) assert.ok(probes.has(cap), `${c.id}: no probe for ${cap}`);
  });

  it("parses the desired state leniently", () => {
    assert.deepEqual(parseDesiredComponents("nope"), {});
    assert.deepEqual(parseDesiredComponents('{"ffmpeg":{"requestedAt":"t"},"bad":1,"x":{"option":"y"}}'), { ffmpeg: { requestedAt: "t" } });
    assert.deepEqual(parseWorkerComponentStatuses('{"ffmpeg":{"state":"installed","installedAt":"t"},"x":{"state":"weird"}}'), {
      ffmpeg: { state: "installed", installedAt: "t" },
    });
  });

  it("applies download and remove requests", () => {
    const r = applyComponentRequest({}, { componentId: "whisper", action: "install" }, now);
    assert.ok(r.ok);
    assert.deepEqual(r.desired, { whisper: { requestedAt: now.toISOString(), option: "small.en" } });
    const medium = applyComponentRequest(r.desired, { componentId: "whisper", action: "install", option: "medium" }, now);
    assert.ok(medium.ok && medium.desired.whisper.option === "medium");
    assert.deepEqual(applyComponentRequest(r.desired, { componentId: "whisper", action: "remove" }, now), { ok: true, desired: {} });
    assert.equal(applyComponentRequest({}, { componentId: "whisper", action: "install", option: "huge" }, now).ok, false);
    assert.equal(applyComponentRequest({}, { componentId: "ffmpeg", action: "install", option: "x" }, now).ok, false);
    assert.equal(applyComponentRequest({}, { componentId: "nope", action: "install" }, now).ok, false);
    assert.equal(applyComponentRequest({}, { componentId: "ffmpeg", action: "zap" }, now).ok, false);
  });

  it("plans installs, option changes and removals, without retrying a failed request", () => {
    const desired = { ffmpeg: { requestedAt: "a" }, whisper: { requestedAt: "b", option: "medium" } };
    assert.deepEqual(planComponentActions(desired, {}, {}), [
      { kind: "install", componentId: "ffmpeg", option: undefined, requestedAt: "a" },
      { kind: "install", componentId: "whisper", option: "medium", requestedAt: "b" },
    ]);
    // Installed with another model → re-run for the new one; FFmpeg done.
    assert.deepEqual(planComponentActions(desired, { ffmpeg: {}, whisper: { option: "small.en" } }, {}), [
      { kind: "install", componentId: "whisper", option: "medium", requestedAt: "b" },
    ]);
    assert.deepEqual(planComponentActions({}, { hyperframes: {} }, {}), [{ kind: "remove", componentId: "hyperframes" }]);
    assert.deepEqual(planComponentActions({ ffmpeg: { requestedAt: "a" } }, {}, { ffmpeg: { state: "failed", error: "x", requestedAt: "a" } }), []);
    assert.equal(planComponentActions({ ffmpeg: { requestedAt: "retry" } }, {}, { ffmpeg: { state: "failed", error: "x", requestedAt: "a" } }).length, 1);
    assert.deepEqual(planComponentActions({ ffmpeg: { requestedAt: "a" } }, {}, { ffmpeg: { state: "unsupported", reason: "mac" } }), []);
  });

  it("summarises a component across the live workers", () => {
    const hb = (capabilities: string[], components: object = {}, lastSeenAt = fresh) => ({
      id: Math.random().toString(), hostname: "h", capabilities, components: JSON.stringify(components), lastSeenAt,
    });
    assert.equal(componentView(ffmpeg, {}, [], now).status, "not-installed");
    assert.equal(componentView(ffmpeg, { ffmpeg: { requestedAt: "a" } }, [], now).status, "queued");
    assert.equal(componentView(ffmpeg, {}, [hb([])], now).status, "not-installed");
    assert.equal(componentView(ffmpeg, { ffmpeg: { requestedAt: "a" } }, [hb([])], now).status, "queued");
    const installing = componentView(ffmpeg, { ffmpeg: { requestedAt: "a" } }, [hb([], { ffmpeg: { state: "installing", step: "Downloading… 5 MB", requestedAt: "a", startedAt: "t" } })], now);
    assert.deepEqual([installing.status, installing.detail], ["installing", "Downloading… 5 MB"]);
    const installed = componentView(ffmpeg, { ffmpeg: { requestedAt: "a" } }, [hb(["ffmpeg", "ffprobe"], { ffmpeg: { state: "installed", installedAt: "t", version: "7.1", sizeBytes: 9 } })], now);
    assert.deepEqual([installed.status, installed.detail, installed.sizeBytes], ["installed", "7.1", 9]);
    assert.equal(componentView(ffmpeg, {}, [hb(["ffmpeg", "ffprobe"])], now).status, "system");
    assert.equal(componentView(ffmpeg, {}, [hb(["ffmpeg", "ffprobe"], { ffmpeg: { state: "installed", installedAt: "t" } })], now).status, "removing");
    const failed = componentView(ffmpeg, { ffmpeg: { requestedAt: "a" } }, [hb([], { ffmpeg: { state: "failed", error: "404", requestedAt: "a" } })], now);
    assert.deepEqual([failed.status, failed.detail], ["failed", "404"]);
    // A failure from an earlier request doesn't stick once the user retries.
    assert.equal(componentView(ffmpeg, { ffmpeg: { requestedAt: "b" } }, [hb([], { ffmpeg: { state: "failed", error: "404", requestedAt: "a" } })], now).status, "queued");
    assert.equal(componentView(ffmpeg, {}, [hb([], { ffmpeg: { state: "unsupported", reason: "Linux only" } })], now).status, "unsupported");
    const switching = componentView(whisper, { whisper: { requestedAt: "a", option: "medium" } }, [hb(["whisper"], { whisper: { state: "installed", installedAt: "t", option: "small.en", options: ["small.en"] } })], now);
    assert.deepEqual([switching.status, switching.installedOption, switching.installedOptions], ["queued", "small.en", ["small.en"]]);
    // Stale workers don't count.
    assert.equal(componentView(ffmpeg, {}, [hb(["ffmpeg", "ffprobe"], {}, new Date("2026-11-30T10:00:00Z"))], now).status, "not-installed");
  });

  it("tells the agent what's installed and what to ask the user to download", () => {
    const prompt = buildInstalledToolsPrompt(video, ["ffmpeg", "ffprobe", "whisper"], { whisper: "Downloaded models: small.en (default)." });
    assert.match(prompt, /^## Installed tools/);
    assert.match(prompt, /\*\*FFmpeg\*\*/);
    assert.match(prompt, /ctm-transcribe/);
    assert.match(prompt, /Downloaded models: small\.en \(default\)\./);
    assert.match(prompt, /Not installed on this worker:\n(- .*\n)*- \*\*Motion graphics\*\*/);
    assert.match(prompt, /\*\*Motion graphics\*\* \(`hyperframes`\)/);
    assert.match(prompt, /Don't install these yourself/);
    assert.match(prompt, /Requesting tools/);
    const nothing = buildInstalledToolsPrompt(video, []);
    assert.match(nothing, /None of this workload's optional tools are installed/);
    assert.match(nothing, /request it by its id/);
    assert.equal(buildInstalledToolsPrompt(getWorkloadPlugin("coding")!, []), "");
  });
});

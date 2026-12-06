import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getWorkloadPlugin } from "../../plugins/registry";
import {
  detectDeployment,
  enableInstructions,
  explainWhyNotRunnable,
  heartbeatCapabilities,
  pluginReadiness,
  readinessLabel,
  runnableWorkloads,
  waitingBadge,
} from "../capabilities";

const now = new Date("2026-11-29T12:00:00Z");
const fresh = new Date("2026-11-29T11:59:50Z");
const stale = new Date("2026-11-29T10:00:00Z");
const enabled = { coding: true, general: true, design: true, video: true };
const video = getWorkloadPlugin("video")!;

describe("capabilities", () => {
  it("parses heartbeat capabilities leniently", () => {
    assert.deepEqual(heartbeatCapabilities({ capabilities: '["ffmpeg",1]' }), ["ffmpeg"]);
    assert.deepEqual(heartbeatCapabilities({ capabilities: "nope" }), []);
  });

  it("lists the workloads a worker may run", () => {
    assert.deepEqual(runnableWorkloads(enabled, []), ["coding", "general", "design"]);
    // Speech-to-text and motion graphics are optional downloads: FFmpeg alone runs video.
    assert.deepEqual(runnableWorkloads(enabled, ["ffmpeg", "ffprobe"]), ["coding", "general", "design", "video"]);
    assert.deepEqual(runnableWorkloads({ ...enabled, video: false }, ["ffmpeg", "ffprobe", "whisper"]), ["coding", "general", "design"]);
  });

  it("computes readiness from live heartbeats", () => {
    assert.deepEqual(pluginReadiness(video, false, [], now), { state: "disabled" });
    const base = { id: "w1", hostname: "h", capabilities: '["ffmpeg"]', lastSeenAt: fresh };
    const r = pluginReadiness(video, true, [base], now);
    assert.deepEqual(r, { state: "missing", missing: ["ffprobe"] });
    assert.equal(readinessLabel(r), "Enabled, but no worker has ffprobe yet");
    const media = { ...base, id: "w2", capabilities: ["ffmpeg", "ffprobe", "whisper"] };
    assert.deepEqual(pluginReadiness(video, true, [base, media], now), { state: "ready", workers: 1 });
    assert.deepEqual(pluginReadiness(video, true, [{ ...media, lastSeenAt: stale }], now), { state: "missing", missing: video.requires });
    assert.deepEqual(pluginReadiness(getWorkloadPlugin("design")!, true, [], now), { state: "no-worker" });
  });

  it("explains why a queued task isn't picked up", () => {
    const hb = [{ id: "w", hostname: "h", capabilities: "[]", lastSeenAt: fresh }];
    assert.equal(explainWhyNotRunnable({ status: "pending", workload: "video" }, { enabled: { ...enabled, video: false }, heartbeats: hb, now }),
      "The video workload is disabled. Enable it in Settings → Plugins.");
    assert.equal(explainWhyNotRunnable({ status: "pending", workload: "video" }, { enabled, heartbeats: hb, now }), "Waiting for a worker with ffmpeg, ffprobe");
    assert.equal(explainWhyNotRunnable({ status: "running", workload: "video" }, { enabled, heartbeats: hb, now }), null);
    assert.equal(explainWhyNotRunnable({ status: "pending", workload: "coding" }, { enabled, heartbeats: [], now }), null);
    assert.equal(explainWhyNotRunnable({ status: "pending", workload: "video" }, {
      enabled, now, heartbeats: [{ ...hb[0], capabilities: '["ffmpeg","ffprobe","whisper"]' }],
    }), null);
    assert.equal(waitingBadge("The video workload is disabled. Enable it in Settings → Plugins."), "Workload disabled");
    assert.equal(waitingBadge("Waiting for a worker with ffmpeg"), "Waiting for a worker");
    assert.equal(waitingBadge(null), null);
  });

  it("gives manual install steps only for bare metal (Docker installs download from Settings)", () => {
    const commands = (kind: Parameters<typeof enableInstructions>[1]) =>
      enableInstructions(video, kind).flatMap((s) => s.commands.map((c) => c.command));
    assert.deepEqual(enableInstructions(video, "compose"), []);
    assert.deepEqual(enableInstructions(video, "helm"), []);
    const bare = commands("bare-metal");
    assert.ok(bare.includes("sudo apt-get install -y ffmpeg chromium"));
    // Formulae and casks are separate brew invocations (`--cask` would apply to every name).
    assert.ok(bare.includes("brew install ffmpeg && brew install --cask chromium"));
    assert.ok(bare.includes("pip install faster-whisper"));
    assert.match(enableInstructions(video, "bare-metal").at(-1)!.text, /restart it/);
    assert.deepEqual(enableInstructions(getWorkloadPlugin("design")!, "compose"), []);
  });
});

describe("detectDeployment", () => {
  it("reads the env var the compose file and chart set", () => {
    assert.equal(detectDeployment({ AI_TASK_MANAGER_DEPLOYMENT: "compose" }), "compose");
    assert.equal(detectDeployment({ AI_TASK_MANAGER_DEPLOYMENT: "helm" }), "helm");
    assert.equal(detectDeployment({}), "bare-metal");
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  allCapabilityProbes,
  getWorkloadPlugin,
  parseEnablePluginsEnv,
  resolveEnabledPlugins,
  shouldShowWorkloadPicker,
  WORKLOAD_PLUGINS,
  workloadDisabledMessage,
} from "../../plugins/registry";
import { inferWorkload, teamMatchesWorkload, validateWorkloadOptions, validateWorkloadTask, workloadBadge } from "../workloads";

const defaults = resolveEnabledPlugins(null);
const allOn = { coding: true, general: true, design: true, video: true };
const conns = [
  { id: "s3a", isEnabled: true, writable: true },
  { id: "ro", isEnabled: true, writable: false },
  { id: "off", isEnabled: false, writable: true },
];

describe("plugin registry", () => {
  it("has unique ids and valid defaults", () => {
    const ids = WORKLOAD_PLUGINS.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const p of WORKLOAD_PLUGINS) {
      assert.ok(p.outputTypes.includes(p.defaultOutputType), p.id);
      if (p.core) assert.equal(p.defaultEnabled, true);
      for (const f of p.fields) if (f.type === "select" && f.default) assert.ok(f.options.some((o) => o.value === f.default));
    }
  });

  it("resolves enabled state: defaults, map, core always on, bad JSON", () => {
    assert.deepEqual(defaults, { coding: true, general: true, design: true, video: false });
    assert.deepEqual(resolveEnabledPlugins('{"video":true,"design":false,"coding":false}'), { coding: true, general: true, design: false, video: true });
    assert.deepEqual(resolveEnabledPlugins("not json"), defaults);
    assert.deepEqual(resolveEnabledPlugins("[1]"), defaults);
  });

  it("uses the installer env only while the setting is missing", () => {
    assert.equal(resolveEnabledPlugins(null, "video").video, true);
    assert.equal(resolveEnabledPlugins(null, "video").design, true);
    assert.equal(resolveEnabledPlugins(null, "none").design, false);
    assert.equal(resolveEnabledPlugins("{}", "video").video, false, "saved setting wins");
    assert.deepEqual(parseEnablePluginsEnv(""), {});
    assert.deepEqual(parseEnablePluginsEnv(" Video , design"), { design: true, video: true });
  });

  it("skips the picker when only core plugins are on", () => {
    assert.equal(shouldShowWorkloadPicker({ coding: true, general: true, design: false, video: false }), false);
    assert.equal(shouldShowWorkloadPicker(defaults), true);
  });

  it("collects probes and names disabled workloads", () => {
    assert.ok(allCapabilityProbes().some((p) => p.id === "ffmpeg"));
    assert.equal(workloadDisabledMessage("video"), "The video workload is disabled. Enable it in Settings → Plugins.");
    assert.equal(getWorkloadPlugin("nope"), undefined);
  });
});

describe("inferWorkload (backfill mapping)", () => {
  it("maps legacy output types", () => {
    assert.equal(inferWorkload({ outputType: "design", hasRepos: true }), "design");
    assert.equal(inferWorkload({ outputType: "file", hasRepos: false }), "general");
    assert.equal(inferWorkload({ outputType: "result", hasRepos: false }), "general");
    assert.equal(inferWorkload({ outputType: "file", hasRepos: true }), "coding");
    assert.equal(inferWorkload({ outputType: "repository", hasRepos: true }), "coding");
    assert.equal(inferWorkload({ outputType: null, hasRepos: false }), "coding");
  });
});

describe("validateWorkloadOptions", () => {
  const design = getWorkloadPlugin("design")!;
  it("fills defaults and drops unknown keys", () => {
    const r = validateWorkloadOptions(design.fields, { deliverables: ["edit"], brand: "Blue" });
    assert.ok(r.ok);
    assert.deepEqual(r.options, { fidelity: "hi-fi", variants: 1, brand: "Blue" });
  });
  it("names the bad field", () => {
    const r = validateWorkloadOptions(design.fields, { variants: 9 });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.field, "workloadOptions.variants");
    const s = validateWorkloadOptions(design.fields, '{"fidelity":"poster"}');
    assert.equal(!s.ok && s.field, "workloadOptions.fidelity");
    assert.equal(validateWorkloadOptions(design.fields, "{bad").ok, false);
  });
  it("requires a value for required multiselects", () => {
    const fields = [{ key: "kinds", label: "Kinds", type: "multiselect" as const, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], default: ["a"], required: true }];
    const r = validateWorkloadOptions(fields, { kinds: [] });
    assert.equal(!r.ok && r.field, "workloadOptions.kinds");
    const ok = validateWorkloadOptions(fields, { kinds: ["a", "a", "b"] });
    assert.ok(ok.ok && Array.isArray(ok.options.kinds) && ok.options.kinds.length === 2);
  });
  it("puts video creative notes in the prompt", () => {
    const video = getWorkloadPlugin("video")!;
    const parsed = validateWorkloadOptions(video.fields, { creativeNotes: "Fast cuts", deliverables: ["edit"] });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.options, { creativeNotes: "Fast cuts" }, "unknown keys are dropped");
    assert.equal(video.promptSection!({ outputType: "video", hasRepos: false, options: parsed.options }), "### Creative notes\nFast cuts\n\n");
    assert.equal(video.promptSection!({ outputType: "video", hasRepos: false, options: {} }), "");
  });
});

describe("validateWorkloadTask", () => {
  const ctx = { enabled: defaults, storageConnections: conns };
  it("keeps today's behaviour when workload is omitted", () => {
    const r = validateWorkloadTask({ repoCount: 1 }, ctx);
    assert.ok(r.ok);
    assert.equal(r.value.workload, "coding");
    assert.equal(r.value.outputType, "repository");
    const d = validateWorkloadTask({ outputType: "design", repoCount: 0 }, ctx);
    assert.ok(d.ok && d.value.workload === "design");
    const g = validateWorkloadTask({ outputType: "result", repoCount: 0 }, ctx);
    assert.ok(g.ok && g.value.workload === "general");
  });
  it("requires repos for coding repository output", () => {
    const r = validateWorkloadTask({ workload: "coding", repoCount: 0 }, ctx);
    assert.equal(!r.ok && r.field, "repos");
    assert.ok(validateWorkloadTask({ workload: "coding", outputType: "result", repoCount: 0 }, ctx).ok);
  });
  it("rejects disabled and unknown workloads", () => {
    const r = validateWorkloadTask({ workload: "video", repoCount: 0 }, ctx);
    assert.equal(!r.ok && r.message, "The video workload is disabled. Enable it in Settings → Plugins.");
    assert.equal(!validateWorkloadTask({ workload: "audio", repoCount: 0 }, ctx).ok, true);
    // An existing task keeps working when edited.
    assert.ok(validateWorkloadTask({ workload: "video", repoCount: 0 }, { ...ctx, existingWorkload: "video" }).ok);
  });
  it("validates the output type against the workload", () => {
    const r = validateWorkloadTask({ workload: "coding", outputType: "design", repoCount: 1 }, ctx);
    assert.equal(!r.ok && r.field, "outputType");
    const v = validateWorkloadTask({ workload: "general", outputType: "repository", repoCount: 0 }, ctx);
    assert.equal(!v.ok && v.field, "outputType");
  });
  it("hides repos for video/general", () => {
    const r = validateWorkloadTask({ workload: "video", repoCount: 1 }, { ...ctx, enabled: allOn });
    assert.equal(!r.ok && r.field, "repos");
  });
  it("checks storage connections and permissions", () => {
    const base = { workload: "video", repoCount: 0 };
    const c = { ...ctx, enabled: allOn };
    const ok = validateWorkloadTask({ ...base, storageInputs: [{ connectionId: "s3a", prefix: "raw/" }], storageOutput: { mode: "both", connectionId: "s3a", prefix: "out/{taskId}" } }, c);
    assert.ok(ok.ok);
    assert.equal(ok.value.outputType, "video");
    assert.equal(!validateWorkloadTask({ ...base, storageInputs: [{ connectionId: "zzz", prefix: "" }] }, c).ok, true);
    const off = validateWorkloadTask({ ...base, storageInputs: [{ connectionId: "off", prefix: "" }] }, c);
    assert.equal(!off.ok && off.field, "storageInputs[0].connectionId");
    const ro = validateWorkloadTask({ ...base, storageOutput: { mode: "remote", connectionId: "ro" } }, c);
    assert.equal(!ro.ok && ro.field, "storageOutput.connectionId");
    const coding = validateWorkloadTask({ workload: "coding", repoCount: 1, storageInputs: [{ connectionId: "s3a", prefix: "" }] }, c);
    assert.equal(!coding.ok && coding.field, "storageInputs");
    const result = validateWorkloadTask({ workload: "general", outputType: "result", repoCount: 0, storageOutput: { mode: "remote", connectionId: "s3a" } }, c);
    assert.equal(!result.ok && result.field, "storageOutput");
  });
  it("rejects a team for another workload", () => {
    const r = validateWorkloadTask({ workload: "coding", repoCount: 1, team: { id: "t", workload: "video" } }, ctx);
    assert.equal(!r.ok && r.field, "teamId");
    assert.ok(validateWorkloadTask({ workload: "coding", repoCount: 1, team: { id: "t", workload: null } }, ctx).ok);
  });
  it("matches teams and badges", () => {
    assert.equal(teamMatchesWorkload({ workload: null }, "video"), true);
    assert.equal(teamMatchesWorkload({ workload: "design" }, "video"), false);
    assert.equal(workloadBadge("coding"), null);
    assert.equal(workloadBadge("video"), "Video");
  });
});

import { hashInstructions, parseSeededKeys, parseStarterTeamState, planStarterTeamSeeding, planStarterTeamSync } from "../workload-settings";

describe("starter team seeding", () => {
  const plugin = getWorkloadPlugin("video")!;
  it("seeds once, never re-creates, skips taken names", () => {
    const first = planStarterTeamSeeding(plugin, [], []);
    assert.deepEqual(first.create.map((t) => t.name), ["Video editing"]);
    assert.deepEqual(first.markSeeded, ["video-editing-v1"]);
    assert.deepEqual(planStarterTeamSeeding(plugin, ["video-editing-v1"], []), { create: [], markSeeded: [] });
    const taken = planStarterTeamSeeding(plugin, [], ["video EDITING"]);
    assert.deepEqual(taken, { create: [], markSeeded: ["video-editing-v1"] });
    assert.deepEqual(parseSeededKeys("x"), []);
  });
  it("puts approval gates on the Logger and Researcher", () => {
    assert.equal(plugin.starterTeams![0].members.find((m) => m.name === "Logger")?.requiresApproval, true);
    assert.equal(getWorkloadPlugin("design")!.starterTeams![0].members[0].requiresApproval, true);
  });
});

describe("starter team upgrades", () => {
  const plugin = {
    id: "video",
    starterTeams: [{ key: "k1", name: "Video editing", members: [
      { name: "Editor", instructions: "edit v2" },
      { name: "Finisher", instructions: "finish v2" },
      { name: "Brand new", instructions: "new" },
    ] }],
  };
  const state = {
    k1: { teamId: "t1", members: {
      Editor: { memberId: "m1", hash: hashInstructions("edit v1") },
      Finisher: { memberId: "m2", hash: hashInstructions("finish v1") },
    } },
  };
  const team = (editor: string, finisher: string) => ({
    id: "t1", name: "Video editing", workload: "video",
    members: [{ id: "m1", name: "Editor", instructions: editor }, { id: "m2", name: "Finisher (renamed)", instructions: finisher }],
  });

  it("updates members still on the shipped text, keeps edited ones", () => {
    const plan = planStarterTeamSync(plugin, ["k1"], state, [team("edit v1", "my own finisher")]);
    assert.deepEqual(plan.updates, [{ memberId: "m1", instructions: "edit v2" }]);
    assert.equal(plan.state.k1.members.Editor.hash, hashInstructions("edit v2"));
    assert.equal(plan.state.k1.members.Finisher.hash, hashInstructions("finish v1"));
    // Running again is a no-op, and a renamed member still updates (matched by id).
    assert.deepEqual(planStarterTeamSync(plugin, ["k1"], plan.state, [team("edit v2", "my own finisher")]).updates, []);
    assert.deepEqual(planStarterTeamSync(plugin, ["k1"], state, [team("edit v1", "finish v1")]).updates.map((u) => u.memberId), ["m1", "m2"]);
  });

  it("leaves deleted teams and members alone and never adds members", () => {
    assert.deepEqual(planStarterTeamSync(plugin, ["k1"], state, []).updates, []);
    const t = team("edit v1", "finish v1");
    t.members = t.members.filter((m) => m.id !== "m2");
    assert.deepEqual(planStarterTeamSync(plugin, ["k1"], state, [t]).updates, [{ memberId: "m1", instructions: "edit v2" }]);
  });

  it("adopts teams seeded before the state existed, treating differing text as edited", () => {
    const legacy = { id: "t9", name: "video editing", workload: "video", members: [
      { id: "a", name: "Editor", instructions: "edit v2" },
      { id: "b", name: "Finisher", instructions: "older text" },
    ] };
    const plan = planStarterTeamSync(plugin, ["k1"], {}, [legacy]);
    assert.deepEqual(plan.updates, []);
    assert.deepEqual(plan.state.k1, { teamId: "t9", members: { Editor: { memberId: "a", hash: hashInstructions("edit v2") }, Finisher: { memberId: "b", hash: "" } } });
    // Not seeded → nothing to adopt.
    assert.deepEqual(planStarterTeamSync(plugin, [], {}, [legacy]).state, {});
  });

  it("parses state defensively", () => {
    assert.deepEqual(parseStarterTeamState("nope"), {});
    assert.deepEqual(parseStarterTeamState("[]"), {});
    assert.deepEqual(parseStarterTeamState(JSON.stringify({ k: { teamId: "t", members: { A: { memberId: "m", hash: "h" }, B: { memberId: 1 } } } })),
      { k: { teamId: "t", members: { A: { memberId: "m", hash: "h" } } } });
  });
});

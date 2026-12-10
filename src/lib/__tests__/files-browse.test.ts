// Pure helpers behind the MCP Files tools (src/lib/files-browse.ts) and get_plugin_status's
// report (src/lib/workloads-overview.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  agentToolEntryPath,
  agentToolFilesEntry,
  agentToolSummary,
  fileRowEntry,
  fileRowPath,
  pageOf,
  pickByName,
  rootVirtualEntries,
  splitFilesPath,
  versionFromSpec,
} from "../files-browse";
import { buildWorkloadsOverview, pluginStatusReport } from "../workloads-overview";
import { WORKLOAD_PLUGINS } from "../../plugins/registry";
import type { AgentToolEntry } from "../agent-tool-entries";

function agentEntry(over: Omit<Partial<AgentToolEntry>, "agentTool"> & { agentTool: Partial<AgentToolEntry["agentTool"]> }): AgentToolEntry {
  const { agentTool, ...rest } = over;
  return {
    id: "agent-tools:package:pip-demucs",
    name: "demucs==4.0.1",
    isFolder: false,
    mimeType: null,
    size: 1234,
    content: null,
    taskId: null,
    task: null,
    taskOutput: false,
    parentId: "agent-tools",
    protected: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    lastAccessedAt: null,
    lastAccessedBy: null,
    ...rest,
    agentTool: {
      kind: "package",
      subtype: "pip",
      kindLabel: "Python package",
      status: "installed",
      detail: null,
      description: "Python package\nSeparates vocals",
      path: null,
      openable: false,
      removable: true,
      manage: null,
      ...agentTool,
    },
  };
}

describe("splitFilesPath", () => {
  it("treats empty and / as the top level", () => {
    assert.deepEqual(splitFilesPath(""), []);
    assert.deepEqual(splitFilesPath("/"), []);
    assert.deepEqual(splitFilesPath(undefined), []);
  });
  it("drops a leading slash, the files/ prefix and empty segments", () => {
    assert.deepEqual(splitFilesPath("/Task outputs//Run (v2)/report.md"), ["Task outputs", "Run (v2)", "report.md"]);
    assert.deepEqual(splitFilesPath("files/Clients/Acme/notes.md"), ["Clients", "Acme", "notes.md"]);
    assert.deepEqual(splitFilesPath("Files"), []);
    assert.deepEqual(splitFilesPath("filesystem/x"), ["filesystem", "x"]);
  });
});

describe("pickByName", () => {
  const items = [{ id: "1", name: "Report.md" }, { id: "2", name: "notes" }, { id: "3", name: "NOTES" }];
  it("prefers an exact match, then a unique case-insensitive one", () => {
    assert.deepEqual(pickByName(items, "notes"), { ok: true, item: items[1] });
    assert.deepEqual(pickByName(items, "report.md"), { ok: true, item: items[0] });
  });
  it("reports ambiguity and misses", () => {
    const amb = pickByName(items, "Notes");
    assert.equal(amb.ok, false);
    assert.equal(!amb.ok && amb.reason, "ambiguous");
    const miss = pickByName(items, "nope");
    assert.equal(!miss.ok && miss.reason, "not_found");
  });
});

describe("pageOf", () => {
  const items = Array.from({ length: 5 }, (_, i) => i);
  it("returns a page with nextOffset while more remain", () => {
    assert.deepEqual(pageOf(items, { limit: 2, offset: 0 }), { total: 5, offset: 0, limit: 2, count: 2, nextOffset: 2, entries: [0, 1] });
    const last = pageOf(items, { limit: 2, offset: 4 });
    assert.deepEqual(last.entries, [4]);
    assert.equal("nextOffset" in last, false);
  });
  it("is empty past the end", () => {
    assert.equal(pageOf(items, { limit: 10, offset: 9 }).count, 0);
  });
});

describe("File rows as entries", () => {
  const outputRoot = { id: "o", name: "My run", isFolder: true, mimeType: null, size: null, taskId: "t1", task: { id: "t1", title: "My run" }, taskOutput: true, parentId: null, protected: false, updatedAt: new Date("2026-02-01T00:00:00Z") };
  const child = { id: "c", name: "report.md", isFolder: false, mimeType: "text/markdown", size: 42, taskId: "t1", task: { id: "t1", title: "My run" }, taskOutput: false, parentId: "o", protected: true, updatedAt: new Date("2026-02-02T00:00:00Z") };

  it("prefixes a task output subtree with Task outputs", () => {
    assert.equal(fileRowPath([outputRoot, child]), "Task outputs/My run/report.md");
    assert.equal(fileRowPath([{ ...outputRoot, taskId: null, taskOutput: false }, child]), "My run/report.md");
  });

  it("shapes a row with its task and flags", () => {
    assert.deepEqual(fileRowEntry(child, "Task outputs/My run/report.md"), {
      id: "c", name: "report.md", path: "Task outputs/My run/report.md", type: "file", size: 42, mimeType: "text/markdown",
      modifiedAt: "2026-02-02T00:00:00.000Z", protected: true, taskId: "t1", taskTitle: "My run",
    });
    const orphan = fileRowEntry({ ...outputRoot, taskId: null, task: null }, "Task outputs/My run");
    assert.equal(orphan.taskDeleted, true);
    assert.equal(orphan.type, "folder");
    assert.equal(orphan.size, null);
  });

  it("puts Agent tools and Task outputs at the top level", () => {
    assert.deepEqual(rootVirtualEntries().map((e) => [e.id, e.path, e.type]), [
      ["agent-tools", "Agent tools", "folder"],
      ["task-outputs", "Task outputs", "folder"],
    ]);
  });
});

describe("Agent tools entries", () => {
  it("puts every item directly in Agent tools, and a folder's files under its path", () => {
    const ref = agentEntry({ name: "brand.pdf", agentTool: { kind: "file", subtype: null } });
    assert.equal(agentToolEntryPath(ref), "Agent tools/brand.pdf");
    assert.equal(agentToolEntryPath(agentEntry({ name: "x.py", agentTool: {} }), "Agent tools/bj-kit/scripts"), "Agent tools/bj-kit/scripts/x.py");
    assert.equal(agentToolFilesEntry(agentEntry({ name: "bj-kit", isFolder: true, agentTool: { kind: "file", subtype: "folder" } })).type, "folder");
    assert.equal(agentToolEntryPath(agentEntry({ agentTool: {} })), "Agent tools/demucs==4.0.1");
    const shaped = agentToolFilesEntry(agentEntry({ agentTool: { status: "failed", detail: "no wheel" } }));
    assert.deepEqual(shaped.agentTool, { kind: "package", kindLabel: "Python package", status: "failed", detail: "no wheel" });
  });

  it("reads versions from pip and npm specs", () => {
    assert.equal(versionFromSpec("pip", "demucs==4.0.1"), "4.0.1");
    assert.equal(versionFromSpec("pip", "demucs"), null);
    assert.equal(versionFromSpec("npm", "pnpm@9.15.9"), "9.15.9");
    assert.equal(versionFromSpec("npm", "@scope/pkg@1.2.0"), "1.2.0");
    assert.equal(versionFromSpec("npm", "@scope/pkg"), null);
    assert.equal(versionFromSpec("file", "https://x/y.bin"), null);
  });

  it("summarises a package with its version, purpose, requesting task and failure reason", () => {
    const ok = agentToolSummary(
      agentEntry({ task: { id: "t9", title: "Split stems" }, agentTool: { description: "Python package\nSeparates vocals\nAsked for by: Split stems" } }),
      { spec: "demucs==4.0.1" },
    );
    assert.equal(ok.kind, "pip_package");
    assert.equal(ok.version, "4.0.1");
    assert.equal(ok.purpose, "Separates vocals");
    assert.deepEqual(ok.requestedByTask, { id: "t9", title: "Split stems" });
    assert.equal("reason" in ok, false);

    const failed = agentToolSummary(agentEntry({ agentTool: { status: "failed", detail: "No matching distribution" } }), { spec: "demucs==9" });
    assert.equal(failed.reason, "No matching distribution");
  });

  it("summarises a plugin download with the installed version and its plugin", () => {
    const s = agentToolSummary(
      agentEntry({
        id: "agent-tools:component:ffmpeg",
        name: "FFmpeg",
        agentTool: { kind: "component", subtype: "ffmpeg", kindLabel: "Command-line tool", detail: "7.1", description: "FFmpeg · Video download\nCuts and encodes video" },
      }),
      { pluginLabel: "Video" },
    );
    assert.equal(s.kind, "plugin_download");
    assert.equal(s.plugin, "Video");
    assert.equal(s.version, "7.1");
    assert.equal(s.purpose, "Cuts and encodes video");
  });
});

describe("pluginStatusReport", () => {
  const now = new Date("2026-03-01T12:00:00Z");
  const video = WORKLOAD_PLUGINS.find((p) => p.id === "video")!;

  it("says the Video plugin isn't ready and names the missing required tools", () => {
    const overview = buildWorkloadsOverview({
      plugins: WORKLOAD_PLUGINS,
      enabled: { coding: true, general: true, design: true, video: true },
      heartbeats: [{ id: "w1", hostname: "worker-1", capabilities: "[]", components: JSON.stringify({ ffmpeg: { state: "failed", error: "disk full", requestedAt: "x" } }), lastSeenAt: now }],
      desired: {},
      now,
      deployment: "compose",
    });
    const report = pluginStatusReport(overview, WORKLOAD_PLUGINS, "video");
    assert.equal(report.plugins.length, 1);
    const v = report.plugins[0];
    assert.equal(v.enabled, true);
    assert.equal(v.ready, false);
    assert.equal(v.readiness, "missing");
    assert.deepEqual(v.missingCapabilities.map((m) => m.id), video.requires);
    assert.ok(v.missingTools.includes("FFmpeg"), JSON.stringify(v.missingTools));
    assert.ok(v.tools.some((t) => t.id === "ffmpeg" && t.required));
    assert.deepEqual(report.workers, [{
      hostname: "worker-1", live: true, lastSeenAt: now.toISOString(), version: null, imageTag: null, capabilities: [],
      tools: { ffmpeg: { state: "failed", error: "disk full" } },
    }]);
    // No setup commands or UI-only fields leak into the report.
    assert.equal("instructions" in v, false);
  });

  it("is ready when a live worker has every required capability", () => {
    const overview = buildWorkloadsOverview({
      plugins: WORKLOAD_PLUGINS,
      enabled: { coding: true, general: true, design: true, video: true },
      heartbeats: [{ id: "w1", hostname: "w", capabilities: JSON.stringify(video.requires), components: "{}", lastSeenAt: now }],
      desired: {},
      now,
      deployment: "compose",
    });
    const v = pluginStatusReport(overview, WORKLOAD_PLUGINS, "video").plugins[0];
    assert.equal(v.ready, true);
    assert.equal(v.readinessLabel, "Ready");
    assert.deepEqual(v.missingTools, []);
    assert.equal(v.readyWorkers, 1);
  });

  it("reports a disabled plugin and every plugin by default", () => {
    const overview = buildWorkloadsOverview({
      plugins: WORKLOAD_PLUGINS, enabled: { coding: true, general: true, design: true, video: false }, heartbeats: [], desired: {}, now, deployment: "compose",
    });
    const report = pluginStatusReport(overview, WORKLOAD_PLUGINS);
    assert.deepEqual(report.plugins.map((p) => p.id), WORKLOAD_PLUGINS.map((p) => p.id));
    assert.equal(report.plugins.find((p) => p.id === "video")!.readiness, "disabled");
    assert.equal(report.plugins.find((p) => p.id === "coding")!.readiness, "no-worker");
  });
});

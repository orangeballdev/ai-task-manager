// MCP tools for the Files section and the plugins' tools — all read-only: list_files,
// search_files, get_file_info, read_file (src/lib/files-browse*.ts, the same data as
// /api/files), list_agent_tools (Files → Agent tools) and get_plugin_status (Settings →
// Plugins and its Workers panel, via buildWorkloadsOverview()). Downloading goes through
// get_download_url's fileId, which accepts every file these return. Uploading, moving,
// deleting and protecting stay in the UI.
import { prisma } from "@/lib/db";
import { MAX_API_FILE_SIZE } from "@/lib/api-v1-files";
import { listAgentToolEntries } from "@/lib/agent-tool-entries";
import { AGENT_PACKAGES_SETTING, parseDesiredPackages } from "@/lib/agent-packages";
import { PLUGIN_COMPONENTS_SETTING, findComponent, parseDesiredComponents } from "@/lib/plugin-components";
import { detectDeployment } from "@/lib/capabilities";
import { getEnabledPlugins, listHeartbeats } from "@/lib/workload-settings";
import { buildWorkloadsOverview, pluginStatusReport } from "@/lib/workloads-overview";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { parseAgentToolEntryId } from "@/lib/file-tree";
import {
  DEFAULT_LIST_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_LIST_LIMIT,
  MAX_RECURSIVE_ENTRIES,
  MAX_SEARCH_LIMIT,
  agentToolSummary,
  pageOf,
} from "@/lib/files-browse";
import { fileInfo, listFolder, readFilesText, resolveFilesTarget, searchFiles } from "@/lib/files-browse-store";
import { McpToolError, argBoolean, argEnum, argNumber, argString, truncate, type McpToolDefinition } from "./protocol";

type Tool = McpToolDefinition<unknown>;

const ID_ARG = {
  type: "string",
  description: "A file or folder id from list_files / search_files (also 'task-outputs' and 'agent-tools').",
};
const PATH_ARG = {
  type: "string",
  description:
    "A path as Files shows it, e.g. 'Task outputs/My run/report.md', 'Agent tools/brand.pdf', 'Agent tools/bj-kit/scripts/reels/reel_link_av.py' or 'Clients/Acme'. " +
    "A 'files/…' path from \"Copy relative path\" works too.",
};

function paging(args: Record<string, unknown>, def: number, max: number) {
  return {
    limit: argNumber(args, "limit", { min: 1, max, integer: true }) ?? def,
    offset: argNumber(args, "offset", { min: 0, integer: true }) ?? 0,
  };
}

async function target(args: Record<string, unknown>, required: boolean) {
  const id = argString(args, "id");
  const path = argString(args, "path");
  if (required && !id && !path) throw new McpToolError("Give an 'id' or a 'path' (list_files and search_files return both).");
  const r = await resolveFilesTarget({ id, path });
  if (!r.ok) throw new McpToolError(r.error);
  return r.value;
}

const listFilesTool: Tool = {
  name: "list_files",
  title: "List a folder in Files",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Lists a folder in the Files section (default: the top level, which holds 'Agent tools', 'Task outputs' and the " +
    "user's own folders). 'Task outputs' has one folder per saved task run; 'Agent tools' has plugin downloads, " +
    "approved packages/files and the reference files and folders offered to agents on every matching task (browse " +
    "into an uploaded folder like any other; get_file_info shows each item's description and workloads). Each entry has id, name, path, type (file/folder), size, modifiedAt, protected, and the " +
    "taskId it came from where there is one. Paged: pass offset = nextOffset for more. Pass an entry's id as " +
    "fileId to get_download_url to download it.",
  inputSchema: {
    type: "object",
    properties: {
      path: PATH_ARG,
      id: { ...ID_ARG, description: "A folder id, instead of path." },
      recursive: { type: "boolean", description: `Include everything below, breadth-first (default false; stops at ${MAX_RECURSIVE_ENTRIES} entries).` },
      limit: { type: "integer", minimum: 1, maximum: MAX_LIST_LIMIT, description: `Entries per page (default ${DEFAULT_LIST_LIMIT}).` },
      offset: { type: "integer", minimum: 0, description: "Skip this many entries (from nextOffset)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const folder = await target(args, false);
    const recursive = argBoolean(args, "recursive") ?? false;
    const listed = await listFolder(folder, recursive);
    if (!listed.ok) throw new McpToolError(listed.error);
    return {
      path: folder.path,
      ...(listed.value.truncated && { truncated: true, note: `Stopped after ${MAX_RECURSIVE_ENTRIES} entries — list a subfolder instead.` }),
      ...pageOf(listed.value.entries, paging(args, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)),
    };
  },
};

const searchFilesTool: Tool = {
  name: "search_files",
  title: "Search Files",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Finds files anywhere in Files whose name contains the query (or whose text content does, like the search box " +
    "in Files), newest first, then matching Agent tools items (reference files and folders, downloads, packages — by name or " +
    "description). Case-insensitive. Each result has its full path and id (usable with get_file_info, read_file and " +
    "get_download_url's fileId) and matchedIn (name, content or description).",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Text to look for, e.g. 'invoice' or 'take_2.m4a'." },
      limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_LIMIT, description: `Results per page (default ${DEFAULT_SEARCH_LIMIT}).` },
      offset: { type: "integer", minimum: 0, description: "Skip this many results (from nextOffset)." },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async handler(args) {
    const query = argString(args, "query", { required: true })!.trim();
    if (!query) throw new McpToolError("'query' can't be empty.");
    const { entries, capped } = await searchFiles(query);
    return {
      query,
      ...(capped && { capped: true, note: "Too many matches — only the newest were searched. Narrow the query." }),
      ...pageOf(entries, paging(args, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)),
    };
  },
};

const getFileInfoTool: Tool = {
  name: "get_file_info",
  title: "Get a file's details",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Details of one file or folder in Files, by id or path: size, type, dates, protected, the task it came from, " +
    "and referencePath (the files/… path that, pasted into a task's description, copies it into the agent's " +
    "workspace). Agent tools reference files and folders (uploaded by the user or saved by agents) add their " +
    "description, the workloads they're offered to ('all' or a list) and who saved them (the user, or an agent's " +
    "task); other Agent tools items add their status and purpose. Downloadable " +
    "files carry a fileId for get_download_url.",
  inputSchema: { type: "object", properties: { id: ID_ARG, path: PATH_ARG }, additionalProperties: false },
  async handler(args) {
    return fileInfo(await target(args, true));
  },
};

const readFileTool: Tool = {
  name: "read_file",
  title: "Read a text file from Files",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Reads a text file from Files (a task output, one of the user's files or an Agent tools reference file) by id or path. Same " +
    `limits as read_task_file: up to ${MAX_API_FILE_SIZE / 1_000_000} MB, truncated after maxChars. Binary files ` +
    "(video, images, models) are refused — use get_download_url with the fileId instead.",
  inputSchema: {
    type: "object",
    properties: {
      id: ID_ARG,
      path: PATH_ARG,
      maxChars: { type: "integer", minimum: 100, maximum: 500000, description: "Truncate after this many characters (default 100000)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const maxChars = argNumber(args, "maxChars", { min: 100, max: 500000, integer: true }) ?? 100000;
    const t = await target(args, true);
    const r = await readFilesText(t, MAX_API_FILE_SIZE);
    if (!r.ok) throw new McpToolError(r.error);
    const id = t.kind === "row" ? t.row.id : t.kind === "agent-tool" ? t.entry.id : null;
    return { id, path: t.path, size: r.size, modifiedAt: r.modifiedAt, content: truncate(r.content, maxChars) };
  },
};

const AGENT_TOOL_KINDS = ["all", "downloads", "packages"] as const;

const listAgentToolsTool: Tool = {
  name: "list_agent_tools",
  title: "List agent tools",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The tools in Files → Agent tools: plugin downloads (FFmpeg, speech-to-text, voiceover, …) and " +
    "the pip/npm packages and files approved from agents' tool requests. Each has name, kind, version (when known), " +
    "size, purpose, status (installed, system, installing, queued, removing, failed) and, when it failed, the reason. " +
    "The reference files and folders there (uploaded by the user or saved by agents) are counted in referenceFiles " +
    "and listed by list_files path 'Agent tools'; get_plugin_status says which plugin is missing what.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: [...AGENT_TOOL_KINDS], description: "downloads = plugin downloads, packages = approved packages/files (default all)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const kind = argEnum(args, "kind", AGENT_TOOL_KINDS) ?? "all";
    const [entries, packagesRow] = await Promise.all([
      listAgentToolEntries(prisma),
      prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } }),
    ]);
    const desired = parseDesiredPackages(packagesRow?.value);
    const tools = entries
      .filter((e) => e.agentTool.kind !== "file")
      .filter((e) => kind === "all" || (kind === "downloads" ? e.agentTool.kind === "component" : e.agentTool.kind === "package"))
      .map((e) => {
        const ref = parseAgentToolEntryId(e.id);
        return agentToolSummary(e, {
          pluginLabel: ref?.kind === "component" ? findComponent(ref.id)?.pluginLabel ?? null : null,
          spec: ref?.kind === "package" ? desired[ref.id]?.spec ?? null : null,
        });
      });
    const referenceFiles = entries.filter((e) => e.agentTool.kind === "file").length;
    return {
      count: tools.length,
      tools,
      referenceFiles: { count: referenceFiles, hint: "list_files with path 'Agent tools' lists them; get_file_info shows each one's description and workloads." },
    };
  },
};

const getPluginStatusTool: Tool = {
  name: "get_plugin_status",
  title: "Get workload plugin status",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Whether each workload plugin (coding, general, design, video) is enabled and ready to run tasks — the same as " +
    "Settings → Plugins: readiness (ready / disabled / no-worker / missing), the capabilities no live worker has " +
    "yet, the required downloads still missing (missingTools) and every download's status; plus each worker's " +
    "hostname, whether it's live, its capabilities and the tools it reported (Settings → Plugins → Workers).",
  inputSchema: {
    type: "object",
    properties: {
      plugin: { type: "string", enum: WORKLOAD_PLUGINS.map((p) => p.id), description: "Only this plugin (default all)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const only = argEnum(args, "plugin", WORKLOAD_PLUGINS.map((p) => p.id) as [string, ...string[]]);
    const [enabled, heartbeats, componentsRow] = await Promise.all([
      getEnabledPlugins(prisma),
      listHeartbeats(prisma),
      prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }),
    ]);
    const overview = buildWorkloadsOverview({
      plugins: WORKLOAD_PLUGINS,
      enabled,
      heartbeats,
      desired: parseDesiredComponents(componentsRow?.value),
      now: new Date(),
      deployment: detectDeployment(process.env),
    });
    return {
      ...pluginStatusReport(overview, WORKLOAD_PLUGINS, only),
      manage: "Downloads and the Enable switches are in Settings → Plugins.",
    };
  },
};

export const FILES_TOOLS: Tool[] = [
  listFilesTool,
  searchFilesTool,
  getFileInfoTool,
  readFileTool,
  listAgentToolsTool,
  getPluginStatusTool,
];

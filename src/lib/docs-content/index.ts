// Registry of documentation topics served by the MCP `get_docs` tool. Each topic is the same
// content as its /docs page (see the per-topic modules), rendered as markdown for this deployment.
import { CONNECTORS_ENABLED } from "../connectors/registry";
import { API_ENDPOINTS } from "@/lib/api-endpoints";
import { buildDocsSearchIndex, type DocsSearchEntry } from "@/lib/docs-search";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { apiDocsMarkdown } from "./api";
import { approvalsDocsMarkdown } from "./approvals";
import { connectorsDocsMarkdown } from "./connectors";
import { designWorkflowDocsMarkdown } from "./design-workflow";
import { filesDocsMarkdown } from "./files";
import { llmGatewayMarkdown } from "./llm-gateway";
import { mcpDocsMarkdown, mcpSubAnchors, type McpDocsDefinitions } from "./mcp";
import { storageDocsMarkdown } from "./storage";
import { videoWorkflowDocsMarkdown } from "./video-workflow";
import { workloadsDocsMarkdown } from "./workloads";

export interface DocsTopic {
  id: string;
  title: string;
  /** Site path of the matching /docs page. */
  path: string;
  summary: string;
  render: (origin: string, mcp: McpDocsDefinitions) => string;
  /**
   * Maps each `##` heading of the rendered markdown to the id of the matching section on the
   * page (`""` = content before the first `##`), so docs search can jump straight to it.
   * Keep in sync with the section ids in src/app/docs/<topic>/page.tsx.
   */
  anchors: Record<string, string>;
  /** Deeper headings with their own id on the page (see DocsSearchSource.subAnchors). */
  subAnchors?: (mcp: McpDocsDefinitions) => Record<string, string>;
}

/**
 * Topic ids that only make sense while a particular workload plugin is enabled (a plugin's
 * manifest lists its own topic ids in `docsTopics`, e.g. src/plugins/video/manifest.ts).
 * Built once from the registry so a new plugin's docs topic is gated automatically.
 */
const PLUGIN_GATED_TOPICS: Record<string, string> = Object.fromEntries(
  WORKLOAD_PLUGINS.flatMap((p) => (p.docsTopics ?? []).map((topicId) => [topicId, p.id])),
);

/** Topic ids visible for a given enabled-plugins map (gated topics need their plugin on). */
export function availableDocsTopicIds(enabled: Record<string, boolean>): string[] {
  return DOCS_TOPICS.map((t) => t.id).filter((id) => {
    const pluginId = PLUGIN_GATED_TOPICS[id];
    return !pluginId || enabled[pluginId];
  });
}

export const DOCS_TOPICS: DocsTopic[] = [
  {
    id: "api",
    title: "REST API",
    path: "/docs/api",
    summary: "The public REST API (/api/v1): create, start, get, update and list tasks (including review-only tickets that go straight to In Review), read their output files, and list, save, update and remove saved repositories from your own code. Auth with tm_live_ API keys.",
    render: (origin) => apiDocsMarkdown(origin),
    anchors: {
      "": "overview",
      Authentication: "overview",
      "Base URL": "overview",
      Errors: "overview",
      ...Object.fromEntries(API_ENDPOINTS.map((e) => [e.summary, e.id])),
    },
  },
  {
    id: "llm-gateway",
    title: "OpenAI / Anthropic-compatible API",
    path: "/docs/llm-gateway",
    summary: "Use the Task Manager as a drop-in OpenAI or Anthropic API endpoint that runs on the default AI provider: base URLs, SDK setup, model selection, per-provider support, errors.",
    render: (origin) => llmGatewayMarkdown(origin),
    anchors: {
      "": "overview",
      Setup: "setup",
      "Choosing a model": "models",
      "What works on each provider": "providers",
      Endpoints: "endpoints",
      Errors: "errors",
      "Good to know": "notes",
    },
  },
  {
    id: "mcp",
    title: "MCP server",
    path: "/docs/mcp",
    summary: "This MCP server: token setup, client configuration (Claude Code, Claude Desktop, Cursor, VS Code), example requests, the full tools and prompts reference, using the servers you connect in the assistant chat, security and troubleshooting.",
    render: (origin, mcp) => mcpDocsMarkdown(origin, mcp),
    subAnchors: mcpSubAnchors,
    anchors: {
      "": "overview",
      Setup: "setup",
      Examples: "examples",
      "Built-in prompts": "prompts",
      "Tools reference": "tools",
      "Servers you connect": "connected-servers",
      Security: "security",
      Troubleshooting: "troubleshooting",
    },
  },
  {
    id: "workloads",
    title: "Workload plugins",
    path: "/docs/workloads",
    summary: "What workloads (Coding, General, Design, Video) are, turning optional plugins on or off in Settings → Plugins, downloading a plugin's tools (FFmpeg, speech-to-text, motion graphics), the Library of files agents can use on any task, and worker capabilities and readiness.",
    render: (origin) => workloadsDocsMarkdown(origin),
    anchors: {
      "": "overview",
      "Built-in workloads": "plugins",
      "Turning on an optional plugin": "enabling",
      "Library files for agents": "library",
      "Worker capabilities & readiness": "capabilities",
      "Teams per workload": "teams",
      Troubleshooting: "troubleshooting",
    },
  },
  {
    id: "storage",
    title: "Storage connections",
    path: "/docs/storage",
    summary: "Connect an S3 or S3-compatible bucket in Settings → Storage, stage task inputs from it and upload outputs to it, prefix placeholders, and how credentials stay out of the agent's reach.",
    render: (origin) => storageDocsMarkdown(origin),
    anchors: {
      "": "overview",
      "Connecting a bucket": "connecting",
      "Using storage on a task": "using",
      "Prefixes and placeholders": "prefixes",
      Security: "security",
      Troubleshooting: "troubleshooting",
    },
  },
  {
    id: "connectors",
    title: CONNECTORS_ENABLED ? "Connectors" : "Vault",
    path: "/docs/connectors",
    summary: CONNECTORS_ENABLED
      ? "Connect Google Calendar, Gmail, Google Drive and Notion so agents can use them as tools: OAuth app setup and env vars, read-only by default with opt-in write access, selecting connectors per task (form, REST `connectors`, MCP), the tools and their size limits, the audit log, an example weekly-report recurring task, and the Vault: encrypted API keys granted per task/agent, injected as env vars, scrubbed from logs, with per-use approval and an access log."
      : "Encrypted API keys and other secrets, granted per task or agent, injected as env vars at run time, scrubbed from logs, with per-use approval and an access log.",
    render: (origin) => connectorsDocsMarkdown(origin),
    anchors: !CONNECTORS_ENABLED ? { "": "overview", "How it works": "vault", Troubleshooting: "troubleshooting" } : {
      "": "overview",
      "Setting up the OAuth apps": "setup",
      "Connecting an account": "connecting",
      "Write access": "write",
      "Using connectors on a task": "using",
      Tools: "tools",
      "Example: a weekly report": "example",
      "Security and audit": "security",
      "Vault: secrets for services without a connector": "vault",
      Troubleshooting: "troubleshooting",
    },
  },
  {
    id: "approvals",
    title: "Approval rules",
    path: "/docs/approvals",
    summary: "Approval rules that make risky actions wait for you — pushing to a protected branch, posting publicly, sending external messages, tasks estimated over a cost, using stored secrets: global and per-agent rules and which one wins, deciding in the Inbox, what the agent is told, runs that flag their result for your attention, the audit log, and the REST/MCP equivalents.",
    render: (origin) => approvalsDocsMarkdown(origin),
    anchors: {
      "": "overview",
      "What rules cover": "actions",
      "Where rules live": "scopes",
      Deciding: "deciding",
      "What the agent sees": "agent",
      "Flagged runs": "flagged",
      "Audit log": "audit",
      "API and MCP": "api",
    },
  },
  {
    id: "files",
    title: "Files",
    path: "/docs/files",
    summary: "The Files section: the Task outputs and Agent tools folders, one folder per task with a v1, v2, … subfolder per version, selecting/moving/searching, in-browser viewing (video, audio, HTML, CSV, markdown), and cleaning up — deleting a task's outputs, file retention and protecting files.",
    render: (origin) => filesDocsMarkdown(origin),
    anchors: {
      "": "overview",
      "What's in Files": "layout",
      "Task outputs and versions": "outputs",
      "Selecting, moving and searching": "managing",
      "Viewing files": "viewing",
      "Cleaning up": "cleanup",
      Troubleshooting: "troubleshooting",
    },
  },
  {
    id: "video-workflow",
    title: "Video workflow",
    path: "/docs/video-workflow",
    summary: "The Video workload: turning it on, creating a video task from footage in storage, the output/manifest.json deliverables list, per-file review, and the starter editing team. Only relevant while the Video plugin is enabled.",
    render: (origin) => videoWorkflowDocsMarkdown(origin),
    anchors: {
      "": "overview",
      "Turning it on": "enabling",
      "Creating a video task": "creating",
      "The deliverables manifest": "manifest",
      "Reviewing deliverables": "review",
      "The starter team": "team",
    },
  },
  {
    id: "design-workflow",
    title: "Design workflow",
    path: "/docs/design-workflow",
    summary: "The Design workload: creating a design task, reviewing the rendered mockups, handing a finished design off to a coding task with \"Implement this design\", and the starter design team. Only relevant while the Design plugin is enabled.",
    render: (origin) => designWorkflowDocsMarkdown(origin),
    anchors: {
      "": "overview",
      "Creating a design task": "creating",
      "Reviewing the mockups": "review",
      "Implement this design": "implement",
      "The starter team": "team",
    },
  },
];

export const DOCS_TOPIC_IDS = DOCS_TOPICS.map((t) => t.id);

/**
 * `enabled` (the Settings → Plugins map) hides plugin-gated topics (video/design workflow)
 * while their plugin is off — omit it to list every topic (the /docs site build has no
 * "current install" to gate against).
 */
export function docsTopicIndex(origin: string, enabled?: Record<string, boolean>) {
  const base = origin.replace(/\/+$/, "");
  const ids = enabled ? new Set(availableDocsTopicIds(enabled)) : null;
  return DOCS_TOPICS.filter((t) => !ids || ids.has(t.id)).map((t) => ({ topic: t.id, title: t.title, url: `${base}${t.path}`, summary: t.summary }));
}

/** The topic as markdown, or null for an unknown id (or one hidden by `enabled`, see docsTopicIndex). */
export function renderDocsTopic(id: string, origin: string, mcp: McpDocsDefinitions, enabled?: Record<string, boolean>) {
  if (enabled && !availableDocsTopicIds(enabled).includes(id)) return null;
  const topic = DOCS_TOPICS.find((t) => t.id === id);
  if (!topic) return null;
  return {
    topic: topic.id,
    title: topic.title,
    url: `${origin.replace(/\/+$/, "")}${topic.path}`,
    markdown: topic.render(origin, mcp),
  };
}

/** The /docs search index: every topic split into sections (see src/lib/docs-search.ts). */
export function docsSearchIndex(origin: string, mcp: McpDocsDefinitions, enabled?: Record<string, boolean>): DocsSearchEntry[] {
  const ids = enabled ? new Set(availableDocsTopicIds(enabled)) : null;
  return buildDocsSearchIndex(
    DOCS_TOPICS.filter((t) => !ids || ids.has(t.id)).map((t) => ({
      title: t.title,
      path: t.path,
      markdown: t.render(origin, mcp),
      anchors: t.anchors,
      subAnchors: t.subAnchors?.(mcp),
    })),
  );
}

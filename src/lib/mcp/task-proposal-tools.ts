// MCP tools for suggested tasks — to-do tasks proposed by scheduled read-only scans of opted-in
// saved repositories (src/lib/task-suggestions.ts). Same service layer
// (src/lib/task-suggestions-store.ts) as the Suggested page and /api/v1/task-proposals.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { PROPOSAL_VIEWS } from "@/lib/task-suggestions";
import {
  acceptProposal,
  bulkProposalAction,
  dismissProposal,
  listProposals,
  startSuggestionScan,
  type ProposalServiceResult,
} from "@/lib/task-suggestions-store";

type Ctx = { createdByUserId?: string | null };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: ProposalServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_task_proposals to see the ids." : ""}`);
  return result.value;
}

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;

const listTaskProposalsTool: Tool = {
  name: "list_task_proposals",
  title: "List suggested tasks from repository scans",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Saved repositories with suggestionsEnabled (update_repository) are scanned on a schedule (suggestionsSchedule, " +
    "default Mondays 06:00) by a read-only agent that proposes up to suggestionsMaxProposals to-do tasks (default 5): " +
    "TODO/FIXME work, outdated dependencies, missing tests, bugs, security issues, dead code, docs, small UX fixes. " +
    "Each proposal has a title, an agent-ready description, a rationale, a size (xs/s/m/l) and a category; duplicates " +
    "of open tasks and earlier proposals are dropped. Defaults to pending proposals. Also returns every saved repo's " +
    "scan status (enabled, schedule, last scan with its cost, next scan).",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...PROPOSAL_VIEWS], description: "Which proposals (default pending)." },
      repoUrl: { type: "string", description: "Only this repository's proposals." },
      limit: { type: "number", minimum: 1, maximum: 200, description: "At most this many (default 50)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listProposals(args as Record<string, unknown>));
  },
};

const acceptTaskProposalTool: Tool = {
  name: "accept_task_proposal",
  title: "Accept a suggested task",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Turns a proposal into a real task on its repository, with the repo's saved defaults. By default it's parked in " +
    "the backlog (To Do, not started); start: true queues it at once. title/description edit it first. Pass ids " +
    "(instead of id) to accept several at once.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Proposal id (from list_task_proposals)." },
      ids: { type: "array", items: { type: "string" }, description: "Several proposal ids (no edits)." },
      start: { type: "boolean", description: "Start the task immediately (default false)." },
      title: { type: "string", description: "Edited title (single id only)." },
      description: { type: "string", description: "Edited description — the agent's instructions (single id only)." },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const { id, ids, ...body } = args as Record<string, unknown>;
    if (ids !== undefined) return unwrap(await bulkProposalAction({ ids, action: "accept", start: body.start }, userOf(ctx)));
    if (id === undefined) throw new McpToolError("Pass id (or ids).");
    return { accepted: true, ...unwrap(await acceptProposal(id, body, userOf(ctx))) };
  },
};

const dismissTaskProposalTool: Tool = {
  name: "dismiss_task_proposal",
  title: "Dismiss a suggested task",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Dismisses a proposal. The optional reason is shown to later scans of the repo, and look-alike proposals are " +
    "dropped for 90 days. Pass ids (instead of id) to dismiss several at once.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Proposal id." },
      ids: { type: "array", items: { type: "string" }, description: "Several proposal ids." },
      reason: { type: "string", description: "Why not — fed into later scans." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const { id, ids, reason } = args as Record<string, unknown>;
    if (ids !== undefined) return unwrap(await bulkProposalAction({ ids, action: "dismiss", reason }));
    if (id === undefined) throw new McpToolError("Pass id (or ids).");
    return { dismissed: true, proposal: unwrap(await dismissProposal(id, { reason })) };
  },
};

const scanRepositoryTool: Tool = {
  name: "scan_repository_for_tasks",
  title: "Scan a repository for suggested tasks now",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Starts a suggested-task scan of a saved repository now (whether or not it opted in to scheduled scans): a " +
    "read-only agent task (label suggestion-scan) with the repo's provider/model and budget defaults. Its proposals " +
    "show up in list_task_proposals once it finishes, usually within minutes. Fails while a scan is already running.",
  inputSchema: {
    type: "object",
    properties: { repoUrl: { type: "string", description: "The saved repository's URL (see list_repositories)." } },
    required: ["repoUrl"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return { started: true, ...unwrap(await startSuggestionScan(args.repoUrl, { trigger: "manual", createdByUserId: userOf(ctx) })) };
  },
};

export const TASK_PROPOSAL_TOOLS: Tool[] = [listTaskProposalsTool, acceptTaskProposalTool, dismissTaskProposalTool, scanRepositoryTool];

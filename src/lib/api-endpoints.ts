// Machine-readable description of the public API (/api/v1/*), used to render both the
// written docs at /docs/api and the interactive "Try it" console embedded in that page.
// Keeping the two views driven by one spec means the docs can't drift from what the
// playground actually sends — and describing a new endpoint here is the only step
// needed to document it (see src/app/docs/api/page.tsx, which just maps over this array).
//
// This deliberately mirrors OpenAPI's shape (params/requestBody/responses) without
// pulling in a dependency — swap it for a real OpenAPI doc later if this grows.

import { CONNECTORS_ENABLED } from "./connectors/registry";
import { uploadCurlScript } from "./upload-script";
import { REPO_SETTING_FIELDS } from "./repo-fields";

export interface ApiParam {
  name: string;
  type: string;
  required?: boolean;
  description: string;
  example?: string;
}

export interface ApiEndpoint {
  /** Also used as the in-page anchor id and DOCS_NAV target. */
  id: string;
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Path template, e.g. "/api/v1/tasks/{id}". */
  path: string;
  summary: string;
  description: string;
  pathParams?: ApiParam[];
  queryParams?: ApiParam[];
  bodyParams?: ApiParam[];
  /** Pretty-printed JSON string used to prefill the "Try it" request body editor. */
  bodyExample?: string;
  successStatus: number;
  /** Pretty-printed JSON string shown as the example response. */
  responseExample: string;
  /** An extra code sample shown after the description (e.g. a shell script). */
  codeExample?: { title: string; language: string; code: string };
}

const TEAM_EXAMPLE = {
  id: "clt9team0000",
  name: "Video pipeline",
  isDefault: false,
  workload: "video",
  members: [
    { id: "cltm0001", name: "Selects", instructions: "Pick the best takes and log them.", position: 0, requiresApproval: true, effort: "low", modelTier: "fast" },
    { id: "cltm0002", name: "Editor", instructions: "Cut the timeline from the approved selects.", position: 1, requiresApproval: false, effort: null, modelTier: "strong" },
    { id: "cltm0003", name: "Grader", instructions: "Colour grade and export.", position: 2, requiresApproval: false, effort: null, modelTier: null },
  ],
  createdAt: "2026-08-01T12:00:00.000Z",
  updatedAt: "2026-08-01T12:00:00.000Z",
};

const WEBHOOK_EXAMPLE = {
  id: "clw0hook0000",
  name: "Sentry → fix tasks",
  publicId: "3f2b8c1e-5d4a-4f7b-9c2e-8a1d6b0e4f21",
  triggerPath: "/api/webhooks/receive/3f2b8c1e-5d4a-4f7b-9c2e-8a1d6b0e4f21",
  triggerUrl: "https://tasks.example.com/api/webhooks/receive/3f2b8c1e-5d4a-4f7b-9c2e-8a1d6b0e4f21",
  mode: "assistant",
  secretToken: "***",
  assistantInstructions: "For Sentry errors in logs-saas, create a fix task and start it.",
  runAsUserId: null,
  allowedActions: null,
  effectiveAllowedActions: ["create_tasks", "start_task", "send_task_message", "update_task"],
  maxTasksPerEvent: 5,
  rateLimitPerHour: 30,
  isEnabled: true,
  createdByUserId: "clu0user0000",
  createdAt: "2026-12-21T09:00:00.000Z",
  updatedAt: "2026-12-21T09:00:00.000Z",
};

const WEBHOOK_ID_PARAM: ApiParam = { name: "id", type: "string", required: true, description: "Webhook id (from GET /api/v1/webhooks).", example: "clw0hook0000" };

const WEBHOOK_BODY_PARAMS: ApiParam[] = [
  { name: "name", type: "string", required: true, description: "Webhook name." },
  { name: "secretToken", type: "string", required: true, description: "The signing secret. Write-only: responses show `***`." },
  { name: "mode", type: "string", description: "`assistant` (the payload starts an assistant chat), `task` (a task from the templates, the default) or `pr_review`." },
  { name: "assistantInstructions", type: "string", description: "Assistant mode: what to do with events, put in front of the payload." },
  { name: "runAsUserId", type: "string", description: "Assistant mode: the account the chat runs as (owns its tasks). null = the webhook's owner." },
  { name: "allowedActions", type: "string[]", description: "Assistant mode: write tools the assistant may use, e.g. `[\"create_tasks\", \"start_task\"]`. null = the defaults (create_tasks, start_task, send_task_message, update_task). Destructive tools (delete_task, delete_file, remove_repository, delete_team, delete_skill) only when listed. Read tools are always allowed." },
  { name: "maxTasksPerEvent", type: "integer", description: "Assistant mode: most tasks one delivery may create (0–100, default 5)." },
  { name: "rateLimitPerHour", type: "integer", description: "Assistant mode: deliveries accepted per hour (1–1000, default 30); more get 429." },
  { name: "taskTitle", type: "string", description: "Task mode: title template (`{{body.field}}`, `{{headers.name}}`). Required in task mode." },
  { name: "taskDescription", type: "string", description: "Task mode: description template. Required in task mode." },
  { name: "isEnabled", type: "boolean", description: "Default true." },
];

const ASSISTANT_WEBHOOK_CURL = `BODY='{"action":"created","data":{"error":{"title":"TypeError in logs-saas"}}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST "$TRIGGER_URL" \\
  -H "Content-Type: application/json" \\
  -H "X-Webhook-Signature: sha256=$SIG" \\
  -H "X-Delivery-Id: evt-1234" \\
  -d "$BODY"
# → 202 {"accepted":true,"eventId":"…","conversationId":"…","conversationUrl":"…/chat?c=…"}`;

const TEAM_ID_PARAM: ApiParam = { name: "id", type: "string", required: true, description: "Team id (from GET /api/v1/teams).", example: "clt9team0000" };
const MEMBER_ID_PARAM: ApiParam = { name: "memberId", type: "string", required: true, description: "Member id (from the team's `members`).", example: "cltm0002" };
const MEMBER_PARAMS: ApiParam[] = [
  { name: "name", type: "string", required: true, description: "Stage/role name, e.g. Planner, Editor." },
  { name: "instructions", type: "string", description: "What this stage does; added to its prompt with the previous stage's output." },
  { name: "requiresApproval", type: "boolean", description: "Pause the pipeline after this stage until a human approves it. Default false." },
  {
    name: "effort",
    type: "string | null",
    description:
      "Effort for this stage only: `low`, `medium`, `high`, `xhigh`, `max`, or `smart` (sized for the stage's role). " +
      "Omit or `null` to inherit the task's effort. A provider that can't take the level uses the closest one it supports.",
  },
  {
    name: "modelTier",
    type: "string | null",
    description:
      "Provider-agnostic model capability for this stage: `fast`, `balanced` or `strong`, never a model id. The AI " +
      "provider connection running the task maps it to one of its models (Settings → AI); a model pinned on the task " +
      "wins. Omit or `null` to inherit the task's model.",
  },
];
const TEAM_ERRORS =
  "Errors: 400 `invalid_request` for invalid values, 404 `team_not_found` / `member_not_found` for an unknown id.";

const AGENT_EXAMPLE = {
  id: "cmagent0001",
  name: "Docs keeper",
  goal: "Every public endpoint of acme/api is documented in docs/api.md.",
  successMetric: "documented endpoints",
  metricTarget: 40,
  metricCurrent: 31,
  metricNote: null,
  metricUpdatedAt: "2026-12-21T09:01:12.000Z",
  instructions: "Small PRs, one endpoint each. Match the existing docs style.",
  repos: [{ url: "https://github.com/acme/api.git", alias: "api", baseBranch: "agents", afterCompletion: "target", targetBranch: "agents" }],
  connectors: [],
  teamId: null,
  schedule: "0 9 * * 1-5",
  triggers: ["task_failed"],
  budgets: { perCycleTokens: 200000, perWeekTokens: 2000000, perGoalTokens: null },
  maxNewTasksPerCycle: 3,
  triageEnabled: true,
  requireTaskApproval: false,
  requireMemoryApproval: false,
  status: "active",
  statusReason: null,
  memoryCapTokens: 2000,
  memoryExpiryDays: 60,
  selfReviewEnabled: true,
  lastSelfReviewAt: "2026-12-18T09:10:00.000Z",
  lastWokeAt: "2026-12-21T09:00:00.000Z",
  createdAt: "2026-12-14T10:00:00.000Z",
  updatedAt: "2026-12-21T09:04:12.000Z",
  team: null,
  memory: { pinned: 1, notes: 1, pending: 1, learnedTokens: 21, capTokens: 2000 },
  spend: { week: { usd: 1.82, tokens: 612000 }, goal: { usd: 7.4, tokens: 2480000 } },
  openTaskCount: 2,
  nextWakeAt: "2026-12-22T09:00:00.000Z",
};

const CYCLE_EXAMPLE = {
  id: "cmcycle0001",
  agentId: "cmagent0001",
  trigger: "schedule",
  triggerDetail: "0 9 * * 1-5",
  status: "completed",
  inputSummary: "# Agent: Docs keeper\nWoken by: schedule (0 9 * * 1-5)\n\n## Goal\n…",
  triage: { result: "work", reason: "No open to-dos and 9 endpoints still undocumented.", model: "claude-haiku-4-5", inputTokens: 820, outputTokens: 24, cost: 0.0009 },
  taskId: "clt9cycle001",
  tier: "strong",
  actions: [
    { type: "task", id: "clt9task0101", title: "Document GET /items" },
    { type: "proposal", id: "cmprop0007", title: "Split docs/api.md per resource" },
    { type: "memory", detail: "Saved a memory note: “/billing docs need the finance team's sign-off”" },
  ],
  summary: "Queued the next endpoint and proposed splitting the docs file.",
  update: "Docs now cover 31 of 40 endpoints. One task is waiting for your approval.",
  inputTokens: 96000,
  outputTokens: 2100,
  estimatedCost: 0.21,
  error: null,
  createdAt: "2026-12-21T09:00:05.000Z",
  finishedAt: "2026-12-21T09:04:12.000Z",
};

const INBOX_ITEM_EXAMPLE = {
  id: "review:clt9task0001",
  kind: "review",
  type: "review",
  tag: "Finished · Review",
  title: "Document the /billing endpoints",
  summary: "Added docs/api.md sections for the 4 billing endpoints, with request and response examples.",
  body: "Added docs/api.md sections for the 4 billing endpoints, with request and response examples.\n\n- GET /billing/invoices\n- …",
  preview: { kind: "links", items: [{ label: "Pull request", href: "https://github.com/acme/api/pull/412" }] },
  createdAt: "2026-12-21T09:30:00.000Z",
  tone: "review",
  agent: { id: "cmagent0001", name: "Docs keeper", href: "/agents/cmagent0001", initials: "DK", avatarBg: "#e7efff", avatarFg: "#2f4fb3" },
  task: { id: "clt9task0001", title: "Document the /billing endpoints", href: "/tasks/clt9task0001", workload: "coding", context: "api", contextIsRepo: true, status: "completed", repos: ["api"] },
  workload: "coding",
  repos: ["api"],
  read: false,
  result: { source: "agent", text: "Documented all four billing endpoints in docs/api.md, with request and response examples.", truncated: false, length: 87 },
  href: "/tasks/clt9task0001",
  actions: {
    primary: { decision: "approve", label: "Mark done", feedback: "optional", done: "Marked done" },
    secondary: { decision: "reject", label: "Request changes", feedback: "required", done: "Changes requested" },
    reply: { decision: "reply", label: "Reply", feedback: "required", done: "Follow-up sent" },
  },
  replyPlaceholder: "Reply to Docs keeper…",
};

const AGENT_ID_PARAM: ApiParam = { name: "id", type: "string", required: true, description: "Agent id (from GET /api/v1/agents).", example: "cmagent0001" };
const AGENT_FIELD_PARAMS: ApiParam[] = [
  { name: "name", type: "string", description: "Short name. Required on create." },
  { name: "goal", type: "string", description: "What the agent works toward. Required on create." },
  { name: "successMetric", type: "string", description: "How success is measured, in words." },
  { name: "metricTarget", type: "number | null", description: "Optional numeric target." },
  { name: "metricCurrent", type: "number | null", description: "Latest measured value (cycles update it too)." },
  { name: "instructions", type: "string", description: "Role and standing instructions for every cycle." },
  { name: "repos", type: "(string | { url, alias?, baseBranch?, afterCompletion?, targetBranch? })[] | null", description: "Limit the agent to these repositories (names of saved or recently used ones, or URLs). Empty or null: it chooses among the saved and recently used repositories from its goal and instructions, and uses their saved defaults. Cycles read them (read-only); its tasks run in them. An entry can carry the agent's own branch settings for that repository: `baseBranch` (the branch its runs start from), `afterCompletion` (`branch`, `target`, `main` or `pr`) and `targetBranch` (required with `target`; giving only this implies it). They beat the repository's saved defaults and are beaten by a value set on the task; unset ones are left out of the response. The branches must exist on the remote, or the task fails. On PATCH the list replaces the repositories, but one that stays keeps the branch settings its entry leaves out; `null` clears one. Existing tasks keep their branches." },
  ...(CONNECTORS_ENABLED ? [{ name: "connectors", type: "string[] | null", description: "Connectors its runs may use (gmail, google-calendar, google-drive, notion)." }] : []),
  { name: "teamId", type: "string | null", description: "Team pipeline the tasks it creates run through." },
  { name: "schedule", type: "string | null", description: "Cron expression for scheduled wakes; null = triggers and wake only." },
  { name: "triggers", type: "string[] | null", description: "Events that wake it: `task_completed`, `task_failed` (one of its tasks), `proposal_decided` (one of its proposals). At most one event wake per 5 minutes." },
  { name: "budgets", type: "object | null", description: "Hard token limits, null = none (agents have no money limits; cost is reported, never capped): `perCycleTokens` (one wake's triage + planning run), `perWeekTokens` (rolling 7 days), `perGoalTokens` (all-time). Usage counts every task the agent owns plus triage calls: input, output and cache writes, not cache reads. When one is reached the agent stops, its queued tasks are parked and its status becomes `blocked`. On PATCH only the keys given change; `null` clears them all." },
  { name: "maxNewTasksPerCycle", type: "number", description: "Tasks + proposals one cycle may create, 1–25 (default 3)." },
  { name: "triageEnabled", type: "boolean", description: "Cheap triage call on the fast model first; the strong-tier planning run only starts when it finds work. Default true." },
  { name: "requireTaskApproval", type: "boolean", description: "Ask before creating tasks: every task a cycle plans waits on the agent's Approvals tab (`GET /api/v1/task-proposals`) and is only created once approved. Default false (tasks are created and start right away). Tasks you give the agent yourself are not affected." },
  { name: "requireMemoryApproval", type: "boolean", description: "Ask before saving memory notes: every learned note the agent wants to keep, and every note change its self-review suggests, waits for your approval. Default false: it saves and corrects its own learned notes itself (listed in the cycle's `actions`), except a self-review change that loosens a restriction. Pinned facts are never the agent's to change. An agent's own runs can't change this setting." },
  { name: "memoryCapTokens", type: "number", description: "Hard cap on the total size of its learned notes, in tokens (100–20000, default 2000). Pinned facts and notes themselves are edited through `/agents/{id}/memory`." },
  { name: "memoryExpiryDays", type: "number", description: "A learned note no planning cycle uses for this many days is forgotten (1–365, default 60)." },
  { name: "memoryExpiryCycles", type: "number", description: "Deprecated (input only): the old cycle-based setting, still accepted and converted to `memoryExpiryDays` using the agent's schedule (one day per cycle without one). `memoryExpiryDays` wins when both are given." },
  { name: "selfReviewEnabled", type: "boolean", description: "About once a week the agent reviews the feedback its work got and proposes edits to its own instructions or learned notes. Instruction edits always wait in the Inbox for your approval; note edits only with `requireMemoryApproval` on or when they loosen a restriction. Default true. See `/agents/{id}/reviews`." },
];

const MEMORY_NOTE_EXAMPLE = {
  id: "cmnote0002",
  kind: "learned",
  status: "active",
  text: "/billing docs need the finance team's sign-off before the PR is opened.",
  reason: "Two billing PRs were sent back for missing sign-off.",
  tokens: 18,
  lastUsedCyclesAgo: 1,
  lastUsedDaysAgo: 2,
  expiresInDays: 58,
  lastUsedAt: "2026-12-20T09:04:12.000Z",
  cycleId: "cmcycle0000",
  createdAt: "2026-12-18T09:04:12.000Z",
  updatedAt: "2026-12-20T09:04:12.000Z",
};

const MEMORY_EXAMPLE_AGENT = {
  agentId: "cmagent0001",
  capTokens: 2000,
  expiryDays: 60,
  requireApproval: false,
  cycle: 12,
  usage: { learnedTokens: 18, pinnedTokens: 9, capTokens: 2000, remainingTokens: 1982, fraction: 0.009 },
  pinned: [{ ...MEMORY_NOTE_EXAMPLE, id: "cmnote0001", kind: "pinned", text: "Docs live in docs/api.md, one section per endpoint.", reason: null, tokens: 9, lastUsedCyclesAgo: null, lastUsedDaysAgo: null, expiresInDays: null, cycleId: null }],
  notes: [MEMORY_NOTE_EXAMPLE],
  pending: [{ ...MEMORY_NOTE_EXAMPLE, id: "cmnote0003", status: "pending", text: "The /orders examples are generated by scripts/examples.ts.", reason: "Saves re-discovering it.", lastUsedCyclesAgo: null, lastUsedDaysAgo: null, expiresInDays: null }],
  block: "## Memory\nPinned facts (from your user; always follow them):\n- Docs live in docs/api.md, one section per endpoint.\n…",
};

const MEMORY_DESCRIPTION =
  "An agent's memory is small on purpose. **Pinned facts** are written by you and stay until you edit or delete them. " +
  "**Learned notes** are saved, and corrected when they get outdated, by the agent at the end of a cycle (or with `POST …/memory/notes`). " +
  "With the agent's `requireMemoryApproval` on (`requireApproval` here) new ones wait on its Memory tab (`pending`, not in the Inbox) and are only kept " +
  "once approved. Their total size is capped (`capTokens`; a note that doesn't fit is refused), and a note no " +
  "planning cycle uses for `expiryDays` days is forgotten. Both are injected into every cycle as one compact block " +
  "(`block`). Task history and logs are not memory; they stay searchable through the task endpoints.";

const SELF_REVIEW_DESCRIPTION =
  "About once a week (when `selfReviewEnabled`) an agent reviews the feedback its work got from you (proposals accepted or " +
  "dismissed and why, review comments, approvals with and without changes, failed tasks) and may suggest edits to its own " +
  "instructions or learned notes, each with an explanation and links to the evidence. An instructions edit always waits in the " +
  "Inbox (an `agent_suggestion` item) and only applies once you approve it. A change to learned notes waits too when it loosens a " +
  "restriction or the agent's `requireMemoryApproval` is on; otherwise it is applied right away (`status: \"approved\"`, " +
  "`decidedBy: \"auto\"`). Suggestions never touch the goal, budgets, " +
  "permissions, approval rules, connectors, secrets, repositories, schedule or pinned facts. A suggestion that would remove " +
  "or loosen a restriction is flagged with `weakensRestriction`.";

const SELF_REVIEW_EXAMPLE = {
  agentId: "cmagent0001",
  enabled: true,
  requireMemoryApproval: false,
  lastReviewAt: "2026-12-18T09:10:00.000Z",
  nextReviewAt: "2026-12-25T09:10:00.000Z",
  reviews: [{ id: "cmreview0001", agentId: "cmagent0001", trigger: "schedule", status: "completed", summary: "Two reviews asked for parameter tables.", feedbackCount: 6, suggestionCount: 1, model: "strong-model", inputTokens: 4200, outputTokens: 380, costUsd: 0.03, error: null, createdAt: "2026-12-18T09:10:00.000Z", finishedAt: "2026-12-18T09:10:20.000Z" }],
  pending: [{
    id: "cmsugg0001", agentId: "cmagent0001", reviewId: "cmreview0001", kind: "instructions", status: "pending",
    title: "Put parameters in a table", explanation: "Two reviews asked for the parameters as a table.",
    evidence: [{ type: "task", id: "clt9task0101", title: "Document GET /users" }, { type: "task", id: "clt9task0102", title: "Document GET /items" }],
    beforeText: "Small PRs, one endpoint each. Match the existing docs style.",
    afterText: "Small PRs, one endpoint each. Match the existing docs style.\nList parameters in a table.",
    noteOps: null, noteSnapshot: null, weakensRestriction: false, rejectReason: null, appliedText: null, decidedBy: null, decidedAt: null,
    createdAt: "2026-12-18T09:10:20.000Z",
  }],
  decided: [],
  versions: [
    { id: "cmver0002", agentId: "cmagent0001", text: "Small PRs, one endpoint each. Match the existing docs style.", source: "edit", actor: "cmuser0001", suggestionId: null, restoredFromId: null, createdAt: "2026-12-16T10:00:00.000Z", current: true },
    { id: "cmver0001", agentId: "cmagent0001", text: "Small PRs, one endpoint each.", source: "created", actor: "cmuser0001", suggestionId: null, restoredFromId: null, createdAt: "2026-12-14T10:00:00.000Z", current: false },
  ],
  weekTokens: 4580,
  weekCostUsd: 0.03,
};

export const API_BASE_PATH = "/api/v1";

const UPLOAD_SCRIPT_EXAMPLE = uploadCurlScript({
  uploadUrl: "https://tasks.example.com/api/v1/uploads/8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f",
  uploadToken: "tm_upl_…",
  filePath: "interview.mp4",
  chunkBytes: 8388608,
});

const REPO_SETTING_PARAMS: ApiParam[] = REPO_SETTING_FIELDS.map((f) => ({ name: f.name, type: f.type, description: f.description }));

const SAVED_REPO_EXAMPLE = {
  url: "https://github.com/acme/api.git",
  alias: "api",
  defaultBranch: "develop",
  defaultGitMode: "pr",
  defaultTargetBranch: null,
  defaultContext: null,
  defaultPriority: "high",
  defaultEffort: null,
  defaultCostBudget: null,
  defaultTokenBudget: null,
  defaultAiProviderId: null,
  defaultUseSmartProvider: null,
  defaultModel: null,
  defaultLabels: ["backend"],
  defaultCreateValidationTask: null,
  defaultAllowSubtasks: null,
  defaultTeamId: null,
  defaultWorkload: null,
  maxConcurrentTasks: 2,
  memoryEnabled: true,
};

const PROPOSAL_EXAMPLE = {
  id: "cmprop0001",
  status: "pending",
  repoUrl: "https://github.com/acme/api.git",
  repoAlias: "api",
  title: "Replace deprecated request library with fetch",
  description: "In src/http/client.ts the deprecated `request` package is used for all outbound calls. Replace it with the built-in fetch, keep the retry behaviour, remove `request` from package.json and run the test suite.",
  rationale: "`request` has been deprecated since 2020 and pulls in two packages with known advisories.",
  size: "m",
  category: "dependencies",
  dismissReason: null,
  taskId: null,
  scanId: null,
  agentId: "cmagent0001",
  plannedTask: false,
  repos: ["api"],
  branches: {
    repos: [{ url: "https://github.com/acme/api.git", alias: "api", baseBranch: "agents", baseBranchSource: "agent", startsFrom: "agents" }],
    destination: { afterCompletion: "target", targetBranch: "agents", label: "Push to agents", source: "agent" },
  },
  createdAt: "2026-12-21T06:04:10.000Z",
  decidedAt: null,
};

const MEMORY_EXAMPLE = {
  id: "clt9mem00000",
  scope: "repo",
  text: "Run pnpm lint before committing.",
  category: "build/test",
  source: "auto",
  sourceTaskIds: ["clt9task0000"],
  confidence: 0.65,
  pinned: false,
  status: "active",
  useCount: 4,
  lastUsedAt: "2026-12-18T10:02:11.000Z",
  createdAt: "2026-12-10T09:00:00.000Z",
  updatedAt: "2026-12-18T10:02:11.000Z",
};

const MEMORY_FIELD_PARAMS: ApiParam[] = [
  { name: "text", type: "string", description: "The lesson: one short sentence, at most 160 characters." },
  { name: "category", type: "string", description: "One of build/test, style, architecture, dependencies, process, gotcha." },
  { name: "pinned", type: "boolean", description: "Pinned lessons are always injected (they still count toward the token budget) and never auto-archived." },
  { name: "status", type: "string", description: "'active' or 'archived' (archived lessons are never injected)." },
  { name: "confidence", type: "number", description: "0–1. Higher ranks first when choosing what fits the budget." },
];

const PREFERENCE_EXAMPLE = {
  id: "cmpref0001",
  text: "Use Conventional Commits (feat:, fix:) in the imperative mood.",
  category: "commit",
  source: "auto",
  sourceTaskIds: ["cmabc123"],
  timesConfirmed: 1,
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T12:00:00.000Z",
};

const PREFERENCE_FIELD_PARAMS: ApiParam[] = [
  { name: "text", type: "string", description: "The preference: one short sentence, at most 140 characters." },
  { name: "category", type: "string", description: "One of commit, pr, summary, tone, general (always/never include). Guessed from the text when left out." },
];

const SUGGESTION_EXAMPLE = {
  id: "cmsugg0001",
  status: "pending",
  rule: "Run pnpm lint before pushing.",
  title: "Lint before pushing",
  recommended: {
    destination: "repo_context",
    repoUrl: "https://github.com/acme/api.git",
    skillName: null,
    reason: "All of this feedback was on one repository, so it goes in that repo's default context.",
    currentContextChars: 420,
  },
  taskCount: 3,
  commentCount: 3,
  repos: ["github.com/acme/api"],
  comments: [
    { id: "cmsig0003", text: "You forgot to run lint again before you pushed.", taskId: "cmtask003", taskTitle: "Add rate limiting", taskPath: "/tasks/cmtask003", createdAt: "2026-12-20T12:00:00.000Z" },
    { id: "cmsig0002", text: "CI failed on lint: run the linter before pushing.", taskId: "cmtask002", taskTitle: "Fix pagination", taskPath: "/tasks/cmtask002", createdAt: "2026-12-18T09:00:00.000Z" },
  ],
  draft: { model: "claude-haiku-4-5", inputTokens: 142, outputTokens: 38, cost: 0.0003 },
  snoozedUntil: null,
  dismissedAtCount: null,
  resurfacesAtCount: null,
  acceptedAt: null,
  appliedTo: null,
  createdAt: "2026-12-15T10:00:00.000Z",
  updatedAt: "2026-12-20T12:00:00.000Z",
};

const APPROVAL_RULE_EXAMPLE = {
  id: "clt9rule0001",
  scope: "agent",
  agentId: "cmagent0001",
  targetName: "Release manager",
  action: "push_protected_branch",
  actionLabel: "Push to a protected branch",
  effect: "require",
  config: { branches: ["main", "release/*"] },
  note: null,
  enabled: true,
  description: "Agent rule (Release manager): pushing to main, release/* needs approval",
  createdAt: "2026-12-21T09:00:00.000Z",
  updatedAt: "2026-12-21T09:00:00.000Z",
};

const APPROVAL_REQUEST_EXAMPLE = {
  id: "clt9areq0001",
  taskId: "clt9task0001",
  taskTitle: "Announce the 2.0 release",
  agentId: "cmagent0001",
  repoUrls: [],
  action: "public_post",
  actionLabel: "Post publicly",
  phase: "during_run",
  title: "Post the 2.0 launch announcement (Instagram @acme)",
  details: "Acme 2.0 is out today: …",
  reason: "Global rule: posting publicly needs approval",
  ruleIds: ["clt9rule0002"],
  payload: { target: "Instagram @acme", declared: true },
  status: "pending",
  decisionNote: null,
  decidedByUserId: null,
  decidedVia: null,
  requestedAt: "2026-12-21T10:00:00.000Z",
  decidedAt: null,
  consumedAt: null,
};

export const API_ENDPOINTS: ApiEndpoint[] = [
  {
    id: "create-task",
    method: "POST",
    path: "/api/v1/tasks",
    summary: "Create a task",
    description:
      "Creates a task. By default it's queued immediately (`autoStart: true`) and the worker " +
      "picks it up on its next poll (within ~5s). Pass `autoStart: false` to create it " +
      "disabled and start it later with the start endpoint below.\n\n" +
      "Saved-repo defaults: for a repo saved on the Repositories page, every field you leave out (priority, effort, " +
      "model, labels, budgets, allowSubtasks, the push/PR choice and the clone branch) takes that repo's default; " +
      "a field you send always wins.\n\n" +
      "Review-only tickets: pass `reviewOnly: true` to create a reminder to review work done somewhere else " +
      "(a commit pushed by hand, another agent session) instead of an agent task. It goes straight to In Review " +
      "(`status: 'completed'`, `reviewStatus: 'in_review'`), the worker never picks it up and it spends no tokens. " +
      "The description says what to review and why (e.g. the commit message); attach what to look at in " +
      "`reviewMetadata`. Run options (`repos`, `autoStart: false`, schedules, teams, dependencies, subtasks) are " +
      "rejected on it. Approving moves it to Done as usual. Request changes is refused (409): there's no agent run " +
      "to continue, so create a normal task on the referenced branch instead. Start/re-run is refused the same way.",
    bodyParams: [
      { name: "description", type: "string", required: true, description: "What the agent should do. The only required field." },
      { name: "title", type: "string", description: "Short title. Derived from the description when omitted." },
      { name: "context", type: "string", description: "Extra background/instructions kept separate from the description." },
      { name: "workload", type: "string", description: "Workload plugin id: 'coding' (default), 'general', or an enabled optional plugin such as 'design' or 'video'. Omit it to keep the old behaviour: a task with no repos and outputType 'file'/'result' becomes 'general', 'design' becomes 'design', everything else 'coding'. A disabled plugin is a 400 (\"The video workload is disabled. Enable it in Settings → Plugins.\")." },
      { name: "repos", type: "array", description: "Repos to check out: [{ alias, url, branch? }]. Required for coding tasks that commit to a repository; optional read-only context for design; not allowed for video." },
      { name: "outputType", type: "string", description: "How the result is delivered, validated against the workload: 'repository' (default for coding), 'file', 'design', 'video', or 'result' (agent's answer shown inline on the task page, no files or commits)." },
      { name: "workloadOptions", type: "object", description: "Plugin-specific fields, e.g. design { target, fidelity, variants, brand } or video { creativeNotes }. Unknown keys and bad values are a 400 naming the field." },
      { name: "storageInputs", type: "array", description: "Workloads with storage only (general, video): files copied into input/ before the run. Each entry is { connectionId, keys: [...] } or { connectionId, prefix } for a storage connection (Settings → Storage), or { local: [{ id, name, size }] } for files you uploaded (see Upload an input file; its response has the entry ready to use)." },
      { name: "storageOutput", type: "object", description: "Workloads with storage only: where output/ goes, { mode: 'local' | 'remote' | 'both', connectionId?, prefix? }. 'both' uploads and also keeps everything in the Files section. The prefix supports {taskId}, {date}, {slug} and {version}; without {version}, each version's files go in a v1/, v2/ folder under it." },
      { name: "priority", type: "string", description: "'low' | 'normal' | 'high' | 'urgent'. Omit to use the repo's default, else 'normal'." },
      { name: "effort", type: "string", description: "'low' | 'medium' | 'high' | 'xhigh' | 'max'. Omit to use the repo's default, else the provider default." },
      { name: "model", type: "string", description: "Override model id. Omit to use the repo's default, else the configured default." },
      { name: "toolAccess", type: "object", description: "Per-task external tool access, e.g. { \"github-cli\": true } to let the agent use the GitHub CLI, or false to deny it. Tools left out follow Settings → Agent Tools." },
      ...(CONNECTORS_ENABLED ? [{ name: "connectors", type: "array", description: "Connected accounts the agent may use as tools: any of 'google-calendar', 'gmail', 'google-drive', 'notion' (connect them on the Connectors & Vault page). Omit to use the saved repo's or workload's default; [] = none. Write actions also need write access enabled on the connector." }] : []),
      { name: "labels", type: "array", description: "Freeform string labels, e.g. [\"bug\", \"backend\"]. Omit to use the repo's default labels." },
      { name: "pushToMain", type: "boolean", description: "Push directly to the default branch instead of opening a PR." },
      { name: "createPR", type: "boolean", description: "Open a pull request when the task finishes." },
      { name: "targetBranch", type: "string", description: "Branch to base work/PRs off of. Defaults to the repo's default branch." },
      { name: "tokenBudget", type: "number", description: "Kill the task if it exceeds this many tokens." },
      { name: "costBudget", type: "number", description: "Kill the task if estimated cost exceeds this (USD)." },
      { name: "allowSubtasks", type: "boolean", description: "Let the agent split the work into follow-up tasks of its own, created when it finishes (e.g. one task per item it discovered). Subtasks inherit this task's repos and settings and can't create further subtasks. Defaults to false." },
      { name: "autoStart", type: "boolean", description: "Queue immediately. Defaults to true; pass false to start it later." },
      { name: "notes", type: "string", description: "Private notes on the task (not shown to the agent)." },
      { name: "agentId", type: "string", description: "Make an agent (GET /api/v1/agents) own the task: its cost counts toward the agent's budgets and its outcome can wake the agent. 404 `not_found` if the agent doesn't exist." },
      { name: "reviewOnly", type: "boolean", description: "true = a review-only ticket: created straight into In Review, never run by an agent. See above." },
      { name: "reviewMetadata", type: "object", description: "Review-only tickets: { repo?, branch?, commits?, prUrl? }, all optional. repo: a saved repo's URL or any Git URL; branch: a branch name; commits: an array of commit SHAs (7–40 hex chars, short or full, stored as given); prUrl: an http(s) link to the PR. A bad value is a 400 naming the field, e.g. 'reviewMetadata.commits'." },
    ],
    bodyExample: JSON.stringify(
      {
        description: "Add a health check endpoint at /api/health that returns { ok: true }.",
        repos: [{ alias: "app", url: "https://github.com/your-org/your-repo.git" }],
        priority: "normal",
        createPR: true,
      },
      null,
      2
    ),
    successStatus: 201,
    responseExample: JSON.stringify(
      {
        data: {
          id: "clx1a2b3c0000",
          title: "Add a health check endpoint at /api/health...",
          description: "Add a health check endpoint at /api/health that returns { ok: true }.",
          status: "pending",
          outputType: "repository",
          priority: "normal",
          effort: null,
          repos: [{ alias: "app", url: "https://github.com/your-org/your-repo.git", branch: null }],
          branchName: null,
          commitSha: null,
          prUrl: null,
          prNumber: null,
          createdAt: "2026-08-01T12:00:00.000Z",
          updatedAt: "2026-08-01T12:00:00.000Z",
        },
      },
      null,
      2
    ),
  },
  {
    id: "start-task",
    method: "POST",
    path: "/api/v1/tasks/{id}/start",
    summary: "Start a task",
    description:
      "Queues a task for the worker: sets it enabled, status 'pending', and clears any " +
      "retry/schedule delay so it's picked up on the very next poll. Mainly for tasks " +
      "created with `autoStart: false`, but works on any non-running task, including " +
      "kicking a failed/paused one back into the queue. Returns 409 if the task is already running. " +
      "Given a recurring template's id, it works like the app's \"Run now\" button instead: it creates one new run " +
      "of that schedule, queues it and answers 201 with the new run in `data` and `recurringRun: { templateId, templateTitle }` " +
      "naming the schedule. The template itself isn't changed: a paused schedule stays paused, and its next scheduled run, " +
      "run count and `maxRuns` budget are untouched. Every call on a template creates another run. " +
      "The body is optional. By default the task waits for its turn. With `immediate: true` this one run skips the queue: the " +
      "global, per-repository and hourly limits, priority, queue order, schedule and retry backoff don't hold it back, and the worker " +
      "starts it within seconds without stopping anything. Approval rules, budgets, disabled providers and provider rate limits still " +
      "apply. An immediate start is refused with a 409 while the task depends on an unfinished one (`dependency_unfinished`, naming it), " +
      "waits for an approval (`awaiting_approval`) or belongs to an agent that is over its budget (`budget_exceeded`). The task's " +
      "log lists the limits it bypassed. Later retries queue normally.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Task id, from the create-task response, or a recurring template's id to run it once now." }],
    bodyParams: [
      { name: "immediate", type: "boolean", description: "true = start it now, ahead of the queue and past the concurrency limits, for this run only. Defaults to false." },
    ],
    bodyExample: JSON.stringify({ immediate: true }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify(
      { data: { id: "clx1a2b3c0000", status: "pending", updatedAt: "2026-08-01T12:00:05.000Z" } },
      null,
      2
    ),
  },
  {
    id: "get-task",
    method: "GET",
    path: "/api/v1/tasks/{id}",
    summary: "Get a task",
    description:
      "Fetches a task's current status and results: branch/commit/PR info for repository " +
      "tasks, generated files for file/design tasks, and token/cost usage. Pass `?logs=true` " +
      "to include the full run log.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Task id." }],
    queryParams: [{ name: "logs", type: "boolean", description: "Include the full TaskLog history. Defaults to false." }],
    successStatus: 200,
    responseExample: JSON.stringify(
      {
        data: {
          id: "clx1a2b3c0000",
          status: "completed",
          outputType: "repository",
          branchName: "task/clx1a2b3c0000",
          commitSha: "a1b2c3d",
          prUrl: "https://github.com/your-org/your-repo/pull/42",
          prNumber: 42,
          inputTokens: 18342,
          outputTokens: 2110,
          cacheReadTokens: 412880,
          cacheCreationTokens: 35210,
          estimatedCost: 0.41,
          files: [],
          updatedAt: "2026-08-01T12:04:32.000Z",
        },
      },
      null,
      2
    ),
  },
  {
    id: "update-task",
    method: "PATCH",
    path: "/api/v1/tasks/{id}",
    summary: "Update a task",
    description:
      "Edits a task's ticket fields (title, description, context, priority, labels and notes), " + (CONNECTORS_ENABLED ? "its `connectors`, " : "") + "and, on a " +
      "review-only ticket, its `reviewMetadata`. Only the fields you send change; inside `reviewMetadata` only the " +
      "keys you send change, and `null`, `\"\"` or `[]` clears one. Description and context can't change while the " +
      "task is running. Run settings (repos, provider, schedule, …) are edited from the UI or the MCP update_task tool.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Task id." }],
    bodyParams: [
      { name: "title", type: "string", description: "New title. Empty falls back to the start of the description." },
      { name: "description", type: "string", description: "New description. Can't be empty." },
      { name: "context", type: "string", description: "New context; null clears it." },
      { name: "priority", type: "string", description: "'low' | 'normal' | 'high' | 'urgent'." },
      { name: "labels", type: "array", description: "Replaces the labels; null or [] clears them." },
      { name: "notes", type: "string", description: "Replaces the notes; null clears them." },
      ...(CONNECTORS_ENABLED ? [{ name: "connectors", type: "array", description: "Replaces the connectors the task may use (e.g. [\"gmail\", \"notion\"]); null or [] = none. Applies from the next run." }] : []),
      { name: "reviewMetadata", type: "object", description: "Review-only tickets: { repo?, branch?, commits?, prUrl? } (same rules as on create)." },
    ],
    bodyExample: JSON.stringify(
      { reviewMetadata: { commits: ["65948886", "a1b2c3d4e5"], prUrl: "https://github.com/your-org/your-repo/pull/42" } },
      null,
      2
    ),
    successStatus: 200,
    responseExample: JSON.stringify(
      {
        data: {
          id: "clx1a2b3c0000",
          title: "Show the executive summary read-only until the poster chooses Edit",
          status: "completed",
          reviewStatus: "in_review",
          reviewOnly: true,
          reviewMetadata: {
            repo: "git@github.com:your-org/your-repo.git",
            branch: "develop",
            commits: ["65948886", "a1b2c3d4e5"],
            prUrl: "https://github.com/your-org/your-repo/pull/42",
          },
        },
      },
      null,
      2
    ),
  },
  {
    id: "delete-task",
    method: "DELETE",
    path: "/api/v1/tasks/{id}",
    summary: "Delete a task",
    description:
      "Permanently deletes a task (the same as the Delete button in the UI): its run log, its workspace, and " +
      "uploads or attachments no other task uses. Its output files in Files are kept (labelled \"Task deleted\") " +
      "unless you pass `?deleteOutputs=true`; protected files are kept either way. Deleting a recurring template " +
      "keeps its past runs, and tasks that depended on it lose the dependency. A running task is refused with 409 " +
      "(`task_running`): cancel it first. This can't be undone.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Task id." }],
    queryParams: [{ name: "deleteOutputs", type: "boolean", description: "Also delete the task's output files in Files. Defaults to false." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: "clx1a2b3c0000", deleted: true, outputsDeleted: false } }, null, 2),
  },
  {
    id: "list-tasks",
    method: "GET",
    path: "/api/v1/tasks",
    summary: "List tasks",
    description: "Lists tasks, most recent first. Recurring templates are excluded.",
    queryParams: [
      { name: "q", type: "string", description: "Free text found in the title, description or context, or a commit SHA / PR URL (review metadata and agents' commits and PRs)." },
      { name: "reviewOnly", type: "boolean", description: "true = only review-only tickets; false = only agent tasks." },
      { name: "status", type: "string", description: "Filter to one status, e.g. 'pending', 'running', 'completed', 'failed'." },
      { name: "agentId", type: "string", description: "Only tasks owned by this agent: its cycle runs and the tasks they created." },
      { name: "limit", type: "number", description: "Max results, 1-100. Defaults to 20." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify(
      { data: [{ id: "clx1a2b3c0000", title: "Add a health check endpoint", status: "completed" }] },
      null,
      2
    ),
  },
  {
    id: "list-task-files",
    method: "GET",
    path: "/api/v1/tasks/{id}/files",
    summary: "List a task's output files",
    description:
      "Lists the files a task produced in its workspace. Defaults to the `output` directory, " +
      "where file and design tasks write their results. Pass `?recursive=true` to walk the " +
      "whole tree in one call instead of a request per directory level.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Task id." }],
    queryParams: [
      { name: "path", type: "string", description: "Directory to list, relative to the workspace. Defaults to 'output'." },
      { name: "recursive", type: "boolean", description: "Walk subdirectories too. Defaults to false." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify(
      {
        data: {
          path: "output",
          entries: [
            { name: "findings.json", path: "output/findings.json", type: "file", size: 8213, modifiedAt: "2026-08-01T12:04:32.000Z" },
          ],
        },
      },
      null,
      2
    ),
  },
  {
    id: "read-task-file",
    method: "GET",
    path: "/api/v1/tasks/{id}/files/content",
    summary: "Read a task's output file",
    description:
      "Returns the contents of one text file from a task's workspace. This is how a caller " +
      "that created a file-output task collects the result: poll GET /api/v1/tasks/{id} until " +
      "the status is terminal, then read the file the task was asked to write. Binary files " +
      "and anything over 5MB are refused.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Task id." }],
    queryParams: [
      { name: "path", type: "string", required: true, description: "File path relative to the workspace, e.g. 'output/findings.json'.", example: "output/findings.json" },
    ],
    successStatus: 200,
    responseExample: JSON.stringify(
      {
        data: {
          path: "output/findings.json",
          content: '{"findings": []}',
          size: 17,
          modifiedAt: "2026-08-01T12:04:32.000Z",
        },
      },
      null,
      2
    ),
  },
  {
    id: "create-upload",
    method: "POST",
    path: "/api/v1/uploads",
    summary: "Upload an input file",
    description:
      "Starts an upload of a file from your machine (footage, audio, a document) for a task to use as input. " +
      "The response has an `uploadUrl` and an `uploadToken`: send the bytes to that URL in chunks with " +
      "`PUT {uploadUrl}?offset=N` (raw body, `Authorization: Bearer {uploadToken}`, at most 9 MB per chunk; " +
      "`chunkSize` is a good default), each at the offset the server has reached so far. The token only works " +
      "for this one upload and expires after 24 hours, so you can hand it to a script that doesn't hold your API key. " +
      "When `received` equals `size`, create the task with `storageInputs: [storageInput]`; the worker copies the " +
      "file into the task's `input/` folder before the agent starts.\n\n" +
      "Behind a reverse proxy that limits request size (ingress-nginx and nginx allow 1 MB by default), use smaller " +
      "chunks or raise the limit. The shell loop below does all of this, and resumes after a dropped connection.\n\n" +
      "Files are deleted when the last task using them is deleted; a file no task uses is deleted after a day.\n\n" +
      "To upload into the **Files** section instead, pass `folderPath` (made if missing) or `folderId`: the file is " +
      "added to that folder as soon as its last chunk arrives, and the chunk's response carries `file`. The response " +
      "then has `folder` in place of `storageInput`.",
    bodyParams: [
      { name: "name", type: "string", required: true, description: "File name, as the agent will see it under input/ (or as it appears in Files)." },
      { name: "size", type: "number", required: true, description: "Size in bytes (up to 50 GB)." },
      { name: "folderPath", type: "string", description: "Upload into this Files folder instead of for a task, e.g. 'Footage/2026-12'. Missing folders are made." },
      { name: "folderId", type: "string", description: "Upload into this Files folder (by id) instead of for a task." },
    ],
    bodyExample: JSON.stringify({ name: "interview.mp4", size: 734003200 }, null, 2),
    codeExample: { title: "Send the file (resumable)", language: "sh", code: UPLOAD_SCRIPT_EXAMPLE },
    successStatus: 201,
    responseExample: JSON.stringify(
      {
        id: "8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f",
        name: "interview.mp4",
        size: 734003200,
        uploadUrl: "https://tasks.example.com/api/v1/uploads/8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f",
        uploadToken: "tm_upl_…",
        tokenExpiresAt: "2026-08-02T12:00:00.000Z",
        chunkSize: 8388608,
        storageInput: { local: [{ id: "8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f", name: "interview.mp4", size: 734003200 }] },
      },
      null,
      2
    ),
  },
  {
    id: "upload-chunk",
    method: "PUT",
    path: "/api/v1/uploads/{id}",
    summary: "Send an upload chunk",
    description:
      "Appends the raw request body to the upload. `offset` must equal the bytes received so far; anything else is " +
      "a 409 (`offset_mismatch`) naming the expected offset, so a retried chunk can't be written twice. Takes the " +
      "upload token or an API key.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Upload id." }],
    queryParams: [{ name: "offset", type: "number", required: true, description: "Byte offset of this chunk.", example: "0" }],
    successStatus: 200,
    responseExample: JSON.stringify({ id: "8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f", name: "interview.mp4", size: 734003200, received: 8388608, complete: false }, null, 2),
  },
  {
    id: "get-upload",
    method: "GET",
    path: "/api/v1/uploads/{id}",
    summary: "Check an upload",
    description: "How many bytes have arrived. Use `received` as the next offset to resume an interrupted upload. Takes the upload token or an API key.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Upload id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ id: "8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f", name: "interview.mp4", size: 734003200, received: 734003200, complete: true }, null, 2),
  },
  {
    id: "delete-upload",
    method: "DELETE",
    path: "/api/v1/uploads/{id}",
    summary: "Delete an upload",
    description:
      "Deletes an uploaded file. Refused with 409 (`upload_in_use`) while a task still uses it, since that task would " +
      "fail when it next runs; delete or edit the task first. Needs an API key.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Upload id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ ok: true }, null, 2),
  },
  {
    id: "list-files",
    method: "GET",
    path: "/api/v1/files",
    summary: "List a folder in Files",
    description:
      "Lists a folder in the Files section: the top level by default (Agent tools, Task outputs and your own " +
      "folders), or the folder named by `path` or `id`. Paged with `limit` and `offset`; pass `nextOffset` for more.",
    queryParams: [
      { name: "path", type: "string", description: "Folder path, e.g. 'Footage/2026-12'." },
      { name: "id", type: "string", description: "Folder id, instead of path." },
      { name: "limit", type: "number", description: "Entries per page (default 200, at most 1000)." },
      { name: "offset", type: "number", description: "Skip this many entries." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify(
      {
        path: "Footage",
        total: 1,
        offset: 0,
        limit: 200,
        count: 1,
        entries: [
          { id: "clf0file0001", name: "DJI_0001.MP4", path: "Footage/DJI_0001.MP4", type: "file", size: 437206349, mimeType: "video/mp4", modifiedAt: "2026-12-16T12:00:00.000Z", protected: false },
        ],
      },
      null,
      2
    ),
  },
  {
    id: "create-folder",
    method: "POST",
    path: "/api/v1/files/folders",
    summary: "Create a folder in Files",
    description:
      "Makes a folder by path, with any missing parents (like `mkdir -p`). Folders that already exist are reused, so " +
      "it's safe to repeat: the response is 201 when something was made, 200 when it all existed. Not inside Task " +
      "outputs or Agent tools.",
    bodyParams: [{ name: "path", type: "string", required: true, description: "Folder path from the top level, e.g. 'Footage/2026-12 Lisbon'." }],
    bodyExample: JSON.stringify({ path: "Footage/2026-12 Lisbon" }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ id: "clf0fold0002", path: "Footage/2026-12 Lisbon", created: ["Footage/2026-12 Lisbon"] }, null, 2),
  },
  {
    id: "file-uploads",
    method: "POST",
    path: "/api/v1/files",
    summary: "Add finished uploads to Files",
    description:
      "Adds finished uploads (started with `POST /api/v1/uploads` without a folder) to a folder in Files, renaming " +
      "`name (1).ext` on a clash. The uploads are moved, so they can't then be used as task inputs. Uploads started " +
      "with `folderPath`/`folderId` are added on their own and don't need this.",
    bodyParams: [
      { name: "uploadIds", type: "string[]", required: true, description: "Ids of complete uploads (at most 500)." },
      { name: "folderPath", type: "string", description: "Destination folder path; made if missing. Omit both for the top level." },
      { name: "folderId", type: "string", description: "Destination folder id, instead of folderPath." },
    ],
    bodyExample: JSON.stringify({ uploadIds: ["8f0c2b1e-4d5a-4c3b-9e2f-1a2b3c4d5e6f"], folderPath: "Footage/2026-12 Lisbon" }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify(
      {
        folder: { id: "clf0fold0002", path: "Footage/2026-12 Lisbon" },
        files: [{ id: "clf0file0003", name: "interview.mp4", size: 734003200, mimeType: "video/mp4", path: "Footage/2026-12 Lisbon/interview.mp4" }],
      },
      null,
      2
    ),
  },
  {
    id: "delete-file",
    method: "DELETE",
    path: "/api/v1/files",
    summary: "Delete a file or folder in Files",
    description:
      "Permanently deletes a file or folder, named by `path` or `id`. A folder must be empty unless `recursive=true`. " +
      "Refused: the top level, Task outputs, Agent tools and its Library folder, Agent tools downloads and packages, " +
      "protected items and folders holding one (409). The response lists what was removed.",
    queryParams: [
      { name: "path", type: "string", description: "Path as Files shows it, e.g. 'Footage/2026-12/raw'." },
      { name: "id", type: "string", description: "File or folder id, instead of path." },
      { name: "recursive", type: "boolean", description: "`true` deletes a non-empty folder with everything inside it." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify(
      { path: "Footage/2026-12/raw", type: "folder", deletedCount: 2, deletedPaths: ["Footage/2026-12/raw", "Footage/2026-12/raw/clip.mp4"] },
      null,
      2
    ),
  },
  {
    id: "move-file",
    method: "PATCH",
    path: "/api/v1/files",
    summary: "Move or rename a file or folder in Files",
    description:
      "Renames (`name`) and/or moves (`toFolderPath`, made if missing, `\"\"` for the top level; or `toFolderId`) a " +
      "file or folder, named by `path` or `id`. 409 when the name is already taken at the destination.",
    bodyParams: [
      { name: "path", type: "string", description: "What to move, as Files shows it." },
      { name: "id", type: "string", description: "Its id, instead of path." },
      { name: "name", type: "string", description: "New name." },
      { name: "toFolderPath", type: "string", description: "Destination folder path." },
      { name: "toFolderId", type: "string", description: "Destination folder id, instead of toFolderPath." },
    ],
    bodyExample: JSON.stringify({ path: "Florida 2026/Manatees", toFolderPath: "Florida-2026" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ id: "clf0fold0004", type: "folder", from: "Florida 2026/Manatees", path: "Florida-2026/Manatees" }, null, 2),
  },
  {
    id: "list-repos",
    method: "GET",
    path: "/api/v1/repos",
    summary: "List saved repositories",
    description:
      "The repositories saved on the Repositories page, newest first, with their per-repo task defaults and " +
      "concurrency cap. Every setting is present, `null` when the repo has none, so you can change a field and " +
      "send the object back to the update endpoint.",
    successStatus: 200,
    responseExample: JSON.stringify({ data: [SAVED_REPO_EXAMPLE] }, null, 2),
  },
  {
    id: "add-repo",
    method: "POST",
    path: "/api/v1/repos",
    summary: "Save a repository",
    description:
      "Saves a repository so it shows up on the Repositories page and the new-task form, optionally with task " +
      "defaults that tasks created against it inherit (an explicit value on the task always wins). The alias is " +
      "derived from the URL when omitted (`…/acme/api.git` → `api`). Returns 409 (`repo_exists`) when the repo " +
      "is already saved, including as the same repo in another form (SSH `git@github.com:acme/api.git` vs HTTPS " +
      "`https://github.com/acme/api.git`); change it with the update endpoint instead. Invalid values are a 400, and " +
      "so are the removed settings `defaultConnectors`, `suggestionsEnabled`, `suggestionsSchedule` and " +
      "`suggestionsMaxProposals` (" + (CONNECTORS_ENABLED ? "connectors are chosen per task, per agent or as a workload default; " : "") + "agents propose work).",
    bodyParams: [
      { name: "url", type: "string", required: true, description: "Clone URL (HTTPS or SSH)." },
      { name: "alias", type: "string", description: "Short name, also the folder the repo is cloned into. Defaults to the repo name from the URL." },
      ...REPO_SETTING_PARAMS,
    ],
    bodyExample: JSON.stringify(
      { url: "https://github.com/acme/api.git", defaultBranch: "develop", defaultGitMode: "pr", defaultPriority: "high", defaultLabels: ["backend"], maxConcurrentTasks: 2 },
      null,
      2
    ),
    successStatus: 201,
    responseExample: JSON.stringify({ data: SAVED_REPO_EXAMPLE }, null, 2),
  },
  {
    id: "update-repo",
    method: "PATCH",
    path: "/api/v1/repos",
    summary: "Update a saved repository",
    description:
      "Partially updates a saved repository, found by `url` (the SSH and HTTPS forms of one repo both match). " +
      "Fields you leave out are unchanged; `null` clears one (back to the system default). Pass `newUrl` to change " +
      "the clone URL itself. Returns 404 (`repo_not_found`) when no saved repo matches, 409 (`repo_exists`) when " +
      "`newUrl` belongs to another saved repo, and 400 for invalid values or a removed setting (`defaultConnectors`, " +
      "`suggestionsEnabled`, `suggestionsSchedule`, `suggestionsMaxProposals`).",
    bodyParams: [
      { name: "url", type: "string", required: true, description: "The saved repo's current URL." },
      { name: "newUrl", type: "string", description: "New clone URL, e.g. after the repo moved." },
      { name: "alias", type: "string", description: "New alias. null or \"\" re-derives it from the URL." },
      ...REPO_SETTING_PARAMS,
    ],
    bodyExample: JSON.stringify({ url: "https://github.com/acme/api.git", defaultPriority: "urgent", maxConcurrentTasks: null }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...SAVED_REPO_EXAMPLE, defaultPriority: "urgent", maxConcurrentTasks: null } }, null, 2),
  },
  {
    id: "remove-repo",
    method: "DELETE",
    path: "/api/v1/repos",
    summary: "Remove a saved repository",
    description:
      "Removes a repository from the saved list, with its defaults. Tasks and task history that used it are not " +
      "touched. Name the repo with a JSON body or `?url=…` (either form of its URL). Returns 404 " +
      "(`repo_not_found`) when no saved repo matches; the response is the repo that was removed.",
    queryParams: [{ name: "url", type: "string", description: "The saved repo's URL, instead of a body." }],
    bodyParams: [{ name: "url", type: "string", required: true, description: "The saved repo's URL." }],
    bodyExample: JSON.stringify({ url: "https://github.com/acme/api.git" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: SAVED_REPO_EXAMPLE }, null, 2),
  },
  {
    id: "list-repo-memory",
    method: "GET",
    path: "/api/v1/repos/memory",
    summary: "List a repository's memory",
    description:
      "Lessons learned for a saved repository: short rules extracted in the background when a review requests changes, " +
      "when a task is approved after changes, or when a failed task is fixed, plus any written by hand. The relevant " +
      "ones are added to each new task on the repo as a \"Repo lessons\" list, within the global token budget " +
      "(`tokenBudget`). Pinned first, then by confidence. 404 (`repo_not_found`) when the repo isn't saved.",
    queryParams: [
      { name: "url", type: "string", required: true, description: "The saved repo's URL (either form)." },
      { name: "includeArchived", type: "boolean", description: "Also list archived lessons. Defaults to false." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { repo: { url: "https://github.com/acme/api.git", alias: "api", memoryEnabled: true }, tokenBudget: 400, maxActive: 30, lessons: [MEMORY_EXAMPLE] } }, null, 2),
  },
  {
    id: "add-repo-memory",
    method: "POST",
    path: "/api/v1/repos/memory",
    summary: "Add a lesson to a repository's memory",
    description: "Adds a lesson of your own (source `user`, confidence 0.9 unless given). Extractions never replace a user's lesson.",
    bodyParams: [{ name: "url", type: "string", required: true, description: "The saved repo's URL." }, ...MEMORY_FIELD_PARAMS],
    bodyExample: JSON.stringify({ url: "https://github.com/acme/api.git", text: "UI uses shadcn/ui; don't add MUI.", category: "dependencies", pinned: true }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ data: { ...MEMORY_EXAMPLE, text: "UI uses shadcn/ui; don't add MUI.", category: "dependencies", source: "user", confidence: 0.9, pinned: true, useCount: 0, sourceTaskIds: [] } }, null, 2),
  },
  {
    id: "update-repo-memory",
    method: "PATCH",
    path: "/api/v1/repos/memory/{id}",
    summary: "Update a lesson",
    description: "Edit, pin/unpin, archive (`status: \"archived\"`) or restore a lesson. Fields left out are unchanged.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Lesson id." }],
    bodyParams: MEMORY_FIELD_PARAMS,
    bodyExample: JSON.stringify({ pinned: true }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...MEMORY_EXAMPLE, pinned: true } }, null, 2),
  },
  {
    id: "delete-repo-memory",
    method: "DELETE",
    path: "/api/v1/repos/memory/{id}",
    summary: "Delete a lesson",
    description: "Deletes a lesson permanently. To stop using it but keep it, archive it instead.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Lesson id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: MEMORY_EXAMPLE.id } }, null, 2),
  },
  {
    id: "get-preferences",
    method: "GET",
    path: "/api/v1/preferences",
    summary: "Get your output preferences",
    description:
      "The style profile of the account that created the API key (the shared `local` profile for a key without one): how " +
      "it likes commit messages, PR titles/bodies, final summaries and tone written. Learned in the background from " +
      "review feedback about style, task messages that state a standing preference, and PR titles/descriptions edited " +
      "after the agent wrote them; plus any added by hand. At most `maxPreferences` (15); a newer preference replaces an " +
      "older conflicting one. The relevant ones are added to each task's prompt within `tokenBudget` (commit/PR ones only " +
      "when the task pushes or opens a PR). `enabled: false` = nothing learned or injected.",
    successStatus: 200,
    responseExample: JSON.stringify({ data: { user: "local", enabled: true, tokenBudget: 200, maxPreferences: 15, categories: ["commit", "pr", "summary", "tone", "general"], preferences: [PREFERENCE_EXAMPLE] } }, null, 2),
  },
  {
    id: "add-preference",
    method: "POST",
    path: "/api/v1/preferences",
    summary: "Add an output preference",
    description: "Adds a preference (source `user`). A re-statement of an existing one merges into it; an older conflicting one is replaced (listed in `replaced`).",
    bodyParams: [{ ...PREFERENCE_FIELD_PARAMS[0], required: true }, PREFERENCE_FIELD_PARAMS[1]],
    bodyExample: JSON.stringify({ text: "Keep the final summary under 5 bullet points.", category: "summary" }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ data: { preference: { ...PREFERENCE_EXAMPLE, text: "Keep the final summary under 5 bullet points.", category: "summary", source: "user", sourceTaskIds: [], timesConfirmed: 0 }, replaced: [] } }, null, 2),
  },
  {
    id: "update-preference-settings",
    method: "PATCH",
    path: "/api/v1/preferences",
    summary: "Turn preferences on/off or change the budget",
    description: "`enabled` is this profile's switch (off = nothing learned, nothing injected). `tokenBudget` is the global cap on the injected section (0–1000 tokens, 0 = inject nothing; default 200).",
    bodyParams: [
      { name: "enabled", type: "boolean", description: "Learn and inject preferences for this profile." },
      { name: "tokenBudget", type: "number", description: "Tokens the preference section may use per task (0–1000)." },
    ],
    bodyExample: JSON.stringify({ enabled: false }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { enabled: false, tokenBudget: 200 } }, null, 2),
  },
  {
    id: "update-preference",
    method: "PATCH",
    path: "/api/v1/preferences/{id}",
    summary: "Edit an output preference",
    description: "Changes a preference's text or category. Fields left out are unchanged.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Preference id." }],
    bodyParams: PREFERENCE_FIELD_PARAMS,
    bodyExample: JSON.stringify({ text: "Use Conventional Commits; keep the subject under 60 characters." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...PREFERENCE_EXAMPLE, text: "Use Conventional Commits; keep the subject under 60 characters.", source: "user" } }, null, 2),
  },
  {
    id: "delete-preference",
    method: "DELETE",
    path: "/api/v1/preferences/{id}",
    summary: "Delete an output preference",
    description: "Deletes a preference permanently.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Preference id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: PREFERENCE_EXAMPLE.id } }, null, 2),
  },
  {
    id: "list-suggestions",
    method: "GET",
    path: "/api/v1/suggestions",
    summary: "List rule suggestions",
    description:
      "Every request-changes comment is stored with a cheap keyword signature and grouped with similar feedback (per repo " +
      "and across repos, no model call). When a group's feedback has come up on `threshold` different tasks (default 3), " +
      "one fast-model call drafts a short rule and it's listed here with the original comments, links to their tasks and a " +
      "recommended destination: `repo_context` (one saved repo's default context), `skill` (an existing manual skill on the " +
      "same topic, or a new one) or `preference` (output style). Also returns the settings.",
    queryParams: [
      { name: "status", type: "string", description: "pending (default), snoozed, accepted, dismissed or all." },
      { name: "limit", type: "number", description: "At most this many (1–100, default 50)." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { settings: { enabled: true, threshold: 3 }, suggestions: [SUGGESTION_EXAMPLE] } }, null, 2),
  },
  {
    id: "update-suggestion-settings",
    method: "PATCH",
    path: "/api/v1/suggestions",
    summary: "Change rule suggestion settings",
    description: "`enabled` (off = no feedback recorded, nothing suggested) and `threshold` (tasks with similar feedback before a suggestion, 2–20).",
    bodyParams: [
      { name: "enabled", type: "boolean", description: "Record feedback and suggest rules." },
      { name: "threshold", type: "number", description: "Distinct tasks before a suggestion (2–20, default 3)." },
    ],
    bodyExample: JSON.stringify({ threshold: 4 }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { enabled: true, threshold: 4 } }, null, 2),
  },
  {
    id: "accept-suggestion",
    method: "POST",
    path: "/api/v1/suggestions/{id}/accept",
    summary: "Accept a rule suggestion",
    description:
      "Writes the rule (edited, if you pass `rule`) to the destination, merged with what's there: an identical line is left " +
      "alone and a near-duplicate is reworded rather than repeated. `repo_context` appends to the repo's default context " +
      "(and archives auto repo-memory lessons the rule now covers); `applied.warning` is set when the context passes 2000 " +
      "characters, since it's sent with every task. `skill` appends under \"Rules from reviews\" in an existing manual skill " +
      "or creates one (Git-synced skills are read-only: 409). `preference` saves it to the key owner's preferences. Fields " +
      "left out use the recommendation.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Suggestion id." }],
    bodyParams: [
      { name: "rule", type: "string", description: "The rule text, edited. One short imperative sentence." },
      { name: "destination", type: "string", description: "repo_context, skill or preference." },
      { name: "repoUrl", type: "string", description: "repo_context: the saved repository." },
      { name: "skillName", type: "string", description: "skill: an existing skill to append to, or the new skill's name." },
      { name: "skillDescription", type: "string", description: "New skill: its description (defaults to the rule)." },
    ],
    bodyExample: JSON.stringify({ rule: "Run pnpm lint before every push." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { suggestion: { ...SUGGESTION_EXAMPLE, status: "accepted", rule: "Run pnpm lint before every push.", acceptedAt: "2026-12-20T13:00:00.000Z", appliedTo: { destination: "repo_context", target: "https://github.com/acme/api.git", outcome: "added" } }, applied: { destination: "repo_context", target: "https://github.com/acme/api.git", outcome: "added", warning: null, archivedLessons: 1 } } }, null, 2),
  },
  {
    id: "dismiss-suggestion",
    method: "POST",
    path: "/api/v1/suggestions/{id}/dismiss",
    summary: "Dismiss a rule suggestion",
    description: "The group keeps collecting similar feedback but isn't suggested again unless it grows a lot (double its size, and at least 3 more tasks; `resurfacesAtCount`).",
    pathParams: [{ name: "id", type: "string", required: true, description: "Suggestion id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...SUGGESTION_EXAMPLE, status: "dismissed", dismissedAtCount: 3, resurfacesAtCount: 6 } }, null, 2),
  },
  {
    id: "snooze-suggestion",
    method: "POST",
    path: "/api/v1/suggestions/{id}/snooze",
    summary: "Snooze a rule suggestion",
    description: "Hides a pending suggestion for `days` (default 7, 1–90); it comes back on its own.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Suggestion id." }],
    bodyParams: [{ name: "days", type: "number", description: "Snooze length in days (default 7)." }],
    bodyExample: JSON.stringify({ days: 14 }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...SUGGESTION_EXAMPLE, status: "snoozed", snoozedUntil: "2027-01-03T12:00:00.000Z" } }, null, 2),
  },
  {
    id: "list-task-proposals",
    method: "GET",
    path: "/api/v1/task-proposals",
    summary: "List suggested tasks",
    description:
      "To-do tasks proposed by agents: when an agent's cycle decides work needs the user's go-ahead, it proposes it " +
      "instead of creating a task. Each has a title, agent-ready description, rationale, size (xs/s/m/l), category, the " +
      "repository it's for (may be empty) and the proposing `agentId`. `branches` is where its task would start and where the work " +
      "would go if you accepted it now, with the source of each (`agent`, `repository` or `system`); null once decided or without a repository. Older proposals may come from the per-repository " +
      "scans that no longer exist (`scanId` set, `agentId` null); they can still be accepted or dismissed. Also returns " +
      "the pending count.",
    queryParams: [
      { name: "status", type: "string", description: "pending (default), revising (being rewritten after a change request), accepted, dismissed or all." },
      { name: "repoUrl", type: "string", description: "Only this repository's proposals (any URL form)." },
      { name: "agentId", type: "string", description: "Only this agent's proposals." },
      { name: "limit", type: "number", description: "At most this many (1–200, default 50)." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { pendingCount: 1, proposals: [PROPOSAL_EXAMPLE] } }, null, 2),
  },
  {
    id: "accept-task-proposal",
    method: "POST",
    path: "/api/v1/task-proposals/{id}/accept",
    summary: "Accept a suggested task",
    description:
      "Creates a real task on the proposal's repository with the repo's saved defaults (priority, effort, budgets, " +
      "provider/model, labels, team, git mode); an agent's proposal becomes that agent's task, with the agent's branch settings. The task is queued at once; " +
      "`start: false` parks it in the backlog instead (To Do, not started). Pass `title` / `description` to edit it first. 409 if the proposal was already decided.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Proposal id." }],
    bodyParams: [
      { name: "start", type: "boolean", description: "Queue the task at once (default true); false leaves it in the backlog." },
      { name: "title", type: "string", description: "Edited title." },
      { name: "description", type: "string", description: "Edited description (the agent's instructions)." },
    ],
    bodyExample: JSON.stringify({ title: "Upgrade lodash to v5" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { proposal: { ...PROPOSAL_EXAMPLE, status: "accepted", taskId: "clt9task0001", branches: null, decidedAt: "2026-12-21T09:00:00.000Z" }, task: { id: "clt9task0001", title: PROPOSAL_EXAMPLE.title, status: "pending", isEnabled: true } } }, null, 2),
  },
  {
    id: "dismiss-task-proposal",
    method: "POST",
    path: "/api/v1/task-proposals/{id}/dismiss",
    summary: "Dismiss a suggested task",
    description:
      "Dismisses a proposal, keeping the optional `reason` with it.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Proposal id." }],
    bodyParams: [{ name: "reason", type: "string", description: "Why not (≤ 300 chars), e.g. \"we're replacing this module next quarter\"." }],
    bodyExample: JSON.stringify({ reason: "We pin this dependency on purpose." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...PROPOSAL_EXAMPLE, branches: null, status: "dismissed", dismissReason: "We pin this dependency on purpose.", decidedAt: "2026-12-21T09:00:00.000Z" } }, null, 2),
  },
  {
    id: "request-task-proposal-changes",
    method: "POST",
    path: "/api/v1/task-proposals/{id}/request-changes",
    summary: "Request changes to a suggested task",
    description:
      "Has the proposal rewritten with your `feedback`. It becomes `revising` and leaves the agent's Approvals tab; the worker rewrites its " +
      "title, description, rationale and size with one model call (counted toward the agent's token budgets), then it's " +
      "`pending` again for you to accept, dismiss or change once more. No task is created. If the rewrite fails, the proposal " +
      "comes back unchanged and says why. 409 if it was already decided or is being rewritten.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Proposal id." }],
    bodyParams: [{ name: "feedback", type: "string", required: true, description: "What to change (≤ 4,000 chars)." }],
    bodyExample: JSON.stringify({ feedback: "Only do the HTTP client, and leave the retry logic for later." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: "cmprop0001", status: "revising", revisionId: "cmrev00001" } }, null, 2),
  },
  {
    id: "bulk-task-proposals",
    method: "POST",
    path: "/api/v1/task-proposals/bulk",
    summary: "Accept or dismiss several suggested tasks",
    description: "Runs accept or dismiss on each id (at most 100); each succeeds or fails on its own.",
    bodyParams: [
      { name: "ids", type: "string[]", required: true, description: "Proposal ids." },
      { name: "action", type: "string", required: true, description: "accept or dismiss." },
      { name: "start", type: "boolean", description: "accept: queue the tasks at once (default true); false leaves them in the backlog." },
      { name: "reason", type: "string", description: "dismiss: the reason, for all of them." },
    ],
    bodyExample: JSON.stringify({ ids: ["cmprop0001", "cmprop0002"], action: "dismiss", reason: "Not now" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { results: [{ id: "cmprop0001", ok: true }, { id: "cmprop0002", ok: false, error: "That suggestion was already accepted." }] } }, null, 2),
  },
  {
    id: "list-inbox",
    method: "GET",
    path: "/api/v1/inbox",
    summary: "List the Inbox",
    description:
      "Everything waiting for a human, urgent items first, then newest first, then what agents report: runs that flagged their result for you " +
      "(`kind: \"run_flag\"`, `type: \"flagged\"`, `level` `attention` or `urgent`, the reason as the `title`, the run's " +
      "`result` and `task`; open until marked dealt with, even when the run changed no code), team stage approvals and tool " +
      "requests (tasks `awaiting_approval`), agents' self-review suggestions, and the key owner's assistant-chat " +
      "actions waiting for Approve / Reject (`kind: \"chat_action\"`, with the `conversation` it came from and `destructive`), " +
      "and agents' updates (`kind: \"agent_update\"`, `type: \"update\"`: the `summary` is the one or two sentences an agent sent after " +
      "a cycle with something to report, or that a cycle failed or its budget ran out; only the latest per agent, and `href` opens the full cycle). " +
      "An update needs no decision: its `actions.primary` is `null` and `reject` dismisses it. " +
      "Each item has an `id` (`<kind>:<task, proposal or action id>`), its `kind` and filter `type`, the source `agent` and " +
      "`task`, its `workload` and `repos` (aliases), a `summary`, the full `body`, `createdAt`, `read` (whether the key owner " +
      "opened it since it last changed) and its `actions`: the primary (`approve`), secondary (`reject`) and `reply` decisions " +
      "with their labels and whether feedback is required. `needsYou` is the number of open items that need a decision (every one except agents' updates) and `unread` how many " +
      "are unread (the Inbox badge); `counts` has them by type. `needsYou`, `unread`, `counts` and `sources` cover every open " +
      "item whatever the filter; `workloads` and `repos` list the filter options with counts. Read one in full with " +
      "`GET /api/v1/inbox/{id}`; decide it with `POST /api/v1/inbox/decide`; mark items read with `POST /api/v1/inbox/read`. " +
      "Finished tasks waiting in In Review aren't part of the Inbox: `type=review` lists them. Neither is what " +
      "waits on an agent's own page: the tasks it proposes or plans (`GET /api/v1/task-proposals`) and the notes it wants to " +
      "remember (`GET /api/v1/agents/{id}/memory`). Their ids (`proposal:<id>`, `memory_note:<id>`) still work with the two " +
      "item endpoints below; `type=proposal` only finds old proposals that belong to no agent.",
    queryParams: [
      { name: "type", type: "string", description: "approval, flagged, proposal, review, question or update." },
      { name: "agent", type: "string", description: "Only this agent's items (an agent id), or `tasks` for items no agent owns." },
      { name: "task", type: "string", description: "Only items about this task (a task id)." },
      { name: "workload", type: "string", description: "Only items of this workload (`coding`, `general`, `design`, `video`)." },
      { name: "repo", type: "string", description: "Only items about this repository (its alias); items with no repo are left out." },
      { name: "unread", type: "boolean", description: "`true`: only items not opened since they last changed." },
      { name: "status", type: "string", description: "`open` (the only value; decided items leave the Inbox)." },
      { name: "limit", type: "number", description: "At most this many items (1–500, default 200)." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({
      data: [INBOX_ITEM_EXAMPLE],
      needsYou: 1,
      unread: 1,
      counts: { all: 1, approval: 0, flagged: 0, proposal: 0, review: 1, question: 0, update: 0 },
      sources: [{ key: "cmagent0001", name: "Docs keeper", count: 1, agent: INBOX_ITEM_EXAMPLE.agent }],
      workloads: [{ id: "coding", label: "Coding", count: 1 }],
      repos: [{ alias: "api", count: 1 }],
      total: 1,
    }, null, 2),
  },
  {
    id: "get-inbox-item",
    method: "GET",
    path: "/api/v1/inbox/{id}",
    summary: "Get an Inbox item",
    description:
      "One open item in full: the complete `body` (a stage's output, a long draft reply, a proposal's instructions), its " +
      "`preview`, the source `agent` and `task` (repo/workload context and status), `createdAt` and its `actions`. `feedback` " +
      "says per decision (`approve`, `reject`, `reply`) whether feedback is `required`, `optional` or `none` (`null` = not " +
      "available for this item; an agent's update only takes `reject`, which dismisses it); `feedbackRequired` is true when any decision requires it, and `decisions` lists the ones " +
      "`POST /api/v1/inbox/decide` accepts. `read` says whether the key owner has opened it; reading it here doesn't mark it " +
      "read. URL-encode the id (`review%3Aclt9task0001`). Errors: 400 `invalid_request`, 404 `not_found` when there's no such " +
      "open item (it may have been decided).",
    pathParams: [{ name: "id", type: "string", required: true, description: "Inbox item id from `GET /api/v1/inbox`, e.g. `review:clt9task0001`, or `proposal:<id>` / `memory_note:<id>` for an agent's proposal or memory note." }],
    successStatus: 200,
    responseExample: JSON.stringify({
      data: {
        item: INBOX_ITEM_EXAMPLE,
        feedbackRequired: true,
        feedback: { approve: "optional", reject: "required", reply: "required" },
        decisions: ["approve", "reject", "reply"],
      },
    }, null, 2),
  },
  {
    id: "decide-inbox-item",
    method: "POST",
    path: "/api/v1/inbox/decide",
    summary: "Decide an Inbox item",
    description:
      "Carries out one decision on an item from `GET /api/v1/inbox`, exactly like its buttons in the app. `approve` is the " +
      "item's primary action (approve a team stage, approve or retry a tool request, mark a review done, accept a proposal, " +
      "mark a flagged run dealt with); `reject` the secondary one (dismiss a flagged run or an agent's update, ask for a stage revision, decline a tool request, request changes, dismiss a proposal); " +
      "`reply` sends `feedback` to the task's agent as a message, or asks for changes to a proposal (see `POST /api/v1/task-proposals/{id}/request-changes`). `feedback` is notes / a reason / the reply text, and is " +
      "required for revisions, change requests and replies. A `chat_action` is approved or rejected exactly like its card in " +
      "the chat: it runs, its result is posted back into the conversation (the assistant reports on it there) and the " +
      "response's `message` says what happened (\"Approved · 3 tasks created\"). Errors: 400 `invalid_request`, 404 " +
      "`not_found` (for a chat action: its conversation was deleted or cleared), 409 `invalid_state` / `already_decided` when " +
      "the item was already decided (in the chat, another tab or here), `expired` or `busy` (a reply is running in that chat), " +
      "422 `action_failed` when an approved chat action failed (its target no longer exists, say). (The MCP `decide_inbox_item` " +
      "tool additionally refuses a task run's own session for its own items (an agent never approves its own requests), " +
      "never lets a task run close a flagged run or dismiss an agent's update, and never lets a task run or the assistant itself decide a chat action.)",
    bodyParams: [
      { name: "id", type: "string", required: true, description: "Inbox item id, e.g. `review:clt9task0001`, `proposal:<id>` or `memory_note:<id>`." },
      { name: "decision", type: "string", required: true, description: "approve, reject or reply." },
      { name: "feedback", type: "string", description: "Notes, a reason, or the reply text." },
    ],
    bodyExample: JSON.stringify({ id: "review:clt9task0001", decision: "reject", feedback: "Add an example error response for each endpoint." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: "review:clt9task0001", decision: "reject", message: "Changes requested. The task runs again." } }, null, 2),
  },
  {
    id: "mark-inbox-read",
    method: "POST",
    path: "/api/v1/inbox/read",
    summary: "Mark Inbox items read or unread",
    description:
      "Marks items read (`read: true`, the default) or unread for the account that created the API key, just as opening an item " +
      "in the app, \"Mark all as read\" and \"Mark unread\" do. Read state is per account and syncs across tabs and devices; it " +
      "only affects `read` / `unread` and the badge, never whether an item is in the Inbox (deciding removes it). An item that " +
      "changes later (a task back in review after another run) is unread again. Ids that aren't open items are ignored. " +
      "Returns how many were changed and the remaining `unread` count.",
    bodyParams: [
      { name: "ids", type: "string[]", required: true, description: "Inbox item ids (at most 1000)." },
      { name: "read", type: "boolean", description: "false to mark them unread again (default true)." },
    ],
    bodyExample: JSON.stringify({ ids: ["review:clt9task0001", "chat_action:cmact0001"], read: true }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { updated: 2, ids: ["review:clt9task0001", "chat_action:cmact0001"], read: true, unread: 3 } }, null, 2),
  },
  {
    id: "list-recent",
    method: "GET",
    path: "/api/v1/recent",
    summary: "List recent tasks",
    description:
      "Recent tasks for the account that created the API key (a key with no account " +
      "uses the shared pins of the app when sign-in is off): pinned tasks first (newest pin first), then the most recently " +
      "updated tasks, `limit` in all. Each item has `taskId`, `title`, `workload`, the raw `status` and the `statusLabel` the " +
      "app shows (Running, Needs you, In review, Failed, Queued, Scheduled …) with its `tone`, `needsYou` (awaiting a decision, " +
      "or finished In Review with no review yet), `context` (the repo alias, or the workload) and `contextIsRepo`, `pinned` / " +
      "`pinnedAt`, `updatedAt` and `previewType` (html, image, video, markdown, pr or placeholder). `pinnedCount` is the total " +
      "number of pins. Recurring templates never appear. Errors: 400 `invalid_request`.",
    queryParams: [
      { name: "pinnedOnly", type: "boolean", description: "`true` = only pinned tasks." },
      { name: "limit", type: "number", description: "At most this many (1–50, default 9)." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({
      data: [
        { taskId: "clt9task0001", title: "Document the billing endpoints", workload: "coding", status: "completed", statusLabel: "In review", tone: "review", needsYou: true, context: "api", contextIsRepo: true, pinned: true, pinnedAt: "2026-12-21T09:12:00.000Z", updatedAt: "2026-12-21T10:40:00.000Z", previewType: "pr" },
        { taskId: "clt9task0002", title: "Landing page mockups", workload: "design", status: "running", statusLabel: "Running", tone: "running", needsYou: false, context: "design", contextIsRepo: false, pinned: false, pinnedAt: null, updatedAt: "2026-12-21T10:31:00.000Z", previewType: "html" },
      ],
      pinnedCount: 1,
    }, null, 2),
  },
  {
    id: "pin-recent-task",
    method: "POST",
    path: "/api/v1/recent/{taskId}/pin",
    summary: "Pin a task in Recent",
    description:
      "Pins a task to the top of the recent tasks for the API key's account. Idempotent: pinning a pinned " +
      "task keeps its original `pinnedAt`. Errors: 400 `invalid_request` (a recurring template), 404 `not_found`.",
    pathParams: [{ name: "taskId", type: "string", required: true, description: "The task's id.", example: "clt9task0001" }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { taskId: "clt9task0001", title: "Document the billing endpoints", pinned: true, pinnedAt: "2026-12-21T09:12:00.000Z" } }, null, 2),
  },
  {
    id: "unpin-recent-task",
    method: "DELETE",
    path: "/api/v1/recent/{taskId}/pin",
    summary: "Unpin a task in Recent",
    description:
      "Removes the API key account's pin from a task; it goes back to its place by last update. Idempotent: unpinning a task " +
      "that isn't pinned succeeds. The task itself is untouched. Errors: 404 `not_found`.",
    pathParams: [{ name: "taskId", type: "string", required: true, description: "The task's id.", example: "clt9task0001" }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { taskId: "clt9task0001", title: "Document the billing endpoints", pinned: false, pinnedAt: null } }, null, 2),
  },
  {
    id: "list-approval-rules",
    method: "GET",
    path: "/api/v1/approval-rules",
    summary: "List approval rules",
    description:
      "Rules that make risky actions wait for a human: `push_protected_branch` (the worker pushing straight to a branch in " +
      "`config.branches`), `public_post`, `external_message` (Gmail's send tool is blocked until approved), `cost_over` (a task " +
      "estimated over `config.usd` before it starts), `external_tool` (an MCP server's tool that can change something, blocked until " +
      "that exact call is approved; `config.tools`: `<server>/<tool>`, globs allowed, empty = any) and `use_secret` (a run being handed stored credentials matching " +
      "`config.secrets`: " + (CONNECTORS_ENABLED ? "`connector:<type>`, " : "") + "`mcp:<server>`, `tool:<id>`, globs allowed, empty = any). Each rule has a `scope` " +
      "(`global`, or `agent` with `agentId`: that agent's tasks in every repository it works in) and an `effect`: `require` asks " +
      "first, `allow` exempts from a broader rule. The most specific matching rule decides (agent > global; `require` beats " +
      "`allow` within a scope). There are no repository-scoped rules: `scope=repository` or `repoUrl` is a 400.",
    queryParams: [
      { name: "scope", type: "string", description: "global or agent." },
      { name: "agentId", type: "string", description: "Only this agent's rules." },
      { name: "action", type: "string", description: "Only rules for this action." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({ data: [APPROVAL_RULE_EXAMPLE] }, null, 2),
  },
  {
    id: "create-approval-rule",
    method: "POST",
    path: "/api/v1/approval-rules",
    summary: "Create an approval rule",
    description: "Adds a rule. An agent rule needs an existing `agentId`. A `cost_over` rule that requires approval needs `config.usd`. Scope `repository` and `repoUrl` are refused (400): repository rules were removed; use a global rule or a rule on the agent that works in the repository.",
    bodyParams: [
      { name: "action", type: "string", required: true, description: "push_protected_branch, public_post, external_message, cost_over, use_secret or external_tool." },
      { name: "scope", type: "string", description: "global (default) or agent." },
      { name: "agentId", type: "string", description: "For scope agent." },
      { name: "effect", type: "string", description: "require (default) or allow." },
      { name: "config", type: "object", description: "{ branches } | { usd, requireWhenUnknown } | { secrets } | { tools } | {}." },
      { name: "note", type: "string", description: "Why the rule exists (shown with every request it raises)." },
      { name: "enabled", type: "boolean", description: "Default true." },
    ],
    bodyExample: JSON.stringify({ action: "push_protected_branch", scope: "agent", agentId: "cmagent0001", config: { branches: ["main", "release/*"] } }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ data: APPROVAL_RULE_EXAMPLE }, null, 2),
  },
  {
    id: "update-approval-rule",
    method: "PATCH",
    path: "/api/v1/approval-rules/{id}",
    summary: "Update an approval rule",
    description: "Changes `effect`, `config`, `note` or `enabled`; omitted fields stay as they are. The scope can't change; delete and re-create.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Rule id." }],
    bodyParams: [
      { name: "effect", type: "string", description: "require or allow." },
      { name: "config", type: "object", description: "Action-specific settings." },
      { name: "note", type: "string", description: "null clears it." },
      { name: "enabled", type: "boolean", description: "Turn the rule off without deleting it." },
    ],
    bodyExample: JSON.stringify({ enabled: false }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...APPROVAL_RULE_EXAMPLE, enabled: false } }, null, 2),
  },
  {
    id: "delete-approval-rule",
    method: "DELETE",
    path: "/api/v1/approval-rules/{id}",
    summary: "Delete an approval rule",
    description: "Removes the rule. Requests it already raised stay in the decisions log.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Rule id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: APPROVAL_RULE_EXAMPLE.id } }, null, 2),
  },
  {
    id: "list-approval-requests",
    method: "GET",
    path: "/api/v1/approval-requests",
    summary: "List approval requests and decisions",
    description:
      "The audit log, newest first: every request a rule raised, with the task, the `action`, the `phase` (`before_run`, " +
      "`during_run`, `before_push`), what would happen (`title`, `details`), why (`reason`, `ruleIds`), the `status` " +
      "(`pending`, `approved`, `rejected`, `cancelled`), the `decisionNote`, where it was decided (`decidedVia`), when, and " +
      "when an approved grant was used (`consumedAt`). Pending requests are also Inbox items with id `rule_approval:<id>`. " +
      "The history keeps requests raised by the repository-scoped rules that no longer exist.",
    queryParams: [
      { name: "status", type: "string", description: "pending, approved, rejected, cancelled, decided or all (default)." },
      { name: "taskId", type: "string", description: "Only this task's requests." },
      { name: "agentId", type: "string", description: "Only this agent's tasks." },
      { name: "repoUrl", type: "string", description: "Only tasks on this repository." },
      { name: "action", type: "string", description: "Only this action." },
      { name: "limit", type: "number", description: "1–500, default 100." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({ data: [APPROVAL_REQUEST_EXAMPLE] }, null, 2),
  },
  {
    id: "decide-approval-request",
    method: "POST",
    path: "/api/v1/approval-requests/{id}/decide",
    summary: "Approve or reject an approval request",
    description:
      "Same as Approve / Reject in the Inbox. `approve` lets exactly the requested action happen and the task carries on " +
      "(an approved push is carried out without running the agent again). `reject` needs a `note`: the task goes back to the " +
      "agent with it, except a rejected cost approval, which cancels the task, and rejected secrets, which are left out of " +
      "the run. `outcome` is `queued`, `waiting` (another request of the task is still pending), `cancelled` or `recorded` " +
      "(the task wasn't waiting). Errors: 404 `not_found`, 409 `invalid_state` when it was already decided.",
    pathParams: [{ name: "id", type: "string", required: true, description: "Approval request id." }],
    bodyParams: [
      { name: "decision", type: "string", required: true, description: "approve or reject." },
      { name: "note", type: "string", description: "Notes for the agent; required to reject." },
    ],
    bodyExample: JSON.stringify({ decision: "reject", note: "Too salesy. Keep it to the changelog facts." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { request: { ...APPROVAL_REQUEST_EXAMPLE, status: "rejected", decisionNote: "Too salesy. Keep it to the changelog facts.", decidedVia: "API · ci", decidedAt: "2026-12-21T10:05:00.000Z" }, outcome: "queued" } }, null, 2),
  },
  {
    id: "list-agents",
    method: "GET",
    path: "/api/v1/agents",
    summary: "List agents",
    description:
      "Agents are long-lived, goal-driven team members that own tasks. Each wake (the cron `schedule`, an event trigger or " +
      "`POST …/wake`) is one short cycle, never a loop: a cheap triage call on the fast model reads a compact summary (goal, " +
      "memory, open to-dos, recent outcomes) and only when there's work does one read-only planning run on the strong tier " +
      "(a task labelled `agent-cycle`) decide the next actions (tasks the agent owns, set as `agentId`, or proposals for you " +
      "to approve). Each agent comes with its spend (this week and toward the goal), open task count, next scheduled " +
      "wake and last cycle, plus `waiting` (what needs your decision, each item once: `approvals` (its Approvals tab), " +
      "`memoryNotes`, `other` (flagged runs, in the Inbox) and `total`) and `inboxCount`, how many of those are in the Inbox.",
    queryParams: [{ name: "status", type: "string", description: "active, paused, blocked or completed." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: [{ ...AGENT_EXAMPLE, lastCycle: { ...CYCLE_EXAMPLE, inputSummary: null } }] }, null, 2),
  },
  {
    id: "create-agent",
    method: "POST",
    path: "/api/v1/agents",
    summary: "Create an agent",
    description: "Creates an agent owned by the API key's account (its tasks clone with that account's SSH keys). `name` and `goal` are required. Errors: 400 `invalid_request` (e.g. an invalid cron), 404 `not_found` for an unknown team.",
    bodyParams: AGENT_FIELD_PARAMS,
    bodyExample: JSON.stringify({ name: "Docs keeper", goal: AGENT_EXAMPLE.goal, repos: ["https://github.com/acme/api.git"], schedule: "0 9 * * 1-5", triggers: ["task_failed"], budgets: { perWeekTokens: 2000000 } }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ data: { ...AGENT_EXAMPLE, lastCycle: null, lastWokeAt: null, spend: { week: { usd: 0, tokens: 0 }, goal: { usd: 0, tokens: 0 } }, openTaskCount: 0 } }, null, 2),
  },
  {
    id: "get-agent",
    method: "GET",
    path: "/api/v1/agents/{id}",
    summary: "Get an agent",
    description: "One agent with its spend, open tasks (still running or waiting for review) and its last 5 cycles.",
    pathParams: [AGENT_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...AGENT_EXAMPLE, lastCycle: { ...CYCLE_EXAMPLE, inputSummary: null }, recentCycles: [{ ...CYCLE_EXAMPLE, inputSummary: null }], openTasks: [{ id: "clt9task0101", title: "Document GET /items", status: "running", reviewStatus: null }] } }, null, 2),
  },
  {
    id: "update-agent",
    method: "PATCH",
    path: "/api/v1/agents/{id}",
    summary: "Update an agent",
    description:
      "Changes only the fields given. `status`: `active`, `paused` (no scheduled or triggered wakes; a manual wake still works) or " +
      "`completed`. A blocked agent resumes once you raise the budget that stopped it and set `status: \"active\"`. A changed schedule counts from now.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [...AGENT_FIELD_PARAMS, { name: "status", type: "string", description: "active, paused or completed." }],
    bodyExample: JSON.stringify({ budgets: { perWeekTokens: 5000000 }, status: "active" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...AGENT_EXAMPLE, budgets: { ...AGENT_EXAMPLE.budgets, perWeekTokens: 5000000 }, lastCycle: null } }, null, 2),
  },
  {
    id: "delete-agent",
    method: "DELETE",
    path: "/api/v1/agents/{id}",
    summary: "Delete an agent",
    description: "Deletes the agent and its cycle history. The tasks and proposals it created are kept.",
    pathParams: [AGENT_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: "cmagent0001", deleted: true } }, null, 2),
  },
  {
    id: "wake-agent",
    method: "POST",
    path: "/api/v1/agents/{id}/wake",
    summary: "Wake an agent now",
    description:
      "Queues one cycle; the worker runs it within about 30 seconds. Works on a paused agent, and on a blocked one whose budget " +
      "has since been raised. 409 `cycle_in_flight` while a cycle is running, `agent_completed` once its goal is reached, and " +
      "`budget_exceeded` when a budget is used up (the agent is set blocked and a blocked cycle is recorded).",
    pathParams: [AGENT_ID_PARAM],
    successStatus: 202,
    responseExample: JSON.stringify({ data: { ...CYCLE_EXAMPLE, trigger: "manual", triggerDetail: null, status: "queued", inputSummary: null, triage: null, taskId: null, tier: null, actions: [], summary: null, inputTokens: null, outputTokens: null, estimatedCost: null, finishedAt: null } }, null, 2),
  },
  {
    id: "give-agent-task",
    method: "POST",
    path: "/api/v1/agents/{id}/tasks",
    summary: "Give an agent a one-off task",
    description:
      "Creates one task, started right away unless `autoStart` is false, without a cycle, using the agent's instructions, memory, repositories and team. Its tokens " +
      "count toward the agent's budgets. Works on a paused or completed agent. 400 `invalid_request` for an unknown repository or one " +
      "outside the agent's own, 409 `budget_exceeded` when a budget is used up.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [
      { name: "description", type: "string", required: true, description: "What the agent should do." },
      { name: "title", type: "string", description: "Short title (default: the start of the description)." },
      { name: "context", type: "string", description: "Extra background for this task." },
      { name: "repos", type: "string[]", description: "Repository names or URLs. Omit to use the ones the task names, else the agent's; `[]` = none." },
      { name: "outputType", type: "string", description: "`repository` (default) or `result` (only report back, change no code). Always `result` without a repository." },
      { name: "autoStart", type: "boolean", description: "false = leave it in the backlog until started (default true)." },
    ],
    bodyExample: JSON.stringify({ description: "Document GET /items in docs/api.md.", repos: ["api"] }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ data: { id: "clt9task0102", title: "Document GET /items in docs/api.md.", status: "pending", started: true, agentId: "cmagent0001", outputType: "repository", repos: [{ alias: "api", url: "https://github.com/acme/api.git" }] } }, null, 2),
  },
  {
    id: "list-agent-cycles",
    method: "GET",
    path: "/api/v1/agents/{id}/cycles",
    summary: "List an agent's cycles",
    description:
      "The agent's cycles, newest first: what woke it (`trigger`; `budget` = a budget ran out between cycles), the inputs summary it was given, the triage verdict and its cost, the " +
      "planning run (`taskId`, `tier`), the actions taken (tasks/proposals created, memory/metric updates, warnings), the full `summary`, the short `update` it sent to the Inbox " +
      "(`null` when it had nothing to report) and the total tokens and cost. Status: `queued`, `triaging`, `planning`, `processing`, `completed`, `idle` (triage found nothing " +
      "to do), `blocked` (a budget ran out) or `failed`.",
    pathParams: [AGENT_ID_PARAM],
    queryParams: [
      { name: "limit", type: "number", description: "At most this many (1–100, default 20)." },
      { name: "compact", type: "boolean", description: "true = a page of compact rows with the cost of each cycle (`costUsd` = triage + planning run, `triageCostUsd`, `tokens`) plus `total`, `nextOffset` and `totalCostUsd`, the same as the MCP list_agent_cycles tool." },
      { name: "offset", type: "number", description: "With compact: skip this many (paging)." },
      { name: "status", type: "string", description: "With compact: only cycles in this status." },
    ],
    successStatus: 200,
    responseExample: JSON.stringify({ data: [CYCLE_EXAMPLE] }, null, 2),
  },
  {
    id: "pause-agent",
    method: "POST",
    path: "/api/v1/agents/{id}/pause",
    summary: "Pause an agent",
    description:
      "No scheduled or event-triggered wakes until it's resumed (a cycle already running finishes; `POST …/wake` still works). " +
      "Its tasks keep running. Pausing a paused agent changes nothing.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [{ name: "reason", type: "string", description: "Optional. Shown as the agent's status reason." }],
    bodyExample: JSON.stringify({ reason: "On hold until the redesign ships." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...AGENT_EXAMPLE, status: "paused", statusReason: "On hold until the redesign ships.", nextWakeAt: null, lastCycle: null } }, null, 2),
  },
  {
    id: "resume-agent",
    method: "POST",
    path: "/api/v1/agents/{id}/resume",
    summary: "Resume an agent",
    description:
      "Sets a paused or blocked agent active again. A blocked agent is only resumed when its budgets now allow it: raise the " +
      "budget with PATCH first; otherwise 409 `budget_exceeded` and it stays blocked. 409 `agent_completed` for an agent that " +
      "reached its goal (PATCH `status: \"active\"` instead). Resuming an active agent changes nothing.",
    pathParams: [AGENT_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...AGENT_EXAMPLE, status: "active", statusReason: null, lastCycle: null } }, null, 2),
  },
  {
    id: "set-agent-metric",
    method: "POST",
    path: "/api/v1/agents/{id}/metric",
    summary: "Set an agent's metric value",
    description:
      "Records the latest measured value of the success metric (`metricCurrent`; null clears it) with an optional note kept on the " +
      "agent (`metricNote`) and the time it was set (`metricUpdatedAt`). The next cycle sees the new value.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [
      { name: "value", type: "number | null", required: true, description: "The current value; null clears it." },
      { name: "note", type: "string", description: "Optional note, at most 1000 characters." },
    ],
    bodyExample: JSON.stringify({ value: 33, note: "Counted from docs/api.md after the last merge." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...AGENT_EXAMPLE, metricCurrent: 33, metricNote: "Counted from docs/api.md after the last merge.", lastCycle: null } }, null, 2),
  },
  {
    id: "get-agent-memory",
    method: "GET",
    path: "/api/v1/agents/{id}/memory",
    summary: "Get an agent's memory",
    description: `${MEMORY_DESCRIPTION} Returns the pinned facts, learned notes (with their size and how many more unused days each survives, \`expiresInDays\`), the notes waiting for approval, usage against the cap and the block the next cycle starts with.`,
    pathParams: [AGENT_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: MEMORY_EXAMPLE_AGENT }, null, 2),
  },
  {
    id: "update-agent-memory",
    method: "PATCH",
    path: "/api/v1/agents/{id}/memory",
    summary: "Update an agent's memory",
    description:
      "Applies any of the fields at once, all-or-nothing. Errors: 400 `invalid_request` (empty or too long text, more than 30 " +
      "pinned facts), 404 `not_found` for an unknown note id, 409 `memory_full` when the learned notes would exceed the " +
      "cap (delete or shorten notes first), 409 `invalid_state` when approving a note that isn't pending.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [
      { name: "capTokens", type: "number", description: "Hard cap on the learned notes, in tokens (100–20000)." },
      { name: "expiryDays", type: "number", description: "Days unused before a learned note is forgotten (1–365)." },
      { name: "expiryCycles", type: "number", description: "Deprecated: the old cycle-based setting, converted to days using the agent's schedule. `expiryDays` wins when both are given." },
      { name: "addPinned", type: "string[]", description: "New pinned facts (≤ 1000 characters each)." },
      { name: "edit", type: "{ id, text }[]", description: "New text for existing notes, pinned or learned." },
      { name: "delete", type: "string[]", description: "Note ids to delete (a pending one is discarded)." },
      { name: "approve", type: "(string | { id, text })[]", description: "Pending learned notes to keep, optionally with edited text." },
    ],
    bodyExample: JSON.stringify({ addPinned: ["Use the Stripe connector for anything about payments."], approve: ["cmnote0003"], delete: ["cmnote0002"] }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: MEMORY_EXAMPLE_AGENT }, null, 2),
  },
  {
    id: "propose-agent-memory-note",
    method: "POST",
    path: "/api/v1/agents/{id}/memory/notes",
    summary: "Add or update a memory note",
    description:
      "Saves one learned note, which counts from the next cycle, or with `noteId` replaces the text of one the agent has. With the agent's " +
      "`requireMemoryApproval` on, a new note waits on its Memory tab instead and `noteId` is refused. `outcome` says which: `saved` (201), " +
      "`updated` (200) or `proposed` (201, waiting for approval). Keep it to one durable lesson (≤ 500 characters). 409 `memory_full` when " +
      "it doesn't fit in the cap (nothing is deleted to make room), 409 `invalid_state` for a duplicate or when 10 notes are already " +
      "waiting, 403 `forbidden` for a pinned fact (edit those with PATCH), 404 `not_found` for an unknown `noteId`.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [
      { name: "text", type: "string", required: true, description: "The note (with `noteId`: its complete new text)." },
      { name: "reason", type: "string", description: "Why it's worth remembering, or what changed." },
      { name: "noteId", type: "string", description: "Replace this learned note instead of adding one." },
    ],
    bodyExample: JSON.stringify({ text: MEMORY_EXAMPLE_AGENT.pending[0].text, reason: "Saves re-discovering it." }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify({ data: { ...MEMORY_EXAMPLE_AGENT.pending[0], status: "active", outcome: "saved" } }, null, 2),
  },
  {
    id: "get-agent-reviews",
    method: "GET",
    path: "/api/v1/agents/{id}/reviews",
    summary: "Get an agent's self-reviews",
    description: `${SELF_REVIEW_DESCRIPTION} Returns whether the weekly review is on, the last and next review, recent reviews (status \`completed\`, \`skipped\` or \`failed\`, summary, tokens and cost), pending suggestions, decided ones and the instruction versions.`,
    pathParams: [AGENT_ID_PARAM],
    queryParams: [{ name: "limit", type: "number", description: "At most this many reviews (1–50, default 10)." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: SELF_REVIEW_EXAMPLE }, null, 2),
  },
  {
    id: "run-agent-review",
    method: "POST",
    path: "/api/v1/agents/{id}/reviews",
    summary: "Review an agent's feedback now",
    description:
      "Runs one self-review right away (works when the weekly review is off). Skipped without a model call when there's no new " +
      "feedback, when 5 suggestions are still waiting, or when the agent's token budget can't cover it. Its tokens and cost count " +
      "toward the agent's budgets. 409 `review_in_flight` while one is running.",
    pathParams: [AGENT_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...SELF_REVIEW_EXAMPLE.reviews[0], suggestions: SELF_REVIEW_EXAMPLE.pending } }, null, 2),
  },
  {
    id: "get-agent-suggestion",
    method: "GET",
    path: "/api/v1/agents/{id}/suggestions/{suggestionId}",
    summary: "Get a self-review suggestion",
    description: "One suggestion: explanation, evidence, before/after text (or note changes), `weakensRestriction` and its status.",
    pathParams: [AGENT_ID_PARAM, { name: "suggestionId", type: "string", required: true, description: "The suggestion id." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: SELF_REVIEW_EXAMPLE.pending[0] }, null, 2),
  },
  {
    id: "decide-agent-suggestion",
    method: "POST",
    path: "/api/v1/agents/{id}/suggestions/{suggestionId}",
    summary: "Approve or reject a self-review suggestion",
    description:
      "Approve (optionally with edited text) or reject (optionally with a reason, remembered so the same change isn't proposed " +
      "again without new evidence). Approving an instructions edit records a new instructions version. 409 `suggestion_stale` " +
      "when the instructions or notes changed after the suggestion was made (the newer text is kept); 409 `already_decided`.",
    pathParams: [AGENT_ID_PARAM, { name: "suggestionId", type: "string", required: true, description: "The suggestion id." }],
    bodyParams: [
      { name: "decision", type: "string", required: true, description: "`approve` or `reject`." },
      { name: "text", type: "string", description: "approve: the edited text to apply instead (instructions: the whole text; notes: the edited note's text)." },
      { name: "reason", type: "string", description: "reject: why." },
    ],
    bodyExample: JSON.stringify({ decision: "approve" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...SELF_REVIEW_EXAMPLE.pending[0], status: "approved", appliedText: SELF_REVIEW_EXAMPLE.pending[0].afterText, decidedBy: "cmuser0001", decidedAt: "2026-12-22T10:00:00.000Z" } }, null, 2),
  },
  {
    id: "list-agent-instruction-versions",
    method: "GET",
    path: "/api/v1/agents/{id}/instructions",
    summary: "List an agent's instruction versions",
    description: "Every saved version of the agent's instructions, newest first: the text, its source (`created`, `edit`, `suggestion`, `restore`, `upgrade`), who made it and whether it's the current text.",
    pathParams: [AGENT_ID_PARAM],
    queryParams: [{ name: "limit", type: "number", description: "At most this many (1–100, default 30)." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { agentId: "cmagent0001", versions: SELF_REVIEW_EXAMPLE.versions } }, null, 2),
  },
  {
    id: "restore-agent-instructions",
    method: "POST",
    path: "/api/v1/agents/{id}/instructions/restore",
    summary: "Restore an earlier instructions version",
    description: "Makes an earlier version the agent's instructions again, recorded as a new `restore` version (so it can be undone). Pending suggestions made against the replaced text become stale. 409 when it's already the current text.",
    pathParams: [AGENT_ID_PARAM],
    bodyParams: [{ name: "versionId", type: "string", required: true, description: "The version to restore." }],
    bodyExample: JSON.stringify({ versionId: "cmver0001" }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { agentId: "cmagent0001", instructions: SELF_REVIEW_EXAMPLE.versions[1].text, version: { ...SELF_REVIEW_EXAMPLE.versions[1], id: "cmver0003", source: "restore", restoredFromId: "cmver0001", current: true } } }, null, 2),
  },
  {
    id: "list-teams",
    method: "GET",
    path: "/api/v1/teams",
    summary: "List agent teams",
    description:
      "Agent teams: ordered pipelines of agents (e.g. Planner → Coder → Tester) a task can run through via `teamId`, " +
      "the default team first, each with its members in stage order and their full instructions. With `workload`, " +
      "only teams that can run that workload (tagged with it, or untagged).",
    queryParams: [{ name: "workload", type: "string", description: "A workload plugin id, e.g. `video`." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: [TEAM_EXAMPLE] }, null, 2),
  },
  {
    id: "create-team",
    method: "POST",
    path: "/api/v1/teams",
    summary: "Create an agent team",
    description:
      "Creates a team, optionally with its whole pipeline: `members` run in the order given. `isDefault` makes it the " +
      "default team for new tasks (the previous default is unset). A team tagged with a `workload` only runs tasks of " +
      "that workload; an unknown workload id is a 400.",
    bodyParams: [
      { name: "name", type: "string", required: true, description: "Team name." },
      { name: "workload", type: "string", description: "Workload plugin id (`coding`, `general`, `design`, `video`). Omit for any workload." },
      { name: "isDefault", type: "boolean", description: "Make it the default team." },
      { name: "members", type: "array", description: "Stages in run order: `{ name, instructions?, requiresApproval?, effort?, modelTier? }` (see Add a team member)." },
    ],
    bodyExample: JSON.stringify(
      {
        name: "Video pipeline",
        workload: "video",
        members: [
          { name: "Selects", instructions: "Pick the best takes and log them.", requiresApproval: true, effort: "low", modelTier: "fast" },
          { name: "Editor", instructions: "Cut the timeline from the approved selects.", modelTier: "strong" },
          { name: "Grader", instructions: "Colour grade and export." },
        ],
      },
      null,
      2
    ),
    successStatus: 201,
    responseExample: JSON.stringify({ data: TEAM_EXAMPLE }, null, 2),
  },
  {
    id: "get-team",
    method: "GET",
    path: "/api/v1/teams/{id}",
    summary: "Get an agent team",
    description:
      "One team with its members (ids, full instructions, positions, approval gates, and each stage's `effort` / " +
      "`modelTier`, null when it inherits the task's). 404 `team_not_found` for an unknown id.",
    pathParams: [TEAM_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: TEAM_EXAMPLE }, null, 2),
  },
  {
    id: "update-team",
    method: "PATCH",
    path: "/api/v1/teams/{id}",
    summary: "Update an agent team",
    description:
      "Renames a team, changes its workload or sets/unsets it as the default. Fields you leave out are unchanged; " +
      "`workload: null` (or `\"\"`) makes it a team for any workload. " + TEAM_ERRORS,
    pathParams: [TEAM_ID_PARAM],
    bodyParams: [
      { name: "name", type: "string", description: "New name." },
      { name: "workload", type: "string | null", description: "Workload plugin id, or null for any workload." },
      { name: "isDefault", type: "boolean", description: "true makes it the default team; false unsets it." },
    ],
    bodyExample: JSON.stringify({ name: "Video pipeline v2", isDefault: true }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...TEAM_EXAMPLE, name: "Video pipeline v2", isDefault: true } }, null, 2),
  },
  {
    id: "delete-team",
    method: "DELETE",
    path: "/api/v1/teams/{id}",
    summary: "Delete an agent team",
    description:
      "Deletes a team and its members. Tasks assigned to it then run as a single agent, so while any pending, " +
      "running, paused or awaiting-approval task uses the team this returns 409 `team_in_use` (the message names the " +
      "tasks). Move them to another team first, or pass `?force=true` to delete anyway; the response's " +
      "`affectedTasks` lists the unfinished tasks that were using it.",
    pathParams: [TEAM_ID_PARAM],
    queryParams: [{ name: "force", type: "boolean", description: "`true` deletes even while unfinished tasks use the team." }],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { team: TEAM_EXAMPLE, affectedTasks: { count: 0, tasks: [] } } }, null, 2),
  },
  {
    id: "add-team-member",
    method: "POST",
    path: "/api/v1/teams/{id}/members",
    summary: "Add a team member",
    description:
      "Adds a stage to the end of the team's pipeline. Returns the new member and the updated team. `effort` and " +
      "`modelTier` override the task's effort and model for this stage only, e.g. a `fast` tier for a mechanical " +
      "prep stage. " + TEAM_ERRORS,
    pathParams: [TEAM_ID_PARAM],
    bodyParams: MEMBER_PARAMS,
    bodyExample: JSON.stringify({ name: "QC", instructions: "Check audio levels and captions.", requiresApproval: true }, null, 2),
    successStatus: 201,
    responseExample: JSON.stringify(
      { data: { member: { id: "cltm0004", name: "QC", instructions: "Check audio levels and captions.", position: 3, requiresApproval: true, effort: null, modelTier: null }, team: TEAM_EXAMPLE } },
      null,
      2
    ),
  },
  {
    id: "update-team-member",
    method: "PATCH",
    path: "/api/v1/teams/{id}/members/{memberId}",
    summary: "Update a team member",
    description:
      "Changes a stage's name, instructions (replaced whole), approval gate, effort and/or model tier. Fields you leave " +
      "out are unchanged; `effort: null` / `modelTier: null` go back to inheriting the task's. " + TEAM_ERRORS,
    pathParams: [TEAM_ID_PARAM, MEMBER_ID_PARAM],
    bodyParams: MEMBER_PARAMS.map((p) => ({ ...p, required: false })),
    bodyExample: JSON.stringify({ instructions: "Cut the timeline to under three minutes." }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify(
      { data: { member: { ...TEAM_EXAMPLE.members[1], instructions: "Cut the timeline to under three minutes." }, team: TEAM_EXAMPLE } },
      null,
      2
    ),
  },
  {
    id: "remove-team-member",
    method: "DELETE",
    path: "/api/v1/teams/{id}/members/{memberId}",
    summary: "Remove a team member",
    description: "Removes a stage; the stages after it move up one. Returns the removed member and the updated team. " + TEAM_ERRORS,
    pathParams: [TEAM_ID_PARAM, MEMBER_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify(
      { data: { member: TEAM_EXAMPLE.members[2], team: { ...TEAM_EXAMPLE, members: TEAM_EXAMPLE.members.slice(0, 2) } } },
      null,
      2
    ),
  },
  {
    id: "reorder-team-members",
    method: "POST",
    path: "/api/v1/teams/{id}/members/reorder",
    summary: "Reorder team members",
    description:
      "Sets the stage order. `ids` must list every member of the team exactly once, first stage first; a missing, " +
      "duplicated or foreign id is a 400.",
    pathParams: [TEAM_ID_PARAM],
    bodyParams: [{ name: "ids", type: "string[]", required: true, description: "All member ids, in the new run order." }],
    bodyExample: JSON.stringify({ ids: ["cltm0002", "cltm0001", "cltm0003"] }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify(
      { data: { ...TEAM_EXAMPLE, members: [1, 0, 2].map((i, position) => ({ ...TEAM_EXAMPLE.members[i], position })) } },
      null,
      2
    ),
  },
  {
    id: "list-webhooks",
    method: "GET",
    path: "/api/v1/webhooks",
    summary: "List webhooks",
    description:
      "The key's account's webhooks (plus unowned ones), oldest first. Secrets are never returned. " +
      "`effectiveAllowedActions` is the allowlist an assistant-mode webhook runs with (`allowedActions: null` = the defaults).",
    successStatus: 200,
    responseExample: JSON.stringify({ data: [WEBHOOK_EXAMPLE] }, null, 2),
  },
  {
    id: "create-webhook",
    method: "POST",
    path: "/api/v1/webhooks",
    summary: "Create a webhook",
    description:
      "Creates a webhook with a generated, unguessable trigger URL (`triggerUrl`). In **assistant** mode each signed " +
      "delivery to it starts a conversation with the platform assistant (the Chat page's assistant, with its tools) " +
      "instead of a fixed task: the assistant reads the event and decides what to do (find the repo, write a task, " +
      "fan out over repos, start it). Nobody is asked anything: actions that would wait for Approve are approved " +
      "automatically within the webhook's guardrails (`allowedActions`, `maxTasksPerEvent`, `rateLimitPerHour`), and " +
      "denied ones come back to the assistant as errors.\n\n" +
      "Calling it: sign the raw body with HMAC-SHA256 keyed with `secretToken` and send it as " +
      "`X-Webhook-Signature: sha256=<hex>` (GitHub's `X-Hub-Signature-256` and Sentry's `Sentry-Hook-Signature` work as is). " +
      "Unsigned or wrongly signed deliveries get 401. A valid delivery answers **202** with `eventId` and `conversationId` " +
      "while the chat runs in the background. Send a stable delivery id (`X-Delivery-Id`, `Idempotency-Key`, or the " +
      "sender's own such as `X-GitHub-Delivery`) so a retry answers 200 `{ duplicate: true }` instead of running twice. " +
      "The conversation (source `webhook`) shows on the Chat page of the account it runs as, and tasks it creates are " +
      "labelled `webhook` and `webhook:<name>`.",
    bodyParams: WEBHOOK_BODY_PARAMS,
    bodyExample: JSON.stringify(
      {
        name: "Sentry → fix tasks",
        mode: "assistant",
        secretToken: "a-long-random-secret",
        assistantInstructions: "For Sentry errors in logs-saas, create a fix task and start it.",
        maxTasksPerEvent: 3,
      },
      null,
      2
    ),
    successStatus: 201,
    responseExample: JSON.stringify({ data: WEBHOOK_EXAMPLE }, null, 2),
    codeExample: { title: "Send a signed delivery", language: "bash", code: ASSISTANT_WEBHOOK_CURL },
  },
  {
    id: "get-webhook",
    method: "GET",
    path: "/api/v1/webhooks/{id}",
    summary: "Get a webhook",
    description: "One webhook. Another account's webhook is a 404, like a missing one.",
    pathParams: [WEBHOOK_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: WEBHOOK_EXAMPLE }, null, 2),
  },
  {
    id: "update-webhook",
    method: "PATCH",
    path: "/api/v1/webhooks/{id}",
    summary: "Update a webhook",
    description:
      "Changes only the fields you pass (any field of Create a webhook). `secretToken` rotates the secret; " +
      "`regeneratePublicId: true` issues a new trigger URL (the old one stops working at once).",
    pathParams: [WEBHOOK_ID_PARAM],
    bodyParams: [...WEBHOOK_BODY_PARAMS.map((p) => ({ ...p, required: false })), { name: "regeneratePublicId", type: "boolean", description: "Issue a new trigger URL." }],
    bodyExample: JSON.stringify({ allowedActions: ["create_tasks", "start_task"], rateLimitPerHour: 10 }, null, 2),
    successStatus: 200,
    responseExample: JSON.stringify({ data: { ...WEBHOOK_EXAMPLE, allowedActions: ["create_tasks", "start_task"], effectiveAllowedActions: ["create_tasks", "start_task"], rateLimitPerHour: 10 } }, null, 2),
  },
  {
    id: "delete-webhook",
    method: "DELETE",
    path: "/api/v1/webhooks/{id}",
    summary: "Delete a webhook",
    description: "Deletes the webhook and its event log. Conversations and tasks it started stay.",
    pathParams: [WEBHOOK_ID_PARAM],
    successStatus: 200,
    responseExample: JSON.stringify({ data: { id: "clw0hook0000" } }, null, 2),
  },
  {
    id: "list-webhook-events",
    method: "GET",
    path: "/api/v1/webhooks/{id}/events",
    summary: "List a webhook's deliveries",
    description:
      "Recent deliveries, newest first. `status` is `accepted` / `running` (the chat is still going), `success`, `error`, " +
      "`duplicate` (a retry of an earlier delivery), `rate_limited`, `unauthorized` or `ignored`. Assistant-mode events " +
      "carry `conversationId`, the sanitised `payload` the prompt was built from, `taskIds` and `log`: every tool call " +
      "and result, each auto-approved action, denied actions (`denied: true`), errors and the assistant's replies.",
    pathParams: [WEBHOOK_ID_PARAM],
    queryParams: [{ name: "limit", type: "integer", description: "Up to 200 (default 50)." }],
    successStatus: 200,
    responseExample: JSON.stringify(
      {
        data: [
          {
            id: "clwe0evt0001",
            webhookId: "clw0hook0000",
            status: "success",
            eventType: "error.created",
            conversationId: "clc0conv0001",
            taskId: "clt0task0001",
            taskIds: ["clt0task0001"],
            payload: { headers: { "content-type": "application/json" }, body: "{ … }", truncated: false },
            log: [
              { at: "2026-12-21T09:00:02.000Z", type: "tool_call", id: "toolu_1", tool: "list_repositories", input: {} },
              { at: "2026-12-21T09:00:05.000Z", type: "tool_call", id: "toolu_2", tool: "create_tasks", input: { template: { title: "Fix TypeError in logs-saas", autoStart: true }, repositories: ["logs-saas"] } },
              { at: "2026-12-21T09:00:06.000Z", type: "tool_result", id: "toolu_2", tool: "create_tasks", isError: false },
              { at: "2026-12-21T09:00:09.000Z", type: "reply", text: "Created and started “Fix TypeError in logs-saas”." },
            ],
            errorMessage: null,
            createdAt: "2026-12-21T09:00:00.000Z",
            finishedAt: "2026-12-21T09:00:09.000Z",
          },
        ],
      },
      null,
      2
    ),
  },
];

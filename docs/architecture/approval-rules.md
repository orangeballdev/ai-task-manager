# Approval rules

Read this before changing the code it describes; the root `CLAUDE.md` indexes every topic.

Configurable rules that make risky actions wait for the user, built on the existing `awaiting_approval` status and the Inbox (no parallel queue). Pure rules in `src/lib/approval-rules.ts` (unit-tested in `approval-rules.test.ts`); DB + CRUD + the audit log in `src/lib/approval-rules-store.ts`; the decision (a shared mutation) is `decideApprovalRequest()` in `src/lib/task-actions.ts`; the worker's gates in `src/lib/approval-gates-runtime.ts`. User guide: `src/lib/docs-content/approvals.ts` (`/docs/approvals`).

## Model

- **`ApprovalRule`**: `scope` (`global` | `repository` | `agent`), `scopeKey` (`normalizeScope()` of the saved repo's URL, so SSH/HTTPS share rules; `""` otherwise), `repoUrl` (display), `agentId` (FK, cascade), `action`, `effect` (`require` | `allow`), `config` JSON (`normalizeRuleConfig()`), `note`, `enabled`. Repository rules need a *saved* repository; the scope can't be changed after creation.
- **`ApprovalRequest`**: one row per time a rule stopped a task — the audit log, so it keeps `taskTitle`/`repoUrls`/`agentId` and has no FK to the task. `phase` (`before_run` | `during_run` | `before_push`), `title` (what will happen), `details`, `reason` + `ruleIds` (why), `payload`, `fingerprint`, `status` (`pending` | `approved` | `rejected` | `cancelled`), `decisionNote`, `decidedByUserId`, `decidedVia` ("Inbox", "Task page", "API · key", "MCP · token", "Task cancelled"), `decidedAt`, `toldAt` (agent told), `consumedAt` (grant used).

## Actions and their gates

| Action | Gate | Enforced by | Reject |
|---|---|---|---|
| `cost_over` (`config.usd`, `requireWhenUnknown`) | `preRunApprovalGate()` before the claim in `runTaskOnce()` | worker | `outcomeAfterDecision()` → task `killed`, sibling requests `cancelled` |
| `use_secret` (`config.secrets`: `connector:<type>`, `mcp:<name>`, `tool:<id>`, `*` globs; empty = any) | same; `listTaskSecrets()` = selected connectors, enabled MCP servers with headers/env/OAuth, granted agent tools with `credentialEnv` (only for MCP-capable providers for the first two) | worker: rejected ids are removed from the run via `deniedSecretOverrides()` (connector selection, `toolAccess` overrides, `prepareMcpServers(…, excludeNames)`) | runs without them; agent told |
| `push_protected_branch` (`config.branches`, globs, default main/master) | `pushApprovalGate()` inside the commit loop, after `commitAll()` and before `pushBranch()`, only for `workOnExistingBranch` (targetBranch / pushToMain) and a repo with changes; asked once per run | worker | re-queued; the agent is told the reason; the next push asks again |
| `external_message` | connector tools in `CONNECTOR_TOOL_ACTIONS` (`gmail_send_message`) via `connectorApprovalGate()` → `ConnectorRunDeps.gate` in the connectors MCP server; otherwise the agent's `.approval-requests.json` | worker for connector tools; prompt for anything else | re-queued with the reason |
| `public_post` | the agent's `.approval-requests.json` (external MCP servers such as a social media manager talk to the CLI directly, so they can't be intercepted — keep their own approval/guardrails on) | prompt | re-queued with the reason |

**Which rule decides** (`evaluateRules()`): of the enabled rules that apply to the task (global; repository rules whose `scopeKey` is one of the task's repos; agent rules for `Task.agentId`) and match the subject, the most specific scope wins (agent > repository > global) and `require` beats `allow` within it. So requires add up across scopes and an `allow` on a repo/agent exempts it. For `cost_over`, an `allow` rule means "up to `usd`" (no `usd` = any cost). The cost estimate (`estimateTaskCost()`) is the task's `costBudget`, else the median `estimatedCost` of ≥ 3 recent finished tasks by the same agent, else on the same repos, else the same workload; otherwise unknown (asks only with `requireWhenUnknown`).

## Lifecycle

1. **Park.** A gate creates `pending` request(s) and sets the task `awaiting_approval` (`park()`: from queued for `before_run`, from `running` for the others). `during_run` requests made by the connector gate while the agent runs only park the task when the run ends (`collectAgentApprovalRequests()`, right after `collectToolRequest()` — same conditions: not killed, not a rate limit/auth hand-off). Nothing is committed or pushed while parked; the task holds no concurrency slot (`PARKED_TASK_STATUSES`).
2. **Inbox.** `ruleApprovalProvider` in `inbox-store.ts` lists pending requests whose task is `awaiting_approval` as `rule_approval:<requestId>` items (`ruleApprovalItem()` in `inbox.ts`): title = what will happen, summary/body = why + details + what rejecting does. Reject requires feedback (the reason for the agent); reply messages the task.
3. **Decide.** `decideApprovalRequest(id, "approve" | "reject", note, { userId, via })` records the decision, logs a `user` line on the task and — once nothing of the task is pending — re-queues it (`retryCount` bumped unless every request was `before_run`, so the workspace is reused), or cancels it on a rejected cost gate. Shared by the Inbox, the task page's Approvals tab (`POST /api/approval-requests/[id]/decide`), `POST /api/v1/approval-requests/{id}/decide` and MCP `decide_approval_request`. `killTask()` cancels pending requests.
4. **Resume.** An approval is a one-off grant (`findGrant()` by `fingerprint`): `cost` (once per task), `secrets:<ids>` (per secret, `secretDecisions()`), `push:<branch>` (consumed on push), `tool:<name>:<hash of canonical args>` (consumed after a successful call), `declared:<action>:<hash>` (the agent is told to go ahead). `approvalPromptSections()` adds "## Actions that need the user's approval" (only for actions some `require` rule could apply to; gated connector tools; the protected branch this task pushes to) and, once, "## Approval decisions" (marks `toldAt`). An approved, unused `before_push` request that is the task's latest push request makes the next run **push-only** (`pushOnlyApproval()`): no pre-run gate, no "Resuming task:" line (so run history treats it as part of the previous run and `runStartedAt` is that run's start), a synthetic successful `ExecutionResult` instead of the agent, then the normal commit/push path where the gate consumes the grant.

The before-run gates skip the app's own read-only planning runs (labels `agent-cycle`, `suggestion-scan` — `isInternalPlanningRun()`), which have budgets of their own. A failure to evaluate the pre-run gate fails the task rather than running it unchecked; a failure inside the push gate fails that repo's push (hasErrors).

## Surfaces

- UI: Settings → **Rules & Permissions** (`/settings/approvals`: global rules + decisions log), the **Rules & Permissions** tab on agent pages (`#rules`) and in a saved repo's panel on the Repositories page, and the task page's **Approvals** tab (pending requests with Approve / Reject, then history). Shared components in `src/components/approvals/`.
- REST (session): `/api/approval-rules`, `/api/approval-rules/[id]`, `/api/approval-requests`, `/api/approval-requests/[id]/decide`. Public: `/api/v1/approval-rules[/{id}]`, `/api/v1/approval-requests`, `/api/v1/approval-requests/{id}/decide` (documented in `api-endpoints.ts`).
- MCP (`src/lib/mcp/approval-tools.ts`): `list_approval_rules`, `list_approval_decisions` (read); `create_approval_rule`, `update_approval_rule`, `delete_approval_rule`, `decide_approval_request` (write; the assistant confirms all four). Pending requests are also `list_inbox` / `decide_inbox_item` items.

## Adding an action

Add it to `APPROVAL_ACTIONS` + `APPROVAL_ACTION_META` (label, description, phase, what rejecting does), its config in `normalizeRuleConfig()`, its subject in `ApprovalSubject`/`ruleMatchesSubject()`, its words in `describeRule()`, then a gate in `approval-gates-runtime.ts` that calls `evaluateRules()`, checks `findGrant()` and otherwise creates a request and parks. A connector write tool only needs an entry in `CONNECTOR_TOOL_ACTIONS`.

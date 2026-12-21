# Inbox and agent status

Everything that needs the user, in one list. Pure rules in `src/lib/inbox.ts` (item shapes, builders from task / proposal rows, ids, filters, counts, day groups, the action each button makes, the list ⇄ split preference, keyboard selection; unit-tested in `inbox.test.ts`); DB + decisions in `src/lib/inbox-store.ts`, shared by the `/inbox` page (`GET /api/inbox`, `POST /api/inbox/decide`, session), `GET /api/v1/inbox`, `GET /api/v1/inbox/{id}` + `POST /api/v1/inbox/decide` (API key) and the MCP tools `list_inbox` / `get_inbox_item` / `decide_inbox_item` (`src/lib/mcp/inbox-tools.ts`).

## Items

An item's id is `<kind>:<task, proposal or request id>`. Kinds and where they come from (`InboxProvider`s in `inbox-store.ts`):

| Kind | Type chip | Source | approve / reject / reply |
|---|---|---|---|
| `team_stage` | Approvals | task `awaiting_approval` with a stage waiting (`teamProgress`) | `decideTeamApproval` approve / revise (feedback required) / `sendTaskMessage` |
| `tool_request` | Approvals | task `awaiting_approval` with a `pending` or `failed` tool request (one already `installing` needs nothing) | `decideToolRequest` approve (Retry) / deny / `sendTaskMessage` |
| `review` | To review | finished task In Review with no decision (`needsUser()` in `shell.ts`) | `reviewTask` approve → Done / `requestTaskChanges` (feedback required) / `sendTaskMessage` (follow-up run) |
| `memory_note` | Approvals | pending `AgentMemoryNote` (a learned note an agent proposed — see `docs/architecture/agents.md` "Memory"); summary shows its size against the agent's cap, tone `bad` when it wouldn't fit | `approveMemoryNote` (409 `memory_full` over the cap) / `discardMemoryNote` / none |
| `voice_rule` | Approvals | pending `VoiceSuggestion` (a writing rule proposed for the built-in Voice skill from a before/after edit or request-changes feedback — see `docs/architecture/agent-environment.md` "Voice"); body shows the proposed `+` line, the edit's diff or the feedback, and the skill's size after it against the ~1 page limit (tone `bad` when over) | `approveVoiceSuggestion` — optional feedback rewords the rule before it's merged (list mode: "Reword…") / `dismissVoiceSuggestion` / none |
| `proposal` | Proposals | pending `TaskProposal` with an `agentId` (repo-scan proposals stay on the Suggested page) | `acceptProposal` / `dismissProposal` (feedback = reason) / none |
| `rule_approval` | Approvals | pending `ApprovalRequest` whose task is `awaiting_approval` (an approval rule stopped it — see `docs/architecture/approval-rules.md`); id is `rule_approval:<requestId>`, title = what will happen, body = details + why + what rejecting does | `decideApprovalRequest` approve / reject (feedback required — the reason goes to the agent) / `sendTaskMessage` |
| `question` | Questions | **extension point, no producer yet** — agent questions | — (501 `not_supported` until a provider exists) |

To add a kind: a builder in `inbox.ts` returning an `InboxItem` (title, summary, full `body`, optional `preview` — steps, packages, text draft, media, links — `agent`/`task` refs, `actions` with labels and whether feedback is required) and an `InboxProvider` (`load` + `decide`) in `PROVIDERS`. The page, the sidebar badge, the agent status and REST/MCP follow automatically.

## API and MCP

- `listInbox()` — `list_inbox` / `GET /api/v1/inbox`: filters `type`, `agent` (id or `tasks`), `task` (id), `status` (only `open`; decided items leave the Inbox) and `limit`. Returns `items`, `needsYou` (every open item — the badge), `counts` by type (also over every open item, whatever the filter), `sources` and `total`.
- `getInboxItem()` — `get_inbox_item` / `GET /api/v1/inbox/{id}` (read-only): one open item in full plus `feedback` per decision (`required` / `optional` / `none`, `null` when the item has no such decision), `feedbackRequired` and the accepted `decisions`. 404 once it's decided.
- `decideInboxItem()` — `decide_inbox_item` / `POST /api/v1/inbox/decide`: routes to the underlying action (table above). In the assistant chat it goes through `awaiting_confirmation` (`decide_inbox_item: true` in `src/lib/assistant.ts`); `list_inbox` / `get_inbox_item` don't ask.
- Agents: `list_agents` / `get_agent` (and `/api/v1/agents`) carry each agent's `liveStatus` and `inboxCount` (below).

### No self-approval

Task runs connect to this app's own MCP server with a per-run token (`src/lib/mcp/run-tokens.ts`): the worker swaps the user's `tm_mcp_…` token for one tied to the run's task, so `/api/mcp` knows the caller as `ctx.callerTaskId`. Calls without one (the assistant chat, a personal token, OAuth clients) are the user. `assertNotSelfApproval()` (`src/lib/mcp/self-approval.ts`, rule `selfApprovalRefusal()` in `agents.ts`) runs first in `decide_inbox_item`, `approve_team_stage`, `decide_tool_request`, `review_task` and `decide_approval_request`, and refuses when the caller:

- is the task the decision is about, a subtask of it, or the task that started it (parent chains walked by `agentRunCaller()`), or
- is owned by (directly or via a parent) or is a cycle of an agent that produced the item: the item's `agentId` plus the owners of its task's chain. `inboxItemSubject()` resolves an id's task/agent straight from the DB (memory notes via their cycle's task), so it works for decided items too.

The error names the calling task and why ("… belongs to task X, which is the task this decision is about. An agent can never approve or decide its own requests — ask the user …"). On top of this, `decide_inbox_item` and `decide_approval_request` refuse every agent run (`agentRunRulesRefusal()`); plain task runs may decide other tasks' items. The REST API uses API keys, not run tokens, and isn't reachable by a run's MCP session. Tests: `src/lib/__tests__/inbox-mcp.test.ts`.

The sidebar's Inbox badge is `loadInboxItems().length` plus the caller's pending assistant-chat approvals (`needsYouCount` in `loadShellData()`, see "Pending approvals" in `docs/architecture/assistant.md`). Chat approvals aren't Inbox items — they're per conversation owner and deciding one runs a reply turn in its chat — so the page shows a callout linking to the chat (`ChatApprovalsCallout`, `chatApprovals` in `GET /api/inbox`); to list them as items later, add an `InboxProvider` whose `decide` calls `decideAssistantAction()`. the page polls `GET /api/inbox` every 10 s and, after a decision, dispatches `SHELL_REFRESH_EVENT` so the sidebar refetches `/api/shell` at once.

## The page

`src/app/inbox/InboxClient.tsx`. Below 1280px (`INBOX_SPLIT_MIN_WIDTH`), or when the user picks "List", a single column with every item expanded (design Variant 1 "Calm Duet"); at 1280px and up a split view by default — list left, the selected item in full right with its context, a feedback/reply box and its actions. The List/Split toggle is remembered in localStorage (`ctm-inbox-view`). Type and From chips filter (mirrored in `?type=` / `?agent=`). j/k or ↑/↓ move the selection; Enter opens it (split: focuses the reply box; list: goes to the item's page). Approve / Reject collapse the item with Undo for `UNDO_WINDOW_MS` before the decision is sent; leaving the page sends pending decisions at once (keepalive). Replies are sent immediately.

## Agent status

`deriveAgentStatus()` (`src/lib/agents.ts`): **Blocked** (agent `blocked` — over budget —, its latest ended cycle `failed` and nothing running, or a connector it uses isn't `connected` for its owner) → **Working** (a cycle in flight or one of its tasks running) → **Needs you** (open Inbox items with its `agentId`) → **Idle** (next wake; paused / goal reached as detail). Computed in `agents-store.ts` (`loadAgentLiveContext()` loads the Inbox and connected connectors once) for the sidebar (`loadShellAgents()`), and as `liveStatus` / `inboxCount` on `AgentDetails` (Agents list and detail pages, `/api/v1/agents`, MCP). Shown as a coloured dot + word (`StatusWord`, `AgentLiveStatusWord`); the Agents list polls every 15 s, the detail page every 10 s, the sidebar every 30 s.

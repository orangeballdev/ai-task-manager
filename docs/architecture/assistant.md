# Platform assistant (`/api/assistant`)

A chat backend where Claude uses the app on the signed-in user's behalf: it lists and
inspects repositories and tasks, answers questions about them, and creates, edits, starts
and cancels tasks. That includes bulk creation across repositories: for "rename claude.md
to agents.md on all my repositories" it calls `list_repositories`, then one `create_tasks`
call with a template and `repositories: "all"`, which expands to one configured task per
saved repository.

## Files

| File | Role |
|---|---|
| `src/lib/assistant.ts` | Pure: system prompt, tool names, `expandCreateTasks()` / `resolveRepositories()` (fan-out), `needsConfirmation()`, `summarizeAction()`, history helpers, display transcript, owner filter. Unit-tested in `assistant.test.ts`. |
| `src/lib/assistant-tools.ts` | Tool definitions and execution. Every tool is an MCP tool handler from `src/lib/mcp/tools.ts`, or (for `create_tasks`) one `create_task` handler call per task. |
| `src/lib/assistant-runtime.ts` | The agent loop: streams the model, runs tools, stores pending actions, saves after every step. `decideAssistantAction()` handles approve and reject. The model is behind the `AssistantModel` interface, so tests script it (`assistant-runtime.test.ts`). |
| `src/lib/assistant-store.ts` | `AssistantConversation` / `AssistantAction` rows. |
| `src/lib/assistant-http.ts` | Caller identity, model resolution, telemetry span, SSE response. |
| `src/app/api/assistant/**` | Routes (below). |

## Tools

- **Read** (run immediately): `list_repositories`, `list_tasks`, `get_task`, `get_task_stats`, `list_teams`, `list_providers`. These are the MCP tools unchanged.
- **Write**: `update_task`, `start_task` and `cancel_task` are the MCP tools. `create_tasks` belongs to the assistant. It takes either `tasks` (an explicit list) or a `template` plus optional `repositories` (`"all"`, or saved repo URLs or aliases; SSH and HTTPS forms both match, and unsaved Git URLs are used as given). `{repo}` and `{repoUrl}` placeholders are filled in for each repository, and the limit is `MAX_BULK_TASKS` (100) per call.

**No bypassing validation.** Writes go through the MCP handlers and so through `task-actions.ts` (`createTaskFromInput()`, `startTask()`, `killTask()`, …) and `repo-service.ts`, exactly like MCP, `/api/v1` and the UI. Saved-repo defaults apply to every field the model leaves out. Before asking for confirmation, `create_tasks` preflights each task with `resolveTaskWorkload()` against the repos' defaults. A request that can't succeed then comes back as a tool error, and nothing is created. Creation validates everything again. As with MCP, tasks start disabled in the backlog unless the model passes `autoStart: true`.

**Permissions.** The routes are session-protected like every non-public route (`isPublicPath()` doesn't list them). A conversation belongs to `createdByUserId`, the session's account, or null while sign-in is off. Only that caller can see it, post to it or decide its actions (`conversationOwnerFilter()`). Tasks it creates carry the same `createdByUserId`, via `McpToolContext.createdByUserId`, so the worker clones with that account's SSH keys. Settings, providers and deletion aren't exposed.

## Confirmation

`needsConfirmation()` decides which writes wait for the user: creating more than one task, `update_task` with more than one id, and any `cancel_task`. A single create, a single edit and a start run immediately. A gated call isn't executed. Instead an `AssistantAction` (`pending`) is stored with the normalised input (for `create_tasks`, the expanded task list, so the user approves exactly what runs) and an `ActionSummary` (title, one line per item, `destructive`, `count`). The tool result tells the model `awaiting_confirmation`, and the stream emits `confirmation_required`.

`POST …/actions/[actionId]` with `{decision}` claims the action atomically (`pending` → `running`, so a double click can't run it twice) and executes it with the same handlers, or rejects it. The action then becomes `executed`, `failed` (it threw, or no task in a bulk create succeeded) or `rejected`. A bulk create reports each task separately, so one bad task doesn't hide the rest. A decision note with the result is appended to the history as user text, and the model reports back in a streamed turn. When no API connection is available, the decision still goes through without a reply.

## Model and history

Only Anthropic API connections are used (`getProvider({ type: "api" })`), because tool calling needs the Messages API. The request's `model`, else the connection's model, else `DEFAULT_ASSISTANT_MODEL` (the latest Opus). The loop streams with `messages.stream()` and `tool_choice: auto`; Opus 5.5 rejects forced tool choice. Effort is set explicitly to `medium` through `assistantRequestOptions()`. Up to `MAX_TOOL_ITERATIONS` rounds run per user turn. The system prompt and tool list are static and cached.

`AssistantConversation.messages` stores the full Anthropic `MessageParam[]`, thinking blocks included, **append-only**. Earlier blocks are never edited, so thinking replays unchanged on the next request. `appendUserContent()` merges into a trailing user message, and `repairHistory()` drops a trailing `tool_use` that never got results (an interrupted turn). The conversation is saved after every step. A dropped SSE connection loses nothing: the turn finishes and is saved, and `GET` the conversation shows it. Only one turn runs per conversation at a time (per process); a second one gets an `error` event.

## API

| Method & path | |
|---|---|
| `GET /api/assistant/conversations` | The caller's conversations (`pendingActions` count each). |
| `POST /api/assistant/conversations` | `{ title? }` → new conversation (201). |
| `GET /api/assistant/conversations/[id]` | `{ messages: DisplayMessage[], actions[] }`. The display transcript hides thinking and raw tool results. |
| `PATCH` / `DELETE …/[id]` | Rename / delete (actions cascade). |
| `POST …/[id]/messages` | `{ content, providerId?, model? }` → `text/event-stream`. |
| `POST …/[id]/actions/[actionId]` | `{ decision: "approve" \| "reject" }` → `text/event-stream`. Returns 409 if the action was already decided. |

Each SSE line is `data: <AssistantEvent>`, one of `text` (delta), `tool_call`, `tool_result`, `confirmation_required` (`action`), `action_result` (`action`), `error` and `done` (`conversationId`, `stopReason`).

Telemetry: each turn is one `chat <model>` span with `ctm.llm.feature = "assistant"`, and usage is summed over its model calls.

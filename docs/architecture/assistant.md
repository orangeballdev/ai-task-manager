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
| `src/lib/assistant.ts` | Pure: system prompt, the tool policy (`CHAT_EXCLUDED_TOOLS`, `CHAT_CONFIRMATION`), `expandCreateTasks()` / `resolveRepositories()` (fan-out), `needsConfirmation()`, `summarizeAction()`, history helpers, display transcript, owner filter. Unit-tested in `assistant.test.ts`. |
| `src/lib/assistant-tools.ts` | Tool definitions and execution, built from `MCP_TOOLS`: every MCP tool but the excluded ones, run through its own handler, plus `create_tasks` (one `create_task` handler call per task). |
| `src/lib/assistant-runtime.ts` | The agent loop: streams the model, runs tools, stores pending actions, saves after every step. `decideAssistantAction()` handles approve and reject. The model is behind the `AssistantModel` interface, so tests script it (`assistant-runtime.test.ts`). |
| `src/lib/assistant-store.ts` | `AssistantConversation` / `AssistantAction` rows. |
| `src/lib/assistant-http.ts` | Caller identity, model resolution, telemetry span, SSE response. |
| `src/lib/assistant-attachments.ts` | Pure: attachment limits and type checks (`checkAttachment()`, `checkAttachmentBytes()`), history markers, `expandAttachments()`. Unit-tested in `assistant-attachments.test.ts`. |
| `src/lib/assistant-attachments-store.ts` | `AssistantAttachment` rows and their bytes on disk; every lookup is scoped to a conversation. |
| `src/lib/assistant-chat.ts` | Pure client state for the Chat page: `messagesFromTranscript()`, `applyEvent()` (SSE events → messages), `parseSseBuffer()`, `groupConversations()`, tool labels. Unit-tested in `assistant-chat.test.ts`. |
| `src/components/chat/*` | The Chat page UI (`/chat`, `ChatApp`): sidebar, message list, tool rows, `TaskLinks`, `ConfirmationCard`, `ChatComposer`. Rendered to HTML in `chat-components.test.tsx`. |
| `src/app/api/assistant/**` | Routes (below). End-to-end test: `assistant-chat-e2e.test.ts` (route handlers + the real SDK against a local fake Messages API). |

## Tools

The chat's tools **are the MCP server's tools** (`MCP_TOOLS`, `src/lib/mcp/tools.ts` and the `*-tools.ts` beside it): `assistantToolDefinitions()` offers every one of them with its own name, description and input schema (the `workload` enum fitted to the enabled plugins, as on MCP), and `prepareToolCall()` / `executeAction()` run its own handler with an `McpToolContext` for the session user. A tool added to the MCP server shows up in chat with no code change. There's no per-tool code in the assistant apart from the policy in `assistant.ts`:

- **`CHAT_EXCLUDED_TOOLS`** — MCP tools the chat leaves out, each with its reason. Only `create_task`, because `create_tasks` wraps it (and embeds its schema and description).
- **`CHAT_CONFIRMATION`** — each write tool's confirmation rule (see Confirmation). Read tools never need an entry.
- **`create_tasks`** belongs to the assistant. It takes either `tasks` (an explicit list) or a `template` plus optional `repositories` (`"all"`, or saved repo URLs or aliases; SSH and HTTPS forms both match, and unsaved Git URLs are used as given). `{repo}` and `{repoUrl}` placeholders are filled in for each repository, and the limit is `MAX_BULK_TASKS` (100) per call.

So the chat can read and change tasks (`get_task_logs`, `send_task_message`, `review_task`, `delete_task`, `approve_team_stage`, `decide_tool_request`, …), list, search, read and link task outputs — `list_task_files` / `read_task_file` read the task's workspace, so they also find output files not yet published to Files, and `get_download_url` returns a 1-hour link the model gives the user as a markdown link — browse and manage Files (`list_files`, `search_files`, `get_file_info`, `read_file`, `create_folder`, `move_file`, `delete_file`, `create_upload`, `upload_files`), change saved repositories (`add_repository`, `update_repository`, `remove_repository`), teams and skills, list storage connections, providers and agent tools, and read the docs (`get_docs`). The system prompt (`ASSISTANT_SYSTEM_PROMPT`) describes these groups and which ones wait for approval.

**Scope.** No MCP tool assumes a "current task" (each takes explicit ids), so none is left out for lacking that context. The chat acts with the access of a `write` MCP token: the app has no per-user roles, so a signed-in user can already do all of this in the UI.

**No bypassing validation.** Writes go through the MCP handlers and so through `task-actions.ts` (`createTaskFromInput()`, `startTask()`, `killTask()`, …) and `repo-service.ts`, exactly like MCP, `/api/v1` and the UI. Saved-repo defaults apply to every field the model leaves out. Before asking for confirmation, `create_tasks` preflights each task with `resolveTaskWorkload()` against the repos' defaults. A request that can't succeed then comes back as a tool error, and nothing is created. Creation validates everything again. As with MCP, tasks start disabled in the backlog unless the model passes `autoStart: true`.

**Permissions.** The routes are session-protected like every non-public route (`isPublicPath()` doesn't list them). `callerUserId(req)` reads the account from the request's session cookie. A conversation belongs to `createdByUserId`, the session's account, or null while sign-in is off. Only that caller can see it, post to it or decide its actions (`conversationOwnerFilter()`). Tasks it creates carry the same `createdByUserId`, via `McpToolContext.createdByUserId`, so the worker clones with that account's SSH keys. App settings and provider connections aren't exposed (MCP has no tools for them).

## Confirmation

`needsConfirmation()` decides which calls wait for the user. Read tools never do. `create_tasks` waits when it creates more than one task. Every other write follows `CHAT_CONFIRMATION`: bulk (`update_task` with more than one id), destructive (`cancel_task`, `delete_task`, `delete_file`, `remove_repository`, `delete_team`, …) and shared-configuration writes every later task inherits (`add_repository` / `update_repository`, team and skill edits, `decide_tool_request`) plus `approve_team_stage` (a human gate) wait; single, reversible actions (`start_task`, a single `update_task`, `send_task_message`, `review_task`, `create_folder`, `move_file`, `create_upload`, `upload_files`) run at once. **A write tool missing from `CHAT_CONFIRMATION` waits**, so a new MCP write tool is safe in chat until someone classifies it. A gated call isn't executed. Instead an `AssistantAction` (`pending`) is stored with the normalised input (for `create_tasks`, the expanded task list, so the user approves exactly what runs) and an `ActionSummary` (title, one line per item, `destructive`, `count`). The tool result tells the model `awaiting_confirmation`, and the stream emits `confirmation_required`.

`POST …/actions/[actionId]` with `{decision}` claims the action atomically (`pending` → `running`, so a double click can't run it twice) and executes it with the same handlers, or rejects it. The action then becomes `executed`, `failed` (it threw, or no task in a bulk create succeeded) or `rejected`. A bulk create reports each task separately, so one bad task doesn't hide the rest. A decision note with the result is appended to the history as user text, and the model reports back in a streamed turn. When no provider is available, the decision still goes through without a reply.

## Model and history

`resolveAssistantModel()` (`assistant-http.ts`) uses the same `getProvider()` chain as tasks, with no type filter. That is the conversation's saved `providerId` while it's usable, else the smart pick when the Smart Provider Picker is on, else the default connection, else any enabled one. **`api` connections** are called directly (`anthropicAssistantModel()`): streamed with `messages.stream()` and `tool_choice: auto` (Opus 5.5 rejects forced tool choice). **Every other type** (`cli`, `codex-cli`, `openai`, `claude-pki`) goes through the LLM gateway backend (`gatewayAssistantModel()` → `runAnthropicRequest()` with `mcpServers: false`, so the model gets only the assistant's own tools). There, tool calls are emulated for the CLIs and translated for OpenAI (see `src/lib/llm-gateway/CLAUDE.md`). The reply arrives whole and its text is emitted in one piece. Thinking blocks are dropped from those replies because they carry no API signature and would break the history if the conversation later moved to an `api` connection. Model: the request's, else the connection's, else `DEFAULT_ASSISTANT_MODEL` (the latest Opus) on `api` or `"default"` (the connection's own model) elsewhere. A model of another vendor is dropped (`modelFitsProvider()`). Effort: the request's, else the conversation's, else `DEFAULT_ASSISTANT_EFFORT` (`medium`), fitted with `fitEffortToProvider()` (Codex tops out at `high`; OpenAI connections and pre-effort Claude models get none). It goes out as `output_config.effort` on API/PKI, `--effort` on the Claude CLI and `model_reasoning_effort` on Codex. The conversation saves the provider, model and effort it last used, and approving an action replies with them. Images and PDFs aren't supported on Codex: the request fails with the gateway's error. Up to `MAX_TOOL_ITERATIONS` rounds run per user turn. The system prompt and tool list are static and cached.

`AssistantConversation.messages` stores the full Anthropic `MessageParam[]`, thinking blocks included, **append-only**. Earlier blocks are never edited, so thinking replays unchanged on the next request. `appendUserContent()` merges into a trailing user message, and `repairHistory()` drops a trailing `tool_use` that never got results (an interrupted turn). The conversation is saved after every step. A dropped SSE connection loses nothing: the turn finishes and is saved, and `GET` the conversation shows it. Only one turn runs per conversation at a time (per process); a second one gets an `error` event.

## Chat page (`/chat`)

The in-app UI, modelled on Claude's desktop chat. It replaced the old Chat tab on `/tasks/new`, which proposed one task through `/api/tasks/chat` (both removed; the manual and review-only forms are unchanged). The left sidebar lists the caller's conversations by recency (rename, delete, a badge for pending approvals); on small screens it's a drawer. `?c=<id>` opens a conversation (updated with `history.replaceState`, so streaming state survives). A conversation is created on the first message or the first attached file. A turn streams through `readEventStream()` → `applyEvent()`: text renders as markdown, each tool call is a collapsible row, tasks a write created / changed / started link to `/tasks/<id>` (`toolResultView()` / `tasksInResult()` in `assistant.ts` derive them from the live `tool_result` event or the stored result), and an `awaiting_confirmation` result shows a `ConfirmationCard` under its tool row. Approve/Reject posts the decision and streams the outcome and follow-up into the same view. Stop aborts the request only; the turn finishes and is saved server-side. Beside the attach button the composer has provider, model and effort pickers (`ChatModelPicker`): "Automatic" is the server's chain (the trigger names the connection `/api/providers/default` reports), "Default" is the connection's own model, and the effort levels follow the provider type and model (`chatEffortLevels()` / `fitChatEffort()` in `assistant-chat.ts`). They're sent with every message, carry over to a new chat, and switch to the conversation's saved choices when one is opened.

## Attachments

Files go up before the message is sent: `POST …/[id]/attachments` (multipart `file`, up to `MAX_ATTACHMENTS_PER_MESSAGE` per request and `MAX_UPLOAD_REQUEST_BYTES`, under the proxy's 10 MB body buffer). Accepted: UTF-8 text/code/data (≤ 1 MB; by extension, a known extension-less name, or a `text/*` type), PNG/JPEG/GIF/WebP (≤ 5 MB, the Messages API's image limit), PDF (≤ 8 MB). `checkAttachmentBytes()` checks the content too (image magic bytes, which set the stored type; `%PDF-`; valid UTF-8 without NUL). At most `MAX_ATTACHMENTS_PER_CONVERSATION` files per conversation. Bytes live at `<ATTACHMENTS_PATH>/assistant/<conversationId>/<attachmentId>`, and an `AssistantAttachment` row (conversation, uploader, name, type, kind, size, `sentAt`) records each one.

Sending: `POST …/messages { content, attachmentIds }` (text or files, or both). `claimAttachmentsForMessage()` accepts only this conversation's unsent files, and `runAssistantTurn()` marks them sent. The user message stores one **marker** text block per file (`[Attached file: name (type, size) #att:<id>]`), not the bytes. Before each model call `runLoop()` loads the conversation's attachments once per turn and `expandAttachments()` swaps each marker for content: text as `<attached_file name="…">…</attached_file>` (cut at `MAX_TEXT_CHARS_IN_CONTEXT`), images as `image` blocks, PDFs as `document` blocks, a missing file as a note. Only user messages are expanded, and the expansion is deterministic, so thinking replay and the prompt cache are unaffected. A marker can only load a file of the same conversation, so pasting another conversation's marker text reaches nothing. The display transcript turns markers into `attachments` on the message.

`GET …/attachments/[attachmentId]` serves the bytes to the owner: images inline, text as `text/plain` and PDFs as downloads, with `nosniff` and a sandboxing CSP. `DELETE` removes an unsent file (409 once sent). Deleting the conversation removes its folder. `runCleanup()` removes files left unsent for a day (`sweepUnsentAttachments()`).

## API

| Method & path | |
|---|---|
| `GET /api/assistant/conversations` | The caller's conversations (`pendingActions` count each). |
| `POST /api/assistant/conversations` | `{ title? }` → new conversation (201). |
| `GET /api/assistant/conversations/[id]` | `{ messages: DisplayMessage[], actions[], attachments[] }`. The display transcript hides thinking and raw tool results; each tool call carries a `result` summary (error, created/changed tasks, pending action id) and user messages their `attachments`. |
| `PATCH` / `DELETE …/[id]` | Rename / delete (actions and attachments cascade; the files are removed from disk). |
| `POST …/[id]/messages` | `{ content?, attachmentIds?, providerId?, model?, effort? }` (text, files or both) → `text/event-stream`. `providerId: ""` means automatic and `model: ""` the connection's own model; left out, each falls back to the conversation's. |
| `GET` / `POST …/[id]/attachments` | List / upload files (multipart `file`) → `{ attachments }`. |
| `GET` / `DELETE …/[id]/attachments/[attachmentId]` | The file's bytes / remove an unsent file. |
| `POST …/[id]/actions/[actionId]` | `{ decision: "approve" \| "reject" }` → `text/event-stream`. Returns 409 if the action was already decided. |

Each SSE line is `data: <AssistantEvent>`, one of `text` (delta), `tool_call`, `tool_result`, `confirmation_required` (`action`), `action_result` (`action`), `error` and `done` (`conversationId`, `stopReason`).

Telemetry: each turn is one `chat <model>` span with `ctm.llm.feature = "assistant"`, and usage is summed over its model calls.

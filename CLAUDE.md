# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Commands

```bash
npm run dev          # Next.js app (port 3000)
npm run worker       # Background task worker (separate process, required for tasks to run)
npm run lint         # ESLint
npm run build        # Production build
npm run db:migrate   # Run Prisma migrations (after schema changes)
npm run db:generate  # Regenerate Prisma client (after schema changes)
```

Both `dev` and `worker` must run simultaneously for the full system to work. The worker polls the DB every 5s for pending tasks (and every second for one marked "Start immediately").

## Changelog (important features only)

**Only important features get an entry in `CHANGELOG.md`** (added in the same commit/PR): a significant new capability, integration or workload, or a behaviour change users need to know about. Don't add entries for small changes — moving a setting to another page, layout/spacing/styling tweaks, minor UI polish, small fixes, refactors, tests, CI, internal tooling or docs edits. When in doubt, leave it out; the changelog is a public highlights page, not a commit log.

The changelog is published on the public website: it's the "What's new" page (`/changelog/`), the latest three entries appear in the homepage's "What's new" section, and it's served as an Atom feed (`changelog.xml`) — see "Public website" below. So write for users, not developers:

- Format: `## YYYY-MM-DD · Title` (today's date), newest entry at the top, below the file's intro. The site build fails on a malformed heading, an invalid date, an empty entry or a duplicate (`parseChangelog()` in `src/lib/changelog.ts`, unit-tested).
- The **first paragraph** is the summary shown on the homepage card and in the feed: one or two plain sentences saying what the user can now do and why it matters. No file names, function names or internal jargon.
- Optional detail after it: a short bullet list, and a link to the relevant guide as a root path (`/docs/teams`); the build checks those links like the docs'.
- Several related changes on the same day can share one entry; edit an existing same-day entry rather than adding near-duplicates.

## Architecture

This is a task queue that runs AI agents (Claude, Codex, …) — against Git repos by default, but also for design mockups, video editing and general research/writing, through the workload plugin system (`src/plugins/`). Two runtime processes:

**Next.js app** — UI + REST API. All routes are under `src/app/api/`. Pages are server components that read from DB directly via `src/lib/db.ts` (Prisma + SQLite via better-sqlite3 adapter). Client components poll or use SSE for live updates.

**Worker** (`src/worker/index.ts`) — Long-running Node process. Polls for `pending`/`paused` tasks, clones repos into `/workspaces/{taskId}/{alias}/`, spawns the agent (`claude -p`, `codex exec`, …) with `cwd` set to the workspace root, streams output to `TaskLog`, then commits and pushes a branch. The worker is the only process that mutates task status to `running`/`completed`/`failed`.

- Task creation: `POST /api/tasks` → DB insert → worker picks it up on next poll.
- Live logs: `GET /api/tasks/[id]/logs/stream` → SSE route that polls `TaskLog` every 500ms.

### Where the details live

Detailed design notes are split by area so an agent only loads what it needs. **Before changing code in an area, read its notes.** Folder `CLAUDE.md` files load automatically when you work in that folder; the `docs/architecture/` files you read yourself.

| Area | Notes | Covers |
|---|---|---|
| Worker | `src/worker/CLAUDE.md` | task lifecycle, cloning & resume, push/PR guarantees, recurring tasks, team pipelines & approval gates, agent-created subtasks, follow-up token cost, interrupted-session resume |
| AI providers | `src/lib/providers/CLAUDE.md` | provider types, "disabled means never used", CLI sign-in, auth-failure hand-off, Codex rules, smart provider / model & effort pickers, usage caps, live "Guide the agent" messages, adding a provider |
| Workload plugins | `src/plugins/CLAUDE.md` | manifests, validation, worker capabilities, downloadable components, agent tool requests, adding a plugin |
| LLM gateway | `src/lib/llm-gateway/CLAUDE.md` | OpenAI/Anthropic-compatible endpoint, CLI tool emulation, usage, pause |
| MCP server | `src/lib/mcp/CLAUDE.md` | `/api/mcp` tools, access levels, `planTaskEdit()`, OAuth |
| Authentication | `src/lib/auth/CLAUDE.md` | optional sign-in, sessions, passkeys, the public-path allow-list |
| Slack | `src/integrations/CLAUDE.md` | Slack on the platform assistant: threads ↔ conversations, Approve/Reject buttons, Slack user → account, task notifications |
| Public website | `site/CLAUDE.md` | static site build, docs, changelog page, screenshots |
| Observability | `docs/architecture/observability.md` | OTel destinations, hot reload, GenAI spans/metrics, prompts, evaluations, naming |
| Storage & Files | `docs/architecture/storage-and-files.md` | S3 connections, uploads, task deletion cleanup, Files layout, last accessed, Library |
| Saved repositories | `docs/architecture/repo-defaults.md` | per-repo task/git/team defaults, concurrency limits, repo memory (lessons from reviews), user output preferences, rule suggestions (repeated review feedback → permanent rules), suggested tasks (agent proposals; the per-repo scans, default connectors and rules were removed), repo Q&A |
| Agent environment | `docs/architecture/agent-environment.md` | external CLI tool access, external MCP servers, connectors (Gmail/Calendar/Drive/Notion), secrets vault (design: `docs/design/secrets-vault.md`), Skills Library |
| Agents | `docs/architecture/agents.md` | goal-driven agents that own tasks: wake rules (cron, event triggers, wake now), the one-shot cycle (triage on the fast model → one read-only planning run → tasks/proposals), memory (pinned facts + capped, expiring learned notes the agent saves and corrects itself, or approved on the Memory tab with `requireMemoryApproval`), learning from feedback (review feedback in the cycle summary, weekly self-review: instruction edits approved in the Inbox, note changes applied unless they loosen a rule, instruction versions), hard budgets, REST/MCP |
| Inbox | `docs/architecture/inbox.md` | the Inbox (approvals, tool requests, rule approvals, flagged runs — `.needs-attention.json`, kept out of Done until dealt with; finished tasks stay in In Review; an extension point for questions), what waits on an agent's page instead (proposals, memory notes), decisions through the existing actions, list ⇄ split view, the derived agent status (Working / Idle / Needs you / Blocked) |
| Approval rules | `docs/architecture/approval-rules.md` | global / per-agent rules for risky actions (protected-branch pushes, public posts, external messages, cost over $X, stored secrets), the conversion of the removed repository rules, which rule wins, the worker's gates, grants and push-only resumes, the audit log, REST/MCP |
| Review-only tickets | `docs/architecture/review-only.md` | tickets that never run |
| Email | `docs/architecture/email.md` | SMTP/SES transport and every outgoing email |
| Platform assistant | `docs/architecture/assistant.md` | `/api/assistant` tool-calling chat, the `/chat` page, chat file attachments, bulk task fan-out, confirmation of bulk/destructive actions, conversation history, assistant-mode webhooks (non-interactive runs, auto-approval guardrails) |

When you change behaviour an area's notes describe, update those notes in the same change — not this file. Keep this file to what applies everywhere.

### Rules that apply everywhere

- **Shared mutations go in `src/lib/task-actions.ts`** (used by the UI routes, `/api/v1`, MCP and Slack alike), not inline in a route.
- **A new route that authenticates some other way than the session cookie must be added to `isPublicPath()`** (`src/lib/auth/policy.ts`); everything else is protected automatically when sign-in is required.
- **A disabled provider (`isEnabled: false`) is never used by anything** — not for tasks, helpers, health probes or Slack. See `src/lib/providers/CLAUDE.md`.
- **Task rows are deleted only by `deleteTaskRows()`** (`src/lib/task-delete-store.ts`), which keeps the agent's record of them. **A new task-delete path must release the task's resources** (`resourcesOfTasks()` before, `releaseTaskResources*()` after) — see `docs/architecture/storage-and-files.md`.
- **Every `claude` spawn sets our `CLAUDE_CODE_ENTRYPOINT`** (`claudeEntrypointEnv()`, guarded by a test), and **every `codex` spawn goes through `src/lib/providers/codex-exec.ts`**.
- **Credentials never reach the agent** — not in the workspace, the prompt or the logs.
- **Never pass `process.env` to a child that runs an agent, a repo's code or an installer** — use `agentBaseEnv()`, and start it with `spawnAgent()` or `sandboxCommand()` (`src/lib/agent-sandbox-runtime.ts`), which keep it out of the app's data. Both are guarded by a test. See `docs/architecture/agent-environment.md`.
- **Tests only open a throwaway database.** Call `createTempDatabase()` first and load anything that imports `src/lib/db.ts` with `await import()`; a static import opens the database too early, and the client then refuses every call (`src/lib/test-db-guard.ts`).
- **Docs prose lives in `src/lib/docs-content/*`** (rendered in-app at `/docs`, on the public site and by MCP `get_docs`); edit text there, not in page components. MCP tools document themselves from `MCP_TOOLS`.
- **Telemetry naming:** current OTel semantic conventions, app-specific attributes prefixed `ctm.`; no deprecated aliases. Each unit of model work carries `gen_ai.usage.*` on exactly one span.
- **Pure logic in its own unit-tested module**, I/O in a `*-runtime.ts` / `*-store.ts` beside it — the pattern throughout `src/lib/`. New test files must be added to the `test` script in `package.json`.

### Branches & releases

`main` is protected by the "Protect main" ruleset: no force-pushes or deletion, and changes land only through pull requests (work on `develop`, open a PR to `main`). Every push to `main` builds the multi-arch image (`images.yml`: amd64 and arm64 on native runners, joined into `latest` + `sha-<sha>`). `docker-compose.yml` runs that image (`${AI_TASK_MANAGER_TAG:-latest}`; `--build` builds from source instead); the public site's copy (`releaseCompose()` in `scripts/site/build.tsx`, what the installer downloads) is the same file minus `build:`, so the GHCR package must stay public. `charts/ai-task-manager` is the generic Helm chart; cluster-specific values don't belong in this repo.

### Prompt construction (`src/lib/prompt-builder.ts`)

`buildPrompt()` assembles the system prompt + task metadata. The task's `context` field is the right place for per-task instructions that shouldn't live in the repo's `CLAUDE.md`. On retry (`retryCount > 0`), a resume section is added telling the agent to continue from existing work. Each repo's `CLAUDE.md` is pasted into the prompt for non-CLI providers only: the Claude CLI loads it itself (and the nested ones) as the agent works in the repo, so CLI runs get a one-line pointer instead of a second copy.

### Database

SQLite at `prisma/dev.db`. Schema: `Task` (with self-referential relation for recurring templates), `TaskRepo`, `TaskLog`, `TaskMessage`, `Setting`, `Team`/`TeamMember`, `ApiKey`, `McpToken`, `OAuthClient`/`OAuthAuthCode`, `McpServer`, `LlmGatewayUsage`, `StorageConnection`, `WorkerHeartbeat`, `LibraryFile`, `Skill`/`SkillRepo`/`SkillVersion`/`SkillFile` (built-in skills such as Voice keep versions; `SkillFile` = files attached to a skill), `VoiceSuggestion` (writing rules proposed for the Voice skill — see `docs/architecture/agent-environment.md`), `User`/`Passkey`/`Session`/`SignInEvent`/`AuthChallenge`, `AuthProvider`/`UserIdentity` (Google/GitHub/OIDC sign-in), `UserSshKey` (per-account SSH keys), `Connector` (connected Google/Notion accounts, encrypted tokens), `AssistantConversation`/`AssistantAction`/`AssistantAttachment` (platform assistant), `AssistantTurn`/`AssistantTurnEvent` (background chat turns and their recorded events, for reattaching), `SlackThread`/`SlackTaskWatch` (Slack threads on the assistant), `Memory` (repo memory lessons, scope `repo`, and user output preferences, scope `user` — see `docs/architecture/repo-defaults.md`), `FeedbackSignal`/`RuleSuggestion` (rule suggestions from repeated review feedback, same notes), `TaskProposal` (suggested tasks agents propose; `ProposalRevision` = a rewrite the user asked for; `SuggestionScan` is history of the removed per-repo scans, same notes), `Agent`/`AgentCycle`/`AgentMemoryNote` (goal-driven agents, their wakes and their memory — pinned facts and capped, expiring learned notes; `AgentFeedback`/`AgentReview`/`AgentSuggestion`/`AgentInstructionVersion` for learning from the user's feedback, the weekly self-review and instruction versions; `AgentTaskRecord` keeps the usage and outcome of an agent's deleted tasks; `Task.agentId` marks an agent's tasks — see `docs/architecture/agents.md`), `ApprovalRule`/`ApprovalRequest` (approval rules and the requests/decisions audit log — see `docs/architecture/approval-rules.md`), `VaultSecret`/`VaultGrant`/`VaultAccess` (secrets vault: envelope-encrypted secrets, per-task/agent grants, access log — see `docs/architecture/agent-environment.md`), `RecentPin` (per-user pins for `list_recent` and the REST API; `userKey` = user id or `"local"`), `InboxRead` (per-user Inbox read marks, same `userKey` — see `docs/architecture/inbox.md`), `RunFlag` (a run flagged its result for the user; `Task.flagLevel` mirrors an open one — same notes, "Flagged runs"). Prisma client is generated into `src/generated/prisma/` — run `db:generate` after any schema change.

Settings are stored as key/value rows: `provider_mode`, `anthropic_api_key`, `anthropic_base_url`, `anthropic_model`.

### UI conventions

**Page width.** Every page uses the full width available to it: top-level pages wrap their content in `w-full` (usually `w-full flex flex-col gap-4`/`gap-6`), never a `max-w-*` cap, so switching between nav items never makes the content jump narrower or wider. The root layout's `<main>` only adds padding. When adding a page, copy the wrapper from an existing one (e.g. `src/app/webhooks/page.tsx`, `src/app/repositories/RepositoriesClient.tsx`). Content inside the page fills it too: no `max-w-*` or `ch` cap on running text, lists, tables, the chat column or docs prose. Only individual form fields, dialogs, centred empty-state text, slide previews and chat bubbles (85%, so they read as a conversation) may be narrower. The only exceptions are focused single-purpose screens (`/oauth/authorize`) and the sign-in pages. Pages under `/settings` and `/docs` get the wrapper from their layout and must not add their own.

**App shell (Calm Duet).** The root layout wraps every signed-in page in `AppShell` (`src/components/shell/*`): one nav bar, the dark icon rail (`IconRail`: Search, Task board (or Task list when the board is off), Inbox, Assistant, Agents, pending suggestions, Files, Skills, …, a "More" menu for the remaining pages, New task, and the "You" menu — account items and Sign in/out only when sign-in is required, Provider health with a warning dot, Docs, Help, Settings — rendered by `YouMenu` from `youMenuEntries()` in `src/lib/you-menu.ts`; below 900px the rail is a drawer with labels; don't add a second nav bar) and a page header (menu button, page icon and title only), in a light or dark theme (`ThemeProvider`, next-themes: `.dark` on `<html>`, chosen in Settings → General → Appearance). Colours, radii and status colours are tokens in `src/app/globals.css` (`--duet-*`, each with a `.dark` value, exposed as Tailwind colours such as `bg-side`, `text-status-ok`, `bg-status-needs-bg`); use them, not hex values or the old dark-tuned `-400` accents (globals.css darkens those for contrast in the light theme only; a dark island opts out with `.surface-dark`); a new page must look right in both themes. Status in the shell is a coloured word plus a dot (`StatusWord`); only Kanban cards and tables keep filled badges. A new top-level page gets its header title and icon from `pageMetaFor()` and its highlighted nav item from `activeNavKey()` in `src/lib/shell.ts`, and its jump entry from `buildPaletteItems()` (the ⌘K palette). The rail's data comes from `loadShellData()` (`src/lib/shell-store.ts`, also `GET /api/shell`, which the shell polls); `ShellData.agents` comes from `loadShellAgents()` (`src/lib/agents-store.ts`, the rail's Agents badge; the list itself is the `/agents` page). The home page (`/`) is the assistant chat (`/chat`) unless Settings → General picks another page (`resolveHomePage()` in `src/lib/tasks-home.ts`). `list_recent` and its pins share one service layer, `src/lib/recent-store.ts` (`/api/recent/*`, `/api/v1/recent*`, MCP `list_recent`/`pin_item`/`unpin_item`); pins are stored per user in `RecentPin`, not localStorage — only true per-browser preferences (the Inbox view) stay in localStorage. The signed-in app is a fixed frame (`html.app-frame`, `shellFrame()` in `src/lib/shell.ts`): html/body are exactly the viewport and don't scroll, the rail is full height, and only the content column scrolls (page header sticky inside it, footer after the page). Don't size pages with `100vh`/`100dvh` calcs; a page that should fill the area under the header instead of scrolling (the chat) is listed in `fillsViewport()` and uses `flex-1 min-h-0`.

**Phones and tablets.** `touch:` (a custom variant in `src/app/globals.css`) means "narrower than 768px, or the main pointer is a finger". Use it to enlarge tap targets (about 40–44px) without changing the desktop layout; it beats plain, `sm:` and `md:` utilities. The shared `Button`, `Input`, `Select`, `Switch`, `Dialog` and dropdown components already apply it, and globals.css gives form fields 16px text there (smaller text makes iOS zoom in), so only a raw `<button>` or `<a>` needs its own size. Don't hide an action behind hover, right-click or double-click alone: give touch a visible button (`useIsTouch()`). Build menus with the shared `DropdownMenu` (it stays on screen, closes on an outside tap, and opens sub menus below their trigger on a phone), and wrap a horizontally scrolling tab strip with `useActiveTabInView()`.

**Task detail page** (`src/app/tasks/[id]/page.tsx`). Metadata lives in the right-hand sidebar cards; the main column is status banners, then one tabbed panel (`TaskDetailTabs`) — Result, Deliverables, Approvals, Tool request, Team, Activity, Prompt, Terminal, plus Instances/Advanced options for recurring templates — with only the tabs that have content. Every panel stays mounted (inactive ones are `hidden`), so the live log stream and terminal history survive switching; the selected tab is mirrored in the URL hash (`/tasks/<id>#activity`). The default tab is chosen server-side from the task's state (a pending decision first, then Activity while running/after a failure, Result once done, else Prompt). The message composer sits below the panel, outside the tabs. Add new main-column content as a tab (or a `PanelSection` inside one), not as another card.

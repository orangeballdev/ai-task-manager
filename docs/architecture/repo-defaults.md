# Saved repositories: defaults, limits and Q&A

Read this before changing the code it describes; the root `CLAUDE.md` indexes every topic.

## Per-repo task defaults

Per-repo task defaults: a repo saved on the Repositories page can carry defaults for everything in the new-task form's "Advanced Options" (priority, effort, budgets, provider/model, labels, follow-up validation task) plus a default context. Stored as JSON in the `saved_repo_presets` Setting row — see `src/lib/repos.ts`. Saved repos are managed through one service layer, `src/lib/repo-service.ts` (validation, 409 on a repo already saved — matched by `normalizeScope()`, so SSH vs HTTPS counts — 404 for an unknown one, "omitted = unchanged, `null` = clear" updates), shared by the UI's `/api/repos`, the public `GET`/`POST`/`PATCH`/`DELETE /api/v1/repos` and the MCP `list_repositories`/`add_repository`/`update_repository`/`remove_repository` tools; field descriptions for the REST docs and MCP schemas are in `src/lib/repo-fields.ts`. They're applied in two places: the new-task form prefills them when a repo is picked, and `POST /api/tasks` fills in any field the caller omitted via `resolveRepoDefaults()` (so webhooks/email/Slack inherit them too). A value the caller passes explicitly — including `null`, which the form sends for options the user deliberately cleared — always beats the repo default.

## Per-repo git defaults

Per-repo git defaults: the same blob can hold `defaultBranch` (clone/base branch) and `defaultGitMode` (`branch`/`target`/`main`/`pr` — the "After task completes" choice) plus `defaultTargetBranch` for `target`. The branch is per repo (`resolveRepoBranches()` fills each repo the caller sent without a branch); the mode is task-level (first repo with one wins, together with its target branch) and only applies when the caller set none of `pushToMain`/`createPR`/`targetBranch`. `POST /api/tasks`, `POST /api/v1/tasks`, webhooks and inbound email all apply them; the new-task form prefills them when a repo is picked, but never overrides an "After task completes" option the user already chose.

## Per-repo default team

Per-repo default team: the same blob can hold `defaultTeamId`, set on the Repositories page ("Run tasks with a team by default"). When a task names no team (`teamId` omitted), `POST /api/tasks`, `POST /api/v1/tasks`/MCP `create_task`, webhooks and inbound email give it the first of its repos' default team; an explicit `teamId: null` (the new-task form sends it when the user switched "Use a team" off) opts out. A team deleted after being saved as a default is dropped via `existingTeamId()` (`src/lib/teams.ts`), so the task runs as a single agent instead of failing. The new-task form switches "Use a team" on with the repo's team when the repo is picked, unless the user already touched the team toggle.

## Per-repo concurrency limits

Per-repo concurrency limits: a saved repo can also set `maxConcurrentTasks` (absent = unlimited), stored in the same `saved_repo_presets` blob. Unlike the `default*` fields it is *not* copied onto tasks — the worker enforces it at pick-up time on every poll, so changing it takes effect for already-queued tasks. See `src/lib/repo-concurrency.ts`: repos are matched by normalized scope (the SSH and HTTPS URLs of one repo share a limit), a task needs a free slot on *every* repo it touches, and a task held back by a full repo is skipped rather than blocking the tasks queued behind it. A task parked in `awaiting_approval` (team stage gate or tool request) doesn't occupy a slot (`PARKED_TASK_STATUSES`). The global `concurrent_tasks` setting still caps the total.

## Repo Q&A

Repo Q&A ("Ask" on the Repositories page): `/repositories/chat?url=…` loads a snapshot of the repo once via `POST /api/tasks/git-context` (shallow clone → tree + README + manifests + top-scoring source files), caches it in `sessionStorage`, then replays it with each turn to `POST /api/repos/chat`. Read-only — see `src/lib/repo-chat.ts`; it never proposes or creates a task, and runs the CLI provider with `--tools ""`.

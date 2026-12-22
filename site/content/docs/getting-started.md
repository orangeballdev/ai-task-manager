---
title: Getting started
description: Install AI Task Manager with Docker, connect a subscription, and run your first task.
---

# Getting started

AI Task Manager is a self-hosted task queue for AI agents. You describe a task, and a background worker runs an agent (Claude Code, Codex, or an API model) on it. For coding work it clones the repo, commits the result, pushes a branch and can open a pull request. Other kinds of work, such as design mockups, research and writing, or video editing, are [workload plugins](/docs/workloads) you can turn on. You review the logs and the results on a kanban board.

It runs on the subscriptions you already have. Connect your Claude Pro/Max or ChatGPT login and the agents use it, with no API key needed. The same logins can also serve an [OpenAI- and Anthropic-compatible API](/docs/api-proxy) for your other tools.

![The task board](/screenshots/board.png)

## Install with Docker

You need Docker with the Compose plugin, and Docker running. Then:

```bash
curl -fsSL https://aitaskmanager.orangeball.dev/install.sh | sh
```

The installer creates an `ai-task-manager` folder, downloads a [docker-compose.yml](/docker-compose.yml) into it, pulls the prebuilt image and starts the app on http://localhost:3000. If the image can't be pulled, it clones the repo and builds it instead. Run it again to update; your data is kept. [Read the script](/install.sh) before running it if you prefer.

The installer doesn't ask any questions. Coding, general and design tasks work straight away. Optional plugins such as **video editing** are turned on in the app under Settings → Plugins, where you also download the tools they need (FFmpeg, speech-to-text, motion graphics). You only download those when you need them, so the install stays small.

Settings for the installer go on the `sh` side of the pipe:

| Variable | What it does |
| --- | --- |
| `AI_TASK_MANAGER_PORT=8080` | Serve the app on another port. |
| `AI_TASK_MANAGER_PLUGINS=video` | Start with the video plugin turned on (download its tools in Settings → Plugins). The installer saves it to `.env` under the same name. |

For example `curl -fsSL …/install.sh | AI_TASK_MANAGER_PLUGINS=video sh`. You can turn plugins on or off at any time in Settings → Plugins; see [Workload plugins](/docs/workloads).

Or do the same by hand:

```bash
mkdir ai-task-manager && cd ai-task-manager
curl -fsSLO https://aitaskmanager.orangeball.dev/docker-compose.yml
docker compose up -d
```

Either way, Compose runs the database migrations and starts three containers:

| Container | What it does |
| --- | --- |
| `app` | Web UI and API on http://localhost:3000 |
| `worker` | Picks up tasks, runs the agents and downloads plugin tools you ask for in Settings → Plugins |
| `integrations` | Slack bot and inbound email (idles if you don't set them up) |

The database, the cloned workspaces and the CLI logins live in Docker volumes, so they survive restarts and updates. `docker compose logs -f worker` follows the agents' output, and `docker compose down` stops everything (add `-v` to delete the data too).

For private repos over SSH, add your key in the app: **Settings → Account → SSH keys** can generate one (copy its public key to GitHub, GitLab or Bitbucket) or import an existing one. Tasks clone and push with the keys of the account that created them; the SSH keys of the machine running Docker are never used. If you use HTTPS remotes, add a Git token in **Settings → Git**.

The compose file runs the `latest` image. To update, run the installer again, or run `docker compose pull && docker compose up -d --remove-orphans` (`--remove-orphans` stops containers a newer compose file no longer has). To pin one build (or roll back), set `AI_TASK_MANAGER_TAG`, e.g. `AI_TASK_MANAGER_TAG=sha-c998d37 docker compose up -d`.

The prebuilt image runs natively on x86-64 and ARM (including Apple Silicon). A clone of the repo runs the same image with `docker compose up -d`; add `--build` to build it from source instead:

```bash
git clone https://github.com/orangeballdev/ai-task-manager.git
cd ai-task-manager
docker compose up --build -d
```

## First steps

1. **Connect an AI provider.** Open **Settings → AI providers** and add a connection. For a Claude subscription, click **Sign in with Claude**, open the link, log in and paste the code back. For ChatGPT, paste your Codex `auth.json`. API keys work too. See [Connections](/docs/connections).
2. **Set up Git.** In **Settings → Git**, pick GitHub, GitLab or Bitbucket and set the commit name and email. Add an access token if you want pull requests opened for you. For private repos over SSH, add your key in **Settings → Account → SSH keys**.
3. **Save a repo.** On **Repositories**, add the repo URL and its default branch. You can also give it defaults: git mode, model, team and a concurrency limit.
4. **Create a task.** Click **New Task**. If more than the built-in workloads are on, pick what kind of work it is first (Coding, General, Design, Video); the form then shows only that workload's options. For coding, pick the repo, describe the work, and choose what happens afterwards (new branch, pull request, push to a branch). The worker picks it up within about five seconds. Open the task to watch the live log, or send the agent a message while it works.
5. **Review.** Finished tasks move to **In Review**. Look at the diff or the PR, then **Approve** it, or **Request changes** to send the agent back with your feedback.

> Put repo-specific guidance for the agent in a `CLAUDE.md` at the root of the repo. The agent reads it on every run.

## Turn on sign-in before exposing it

Out of the box the web UI has no login. That's fine on your own machine or a private network. Before you put it on the internet:

```bash
docker compose exec app npx tsx scripts/reset-password.ts you@example.com 'a-strong-password'
```

Sign in at `/login`, then switch on **Settings → Security → Require sign-in**. You can add a passkey in **Settings → Account**, and let people sign in with Google, GitHub or any OpenID Connect provider (Okta, Microsoft Entra ID, Keycloak, …) from **Settings → Security → Sign-in providers**: register the redirect URI the form shows with the provider. Behind a reverse proxy, forward `Host`, `X-Forwarded-Proto` and `X-Forwarded-For`, and allow request bodies of at least 10 MB (nginx: `client_max_body_size 16m;`) so file uploads go through at full speed. Passkeys need HTTPS.

## Running without Docker

You need Node.js 20+, Git, and the `claude` and/or `codex` CLI on your `PATH`.

```bash
git clone https://github.com/orangeballdev/ai-task-manager.git
cd ai-task-manager
npm install
cp .env.example .env
npm run db:migrate
npm run dev        # web app, worker and integrations together
```

The worker must be running for tasks to execute, so use `npm run dev` rather than `next dev` on its own.

## Where to next

- [Connections](/docs/connections): subscriptions, API keys, smart picking and usage caps
- [Teams](/docs/teams): run a task through Planner → Coder → Tester → Reviewer
- [Workload plugins](/docs/workloads): design, video and general tasks, and how to turn plugins on or off
- [Storage connections](/docs/storage): read inputs from and write outputs to S3 or an S3-compatible bucket
- [Files](/docs/files): task outputs and their versions, agent tools, viewing files, and cleaning up
- [Design workflow](/docs/design-workflow) and [Video workflow](/docs/video-workflow)
- [API proxy](/docs/api-proxy): use your subscription from any OpenAI or Anthropic client, and watch what it spends
- [MCP server](/docs/mcp): drive tasks from Claude Code, Cursor or VS Code

## Troubleshooting

- **Tasks stay in "pending".** The worker isn't running. In Docker, check `docker compose logs worker`. If the card says **Waiting for a worker with ffmpeg** (or similar), the task's workload needs tools this worker doesn't have; **Settings → Plugins** shows the steps to fix it.
- **"Claude CLI not found" / "Codex CLI not found".** The binary isn't on the worker's `PATH`. Set `CLAUDE_PATH` / `CODEX_PATH`. The Docker image includes both.
- **A login expired.** **Settings → AI providers** shows a **Sign in** button on the affected connection, and **Settings → Provider Health** (also in the **You** menu at the bottom of the navigation bar) shows each provider's status.
- **Push fails with "Permission denied (publickey)".** The task's account has no SSH key with access to the repo. Add one in **Settings → Account → SSH keys**. Tasks from email or MCP, and from Slack while sign-in is off, use the shared key in **Settings → Git**.
- **No pull request was opened.** Add a GitHub token in **Settings → Git**. The task log says why.

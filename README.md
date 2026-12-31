# AI Task Manager

**Website & docs: [aitaskmanager.orangeball.dev](https://aitaskmanager.orangeball.dev/)**

A self-hosted task queue that runs autonomous AI agents for you. You describe a task, and a background worker runs an AI agent (Claude Code, Codex, or an API model) and delivers the result: a pull request against your Git repository, a design mockup, an edited video, or just an answer. You then review the result, logs included, from a kanban board.

Agents are organised into **workload plugins**: Coding and General are always on; Design (HTML mockups/prototypes) is on by default; Video editing is opt-in: download the tools it needs (FFmpeg, and optionally speech-to-text and motion graphics) and turn it on in **Settings → Plugins**.

## Features

- **Coding agents on your repos.** The worker clones your repos, runs the agent, commits, pushes a branch and can open a PR.
- **More than coding.** General research/writing, app/UI design mockups and video editing (cuts, NLE timelines, subtitles, motion graphics) are built-in workload plugins. See [Workload plugins](#workload-plugins) below.
- **Use your existing subscription.** Runs the `claude` or `codex` CLI with your own login, so no API key is needed. Anthropic and OpenAI API keys work too.
- **Remote storage.** Connect an S3 (or S3-compatible) bucket so tasks can read inputs and write outputs straight to your own storage, useful for anything producing large files, like video.
- **Kanban board and live logs.** Watch agent output stream in real time, message a running agent, approve the result or request changes, file by file for tasks with multiple deliverables.
- **Scheduling.** Run a task once at a set time, or on a cron schedule (e.g. `0 9 * * 1` for every Monday at 9am).
- **Teams.** Chain several agents (e.g. Planner → Coder → Reviewer), with optional approval gates between them.
- **Triggers from anywhere.** Webhooks, a REST API (`/api/v1`), an MCP server for Claude Code/Cursor/VS Code, Slack and inbound email.
- **Pull request reviews.** Point a GitHub, GitLab or Bitbucket (Cloud or Data Center) webhook at a "Pull request review" webhook and every new or updated PR gets reviewed, with the review posted back as a PR comment. See [Pull request reviews](#pull-request-reviews).
- **Sign-in.** Optional login with email and password, passkeys, Google, GitHub or any OpenID Connect provider.
- **Per-repo defaults.** Set the branch, git mode, model, team and concurrency limit for each saved repo.
- **Docs.** Guides and the API, MCP and LLM-gateway reference are on the [website](https://aitaskmanager.orangeball.dev/docs/), and in the app at `/docs`.

---

## Quick start (Docker, recommended)

This is the easiest way to run it. You only need **Docker** with the Compose plugin. One command downloads the compose file and starts the prebuilt image:

```bash
curl -fsSL https://aitaskmanager.orangeball.dev/install.sh | sh
```

It installs into `./ai-task-manager`, falls back to building from source if the image can't be pulled, and updates in place when you run it again. Or run it from a clone, which uses the same prebuilt image ([`ghcr.io/orangeballdev/ai-task-manager`](https://github.com/orangeballdev/ai-task-manager/pkgs/container/ai-task-manager), amd64 and arm64):

```bash
git clone https://github.com/orangeballdev/ai-task-manager.git
cd ai-task-manager
docker compose up -d               # or: docker compose up --build -d to build from source
```

Compose runs the database migrations, then starts three containers:

| Container | What it does |
|-----------|--------------|
| `app` | Web UI and API on http://localhost:3000 |
| `worker` | Picks up tasks and runs the agents |
| `integrations` | Slack bot and email (idles harmlessly if you don't set them up) |

The database, cloned workspaces and the Claude login are kept in Docker volumes, so they survive restarts and rebuilds. Every service runs the same image; tools for optional plugins are downloaded from **Settings → Plugins** into the data volume. See [Workload plugins](#workload-plugins).

Then open **http://localhost:3000** and continue with [Getting started](#getting-started) below.

### Private repos over SSH

SSH keys are managed in the app, per account: open **Settings → Account → SSH keys** and either **Generate a key** (an ed25519 key made on the server) or **Import an existing key** (OpenSSH or PEM, without a passphrase). Copy the key's public half into GitHub, GitLab or Bitbucket, as a deploy key on one repository or under your account's SSH keys.

Tasks clone and push with the keys of the account that created them. That includes tasks from webhooks and API keys you created, and the subtasks, recurring runs and follow-ups of your tasks. The worker never uses the SSH keys of the machine running Docker: nothing is mounted from `~/.ssh`, and git is told to offer only the account's keys, never `~/.ssh/id_*` or an SSH agent. Tasks with no owner (from email or MCP, or from Slack while sign-in is off) use the optional **shared SSH key** in **Settings → Git**, which is also offered after an account's own keys.

If you use HTTPS remotes instead, add a Git access token in **Settings → Git**.

> Upgrading from a version that mounted `~/.ssh`: add your key in **Settings → Account → SSH keys** (or as the shared key in **Settings → Git**) before your next private-repo task, or it will fail with "Permission denied (publickey)".

### Useful Docker commands

```bash
docker compose logs -f worker      # follow the worker's output
docker compose pull && docker compose up -d --remove-orphans   # update to the newest image
AI_TASK_MANAGER_TAG=sha-c998d37 docker compose up -d   # pin (or roll back to) one build
docker compose up --build -d       # build from this checkout instead
docker compose down                # stop (data is kept)
docker compose down -v             # stop AND delete all data
```

---

## Getting started

Once the app is running:

1. **Connect an AI provider.** Go to **Settings → AI** and add a connection:
   - **Claude CLI (subscription)**: click **Sign in with Claude**, open the link it shows, log in, then paste the code back. Works the same in Docker and locally.
   - **Codex CLI (ChatGPT)**: run `codex login` on any machine, then paste the contents of `~/.codex/auth.json` into the form.
   - **Anthropic API** / **OpenAI**: paste an API key (a custom Base URL is optional).
2. **Set up Git.** In **Settings → Git**, pick GitHub, GitLab or Bitbucket and set the commit name and email. Add an access token if you want the agent to open pull requests or you use HTTPS remotes. For private repos over SSH, add your SSH key in **Settings → Account → SSH keys** (see [Private repos over SSH](#private-repos-over-ssh)).
3. **Run the Setup Guide** (optional). Open http://localhost:3000/setup (also linked from the About dialog). It checks each step and can queue a small test task for you.
4. **Save a repo (optional but handy).** On **Repositories**, add your repo URL and its default branch. It then shows up as a one-click choice on the new-task form, and you can set per-repo defaults there.
5. **Create your first task.** Click **New Task**, pick the repo, describe what you want done, and choose what happens afterwards (new branch, open a PR, push to a branch…). The task appears on the board, and once the worker picks it up (within ~5 seconds) you can open it to watch the live log.
6. **Review.** When the agent finishes, the task moves to **In Review**. Look at the diff or PR, then **Approve** it or **Request changes** to send the agent back with feedback.

Tip: put repo-specific guidance for the agent in a `CLAUDE.md` at the root of your repo. The agent reads it automatically on every run.

### Workload plugins

A task belongs to a **workload**, which decides the form fields, the system prompt and what's allowed (Git repos, remote storage, output type). **Coding** and **General** are core and always on; **Design** (HTML wireframes/mockups/prototypes) is on by default; **Video editing** is off by default.

Turn plugins on or off in **Settings → Plugins**, which also shows whether a live worker has every tool a plugin needs. A plugin's extra tools are downloads you pick there, so you only fetch what your work needs: Video requires **FFmpeg**, and offers **Speech-to-text** (faster-whisper with a Whisper model, `small.en` by default) for subtitles and cutting by dialogue, and **Motion graphics** (HyperFrames + headless Chromium) for animated titles and videos made from scratch. The worker downloads them into `TOOLS_PATH` (`/data/tools` on the Docker volume), shows progress on the page, and tells each agent which tools it has; an agent whose task needs a missing tool tells you which one to download. On bare metal you can install them with your package manager instead (the page lists the commands).

The **Library** (Files → Agent tools → "Library") holds files agents can use on any task: models, LUTs, fonts, brand assets, reference documents. Each has a description the agent reads and can be offered to every workload or only some; agents get them by absolute path, nothing is copied per task.

### Storage connections

**Settings → Storage** connects an S3 (or S3-compatible: R2, MinIO, Backblaze B2, Wasabi, …) bucket. A task can stage specific objects or a whole prefix into its workspace before it runs, and upload `output/` to the bucket afterwards (locally, remotely, or both), which is handy for anything with large deliverables, like video. Credentials are stored in the app's database and are never sent to the agent, the prompt or the logs.

### Email

Email is off until you set it up in **Settings → Notifications → Email delivery**. It's used for task notifications, provider alerts and replies to tasks created by email. Choose one:

- **SMTP:** host, port, security (STARTTLS or TLS/SSL), username and password. Works with any mail service, e.g. Gmail or Fastmail with an app password, Resend, Postmark or Mailgun.
- **Amazon SES:** credentials either come from the server environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`) or are entered on the page.

Set a sender address your service allows, then use **Send test** to check it works. Passwords and secret keys are stored in the app's database and never shown again in the UI.

### Pull request reviews

On **Webhooks**, create a webhook and choose **Review pull requests**. Then add a webhook on the repository, pointing at its trigger URL with its secret token. Trigger URLs (`/api/webhooks/receive/<uuid>`) are generated when you save and can't be guessed; each webhook belongs to the account that created it, which is the only one that sees it and owns the tasks it creates. Webhooks from before UUID URLs keep accepting their old slug URL (with a `Deprecation: true` header) until you click **Retire old URL**:

| Host | Where | Secret | Events |
|---|---|---|---|
| GitLab | Project → Settings → Webhooks | Secret token | Merge request events |
| Bitbucket Cloud | Repository settings → Webhooks | Secret | Pull Request: Created, Updated |
| Bitbucket Data Center | Repository settings → Webhooks | Secret | Pull request: Opened, Source branch updated |
| GitHub | Repository → Settings → Webhooks (JSON) | Secret | Pull requests |

Each new pull request (and, unless you turn it off, each push of new commits to one) queues a read-only review task on the PR's source branch. When it finishes, the review is posted as a comment on the pull request using the access token in **Settings → Git**, and the task moves to Done. Comments, merges, edits that don't add commits, draft PRs and redeliveries of an already-reviewed commit are acknowledged and ignored; the webhook's event log shows why. The repo is cloned over SSH with the keys of whoever created the webhook, or over HTTPS with the token.

The token needs to be able to comment: a GitHub token with `repo`, a GitLab token with `api`, a Bitbucket Cloud repository/workspace access token with `pullrequest:write` (or `username:app-password`), or a Bitbucket Data Center HTTP access token. For Bitbucket Data Center, choose **Bitbucket** in **Settings → Git** and set its URL.

### Signing in

Out of the box the web UI has **no login**. That's fine on your own machine or a private network. **Before you expose it to the internet**, turn sign-in on:

1. Create your own account from a shell on the host:
   ```bash
   # Docker
   docker compose exec app npx tsx scripts/reset-password.ts you@example.com 'a-strong-password'
   # Local
   npx tsx scripts/reset-password.ts you@example.com 'a-strong-password'
   ```
2. Sign in at `/login` with it, set a new password when prompted, then go to **Settings → Security** and switch on **Require sign-in**.

The same command resets the password if you ever get locked out. You can also add a passkey in **Settings → Account**. Sign-ups are off by default, and every account can see and change everything (it's a single-team tool).

#### Google, GitHub and single sign-on

The same sign-in options as ObiStack: email and password, passkeys, and **Google**, **GitHub** (including GitHub Enterprise Server) or any **OpenID Connect** provider (Okta, Microsoft Entra ID, Keycloak, Auth0, Authentik, …). Add one in **Settings → Security → Sign-in providers**:

1. Choose the type and save it with the client ID and secret from the provider. OpenID Connect also needs the issuer URL, the address its `/.well-known/openid-configuration` lives under; its secret is optional (leave it blank for a public client that signs in with PKCE alone).
2. Register the **redirect URI** the form then shows (`https://<your host>/api/auth/providers/<id>/callback`) with the provider. For Google that's an OAuth client of type *Web application*; for GitHub, an OAuth App.
3. Its button appears on `/login`. Signing in matches the account with the email address the provider has verified and connects it. People can also connect providers to their account in **Settings → Account → Connected sign-ins**.

OpenID Connect sign-in works as ObiStack's does: the ID token's signature is checked against the issuer's published keys (JWKS), along with its issuer, audience, expiry and nonce, and the client secret is sent with HTTP Basic unless the issuer only accepts it in the form body. For a provider with a non-standard setup you can set the **Email claim** and **Name claim** (an exact claim name, a namespaced one such as `https://example.com/email`, or a dotted path such as `user.email`), and turn off **Require the provider to say the email address is verified** for one that never sends `email_verified` and whose addresses you trust. When the ID token has no email claim it's read from the provider's UserInfo endpoint.

A provider doesn't create accounts unless you switch on **Create accounts on first sign-in**. Use **Allowed domains** (e.g. `example.com`) to limit who can sign in through it.

Behind a reverse proxy, forward `Host`/`X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For`. Passkeys need HTTPS (or `http://localhost`), and the provider redirect URI uses the forwarded host and protocol.

---

## Running locally without Docker (for development)

### Prerequisites

- **Node.js 20+** and npm
- **Git**
- At least one agent CLI on your `PATH` if you want subscription mode:
  - [Claude Code](https://docs.claude.com/en/docs/claude-code): `npm install -g @anthropic-ai/claude-code`
  - [Codex CLI](https://developers.openai.com/codex/cli/): `npm install -g @openai/codex`
- Optional: the [GitHub CLI](https://cli.github.com/) (`gh`), if you want agents to be able to use it

### Setup

```bash
git clone git@github.com:orangeballdev/ai-task-manager.git
cd ai-task-manager
npm install                # also generates the Prisma client
cp .env.example .env       # the defaults work as-is
npm run db:migrate         # creates prisma/dev.db
npm run dev
```

`npm run dev` starts the web app (port 3000), the worker and the integrations process together. **The worker must be running for tasks to execute**, so don't start `next dev` on its own.

Open http://localhost:3000 and follow [Getting started](#getting-started).

### Environment variables

All optional. Set them in `.env` (local) or in a `.env` next to `docker-compose.yml` (Docker).

| Variable | Local default | Description |
|----------|---------------|-------------|
| `DATABASE_URL` | `file:./prisma/dev.db` | SQLite database file |
| `WORKSPACES_PATH` | `/workspaces` (`.env.example` uses `/tmp/claude-task-manager-workspaces`) | Where repos are cloned for each task |
| `ATTACHMENTS_PATH` | `./data/attachments` | Images attached to tasks. The app and worker must both be able to read it |
| `TASK_FILES_PATH` | `./data/task-files` | Deliverables workload plugins write (e.g. rendered video, design mockups). The app and worker must both be able to read/write it |
| `CLAUDE_PATH` | (unset) | Directory containing the `claude` binary, if it's not on `PATH` |
| `CODEX_PATH` | (unset) | Directory containing the `codex` binary, if it's not on `PATH` |
| `GH_PATH` | (unset) | Path to the `gh` binary, if it's not in a standard location |
| `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN` | (unset) | Slack bot tokens. Usually set in **Settings → Integrations** instead |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_REGION` | (unset) | Only for Amazon SES email with credentials from the environment (see [Email](#email)), or a storage connection set to "use the worker's environment" |
| `AI_TASK_MANAGER_PLUGINS` | (unset) | Optional workload plugins (comma-separated ids, e.g. `video`, or `none`). Sets which start enabled, but only until **Settings → Plugins** is saved once; see [Workload plugins](#workload-plugins) |
| `TOOLS_PATH` | `./data/tools` | Where the worker keeps plugin tools downloaded from **Settings → Plugins** (FFmpeg, speech-to-text, …). Put it on persistent storage |
| `AI_TASK_MANAGER_DEPLOYMENT` | (unset) | `compose`, `helm` or unset (bare metal). Only changes which enable-the-video-plugin instructions **Settings → Plugins** shows |
| `AI_TASK_MANAGER_KEEP_GIT_ENV` | (unset) | By default the app and worker strip git-related variables inherited from the host (every `GIT_*` variable, `SSH_ASKPASS`, git's editor/pager variables) before running git commands. Set to `1`/`true`/`yes`/`on` to keep them instead, e.g. when your deployment relies on `GIT_CONFIG_*`, `GIT_SSL_CAINFO` or a proxy set through git env vars. Set it on the app **and** the worker. Unset, empty or any other value keeps the stripping. Config only, there is no setting in the UI |
| `AI_TASK_MANAGER_AGENT_ISOLATION` | `auto` | Keeps agents, and everything they run, out of the database, the app's files and other tasks' workspaces (Linux 5.19 or later, with `python3`). `auto`: where that isn't available, tasks run without it and their log says so. `required`: they don't start. `off`: never isolate. Set this and the next two on the app **and** the worker |
| `AI_TASK_MANAGER_AGENT_BLOCKED_PORTS` | the usual database ports | TCP ports agents can't connect to, on any host (Linux 6.7 or later). A comma-separated list replaces the default; `none` blocks nothing |
| `AI_TASK_MANAGER_AGENT_ENV` | (unset) | Extra environment variables to pass on to agents, e.g. `MY_TOKEN, ACME_*`. By default they only get the ones they need to run |

Docker Compose already sets the paths to its volumes (`/data/dev.db`, `/workspaces`, `/data/attachments`), so you normally don't need a `.env` there.

### Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Web app + worker + integrations (development) |
| `npm run build` / `npm start` | Production build / start web app + worker |
| `npm run worker` | Worker only |
| `npm run integrations` | Slack/email integrations only |
| `npm test` | Unit tests |
| `npm run lint` | ESLint |
| `npx tsc --noEmit` | Type check |
| `npm run db:migrate` | Apply/create Prisma migrations (after schema changes) |
| `npm run db:generate` | Regenerate the Prisma client |
| `npm run db:sandbox` | Create the sandbox database `data/sandbox.db`: your running Docker Compose deployment's data, or blank if there is none (see below) |
| `npm run db:sandbox:blank` | Create a blank sandbox database, even if a deployment is running |
| `npm run dev:sandbox` / `npm run worker:sandbox` | Web app (port 3001) / worker against the sandbox database |
| `npm run db:migrate:sandbox` | `db:migrate` against the sandbox database |

#### Trying a change in a sandbox

If you self-host with Docker Compose, `npm run db:sandbox` copies the deployment's database into `data/sandbox.db` and applies your checkout's migrations to it. Your deployment is only read, never changed. Then `npm run dev:sandbox` runs the web app on port 3001 next to it, rebuilding as you edit. In the sandbox, queued tasks are marked killed and recurring tasks unscheduled so a local worker can't re-run them, and OpenTelemetry export and required sign-in are turned off. Claude and Codex subscription logins are not copied (their tokens rotate on use, so sharing one would sign the deployment out): sign in again from Settings → AI, and each connection keeps its login under `data/sandbox-logins/`. Other credentials come along, though, so a task you run with `npm run worker:sandbox` really pushes and uses your API keys. Run `db:sandbox` again to start over. Set `SANDBOX_CONTAINER` to pick the container. To start from nothing instead, use `npm run db:sandbox:blank`.

---

## How it works

Two processes share one SQLite database:

```
┌─────────────────────────────────┐     ┌──────────────────────────────────┐
│         Next.js app             │     │             Worker               │
│  (dashboard + REST/MCP API)     │     │  (polls the DB every 5s)         │
│                                 │     │                                  │
│  • Create / review tasks        │     │  • Clones repos                  │
│  • Live logs (SSE)              │◄───►│  • Runs the AI agent             │
│  • Webhooks, API keys, MCP      │ DB  │  • Commits, pushes, opens PRs    │
│  • Settings & setup guide       │     │  • Cron schedules & retries      │
└─────────────────────────────────┘     └──────────────────────────────────┘
```

**Task lifecycle:** `pending` → `running` → `completed` | `failed` | `paused` (rate-limited, retries automatically) | `awaiting_approval` (a team stage is waiting on you).

If a subscription hits its usage limit, the task pauses and resumes later, or moves to another enabled provider if you have one. Retries reuse the existing workspace, so the agent continues where it left off.

For a deeper tour of the codebase, see [CLAUDE.md](CLAUDE.md).

---

## Other deployment options

- **Kubernetes:** a Helm chart is in [charts/ai-task-manager](charts/ai-task-manager/README.md); `--set plugins=video` turns the video plugin on for a fresh install and gives the worker more CPU/memory.
- **Auto-update** (single self-hosted box): `scripts/deploy-on-main-update.sh` fast-forwards the clone to `origin/main` (for compose file changes), pulls the newest image and restarts only the containers whose image changed. Run it from a dedicated deploy clone with a systemd timer or cron job every few minutes; a new image is picked up once `images.yml` has published it.

---

## Troubleshooting

- **Tasks stay in "pending".** The worker isn't running. Locally, use `npm run dev` (not `next dev`). In Docker, check `docker compose logs worker`.
- **"Claude CLI not found" / "Codex CLI not found".** The binary isn't on the worker's `PATH`. Set `CLAUDE_PATH` / `CODEX_PATH`. The Docker image already includes both.
- **Claude login expired.** **Settings → AI** shows a **Sign in** button on the affected connection. The health indicator in the nav shows the status of each provider.
- **Clone or push fails with "Permission denied (publickey)".** The task's account has no SSH key with access to the repo. Add one in **Settings → Account → SSH keys** and put its public key on the repo (or your Git account). Tasks from email or MCP (and from Slack while sign-in is off) have no account and use the shared key in **Settings → Git**.
- **The PR wasn't created.** Add a GitHub token in **Settings → Git**. The task's log says why.

---

## Contributing

1. Create a feature branch.
2. Follow [Running locally](#running-locally-without-docker-for-development).
3. Run `npm run lint`, `npx tsc --noEmit` and `npm test` before opening a PR.
4. Open a pull request describing what changed and why.

## License

[MIT](LICENSE) © 2026 [orangeball.dev](https://orangeball.dev)

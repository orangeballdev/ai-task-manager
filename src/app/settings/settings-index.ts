// Static, searchable index of every setting exposed under /settings.
//
// Each entry maps a human-facing setting to the sub-page it lives on plus an
// optional anchor id (matching an `id` on the setting's CardTitle) so search
// results can deep-link and scroll straight to it. Keep this in sync when
// adding or removing settings on the pages below.

import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";

export interface SettingsIndexEntry {
  /** The setting's display title (matches the card heading on the page). */
  title: string;
  /** The settings sub-page href, e.g. "/settings/general". */
  href: string;
  /** Human-readable section label for grouping/badges. */
  section: string;
  /** Optional element id on the page to scroll to (CardTitle id). */
  anchor?: string;
  /** Short description shown under the title in results. */
  description: string;
  /** Extra search terms/synonyms that aren't in the title or description. */
  keywords?: string[];
}

export const SETTINGS_INDEX: SettingsIndexEntry[] = [
  // ---- Rules & Permissions ----
  {
    title: "Global Approval Rules",
    href: "/settings/approvals",
    section: "Rules & Permissions",
    anchor: "global-approval-rules",
    description: "Make risky actions wait for your approval: pushing to protected branches, posting publicly, external messages, tasks over a cost, using secrets.",
    keywords: ["approval", "approve", "permission", "rules", "protected branch", "main", "social", "email", "cost", "secret", "vault", "guardrail"],
  },
  {
    title: "Approval Decisions",
    href: "/settings/approvals",
    section: "Rules & Permissions",
    anchor: "approval-decisions",
    description: "The audit log of every request an approval rule raised and how it was decided.",
    keywords: ["audit", "log", "history", "approved", "rejected"],
  },
  // ---- General ----
  {
    title: "Task Timeout",
    href: "/settings/general",
    section: "General",
    anchor: "task-timeout",
    description: "Maximum time a task may run before it is killed and marked failed.",
    keywords: ["timeout", "kill", "minutes", "run time", "hang", "stuck"],
  },
  {
    title: "Number Of Concurrent Tasks",
    href: "/settings/general",
    section: "General",
    anchor: "concurrent-tasks",
    description: "How many tasks the worker can run at the same time.",
    keywords: ["concurrent", "parallel", "simultaneous", "workers"],
  },
  {
    title: "Task Throttling",
    href: "/settings/general",
    section: "General",
    anchor: "task-throttling",
    description: "Limit how many tasks the worker starts per hour.",
    keywords: ["throttle", "rate limit", "per hour", "cap"],
  },
  {
    title: "Auto-Retry on Failure",
    href: "/settings/general",
    section: "General",
    anchor: "auto-retry",
    description: "Automatically retry tasks that fail from transient errors.",
    keywords: ["retry", "failure", "transient", "auto retry"],
  },
  {
    title: "Hail Mary Burst Mode",
    href: "/settings/general",
    section: "General",
    anchor: "hail-mary",
    description: "Burst extra recurring runs to use unused quota before it resets.",
    keywords: ["hail mary", "burst", "quota", "usage window"],
  },
  {
    title: "Home Page",
    href: "/settings/general",
    section: "General",
    anchor: "home-page",
    description: "The page shown when you load the app and where the logo links.",
    keywords: ["home", "landing", "default page", "start page"],
  },
  {
    title: "Task Board",
    href: "/settings/general",
    section: "General",
    anchor: "task-board",
    description: "Show or hide the Task Board (kanban) view in the navigation.",
    keywords: ["board", "kanban", "nav", "navigation"],
  },
  {
    title: "Repositories",
    href: "/settings/general",
    section: "General",
    anchor: "repositories",
    description: "Save Git repos and set a default context applied to their tasks.",
    keywords: ["repository", "repo", "git", "default context", "knowledge"],
  },
  {
    title: "Auto-Enhance Task Descriptions",
    href: "/settings/general",
    section: "General",
    anchor: "auto-enhance-description",
    description: "Automatically enhance your task description on submit.",
    keywords: ["enhance", "description", "improve", "rewrite"],
  },

  // ---- General → Appearance (formerly Layout) ----
  {
    title: "Theme",
    href: "/settings/general",
    section: "General",
    anchor: "theme",
    description: "Use a light or dark theme, or follow your system setting.",
    keywords: ["appearance", "theme", "dark", "dark mode", "light", "night", "colour", "color", "system"],
  },
  {
    title: "Card arrangement",
    href: "/settings/general",
    section: "General",
    anchor: "card-arrangement",
    description: "Show tasks as a single-column list, a multi-column grid or a sortable table.",
    keywords: ["layout", "appearance", "arrange", "list", "grid", "table", "backlog", "columns", "cards", "view"],
  },
  {
    title: "Card density",
    href: "/settings/general",
    section: "General",
    anchor: "card-density",
    description: "Choose a compact or comfortable spacing for cards.",
    keywords: ["layout", "appearance", "density", "compact", "spacing", "comfortable"],
  },
  {
    title: "Files view",
    href: "/settings/general",
    section: "General",
    anchor: "files-view",
    description: "Browse task workspace files as a detailed list or as large icons.",
    keywords: ["layout", "appearance", "files", "view", "icons", "finder"],
  },

  // ---- AI ----
  {
    title: "Auto-Switch Provider",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "auto-switch-provider",
    description: "Fall back to another provider when one is rate-limited.",
    keywords: ["provider", "fallback", "switch", "rate limit"],
  },
  {
    title: "Smart Provider Picker",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "smart-provider-picker",
    description: "Automatically choose the best available provider at run time.",
    keywords: ["smart", "provider", "picker", "auto"],
  },
  {
    title: "Smart Model & Effort Picker",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "smart-model-picker",
    description: "Run clearly small tasks on a lighter model and lower effort to save tokens.",
    keywords: ["smart", "model", "effort", "picker", "auto", "tokens", "cost", "haiku", "sonnet", "opus"],
  },
  {
    title: "Context compaction",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "context-compaction",
    description: "Compact agent conversations earlier to cut token use on long runs and follow-ups.",
    keywords: ["compact", "compaction", "tokens", "cost", "context", "autocompact"],
  },
  {
    title: "Repo memory budget",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "repo-memory",
    description: "Token budget for the repo lessons learned from reviews and added to later tasks.",
    keywords: ["memory", "lessons", "learn", "review", "tokens", "budget", "repo"],
  },
  {
    title: "Learn and use my preferences",
    href: "/settings/preferences",
    section: "Preferences",
    anchor: "preferences-toggle",
    description: "Turn learning and injecting your output style preferences on or off.",
    keywords: ["preferences", "style", "commit message", "pr description", "summary", "tone", "learn", "memory"],
  },
  {
    title: "Preferences",
    href: "/settings/preferences",
    section: "Preferences",
    anchor: "preferences-list",
    description: "View, edit, add and delete how you like commits, PRs and summaries written.",
    keywords: ["conventional commits", "summary length", "tone", "always", "never", "format"],
  },
  {
    title: "Preference budget",
    href: "/settings/preferences",
    section: "Preferences",
    anchor: "preferences-budget",
    description: "Token budget for the preference section added to each task's prompt.",
    keywords: ["preferences", "tokens", "budget"],
  },
  {
    title: "Background task grace period",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "background-grace",
    description: "How long a task waits for background commands the agent left running before stopping them.",
    keywords: ["background", "grace", "timeout", "hang", "stuck", "kill", "process", "chromium"],
  },
  {
    title: "Provider health",
    href: "/settings/ai/health",
    section: "Provider Health",
    description: "Status of every provider connection: health, rate limits, usage, recent errors and models.",
    keywords: ["health", "status", "rate limit", "throttled", "usage", "quota", "errors", "unhealthy", "provider"],
  },
  {
    title: "Health Checks",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "health-checks",
    description: "Periodically verify provider credentials and availability.",
    keywords: ["health", "checks", "credentials", "status"],
  },
  {
    title: "Max Output Tokens (CLI)",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "max-output-tokens",
    description: "Cap the maximum output tokens for CLI provider runs.",
    keywords: ["tokens", "output", "max tokens", "cli", "limit"],
  },
  {
    title: "Agent Delegation",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "agent-delegation",
    description: "Let the agent delegate to subagents and pick the best model per agent.",
    keywords: ["agent", "delegation", "subagent", "subagents", "model", "opus", "sonnet", "haiku", "task tool", "per agent model"],
  },
  {
    title: "Global Agent Instructions",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "global-agent-instructions",
    description: "Instructions injected into every task's prompt.",
    keywords: ["instructions", "agent", "system prompt", "global"],
  },
  {
    title: "Prompt Builder",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "prompt-builder",
    description: "The model the Prompt Builder uses.",
    keywords: ["prompt", "builder", "model"],
  },
  {
    title: "AI Providers",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "ai-providers",
    description: "Manage API keys, models, and configured AI providers.",
    keywords: ["providers", "api key", "model", "anthropic", "openai"],
  },
  {
    title: "Default Effort",
    href: "/settings/ai",
    section: "AI Providers",
    anchor: "default-effort",
    description: "Thinking effort level new tasks are pre-filled with.",
    keywords: ["effort", "thinking", "reasoning", "default", "low", "medium", "high", "xhigh", "max"],
  },

  // ---- Git ----
  {
    title: "Git Provider",
    href: "/settings/git",
    section: "Git",
    anchor: "git-provider",
    description: "Choose GitHub, GitLab, or another Git hosting provider.",
    keywords: ["git", "github", "gitlab", "provider"],
  },
  {
    title: "Personal Access Token",
    href: "/settings/git",
    section: "Git",
    anchor: "personal-access-token",
    description: "Token used to clone and push to your repositories.",
    keywords: ["token", "pat", "access token", "auth"],
  },
  {
    title: "Pull Request Status Sync",
    href: "/settings/git",
    section: "Git",
    anchor: "pr-status-sync",
    description: "Keep pull request status in sync with tasks.",
    keywords: ["pull request", "pr", "sync", "status"],
  },
  {
    title: "Repository Defaults",
    href: "/settings/git",
    section: "Git",
    anchor: "auto-apply-previous-run-settings",
    description: "Auto-apply previous run settings (branch, after task completes) for known repos.",
    keywords: ["auto apply", "previous run", "use previous run settings", "default branch", "history", "repo defaults"],
  },
  {
    title: "Committer Identity",
    href: "/settings/git",
    section: "Git",
    anchor: "committer-identity",
    description: "Name and email used for commits the worker makes.",
    keywords: ["committer", "identity", "name", "email", "author"],
  },
  {
    title: "Shared SSH Key",
    href: "/settings/git",
    section: "Git",
    anchor: "ssh-private-key",
    description: "Optional SSH key offered after each account's own keys, and used for tasks with no owner.",
    keywords: ["ssh", "private key", "key", "auth", "deploy key"],
  },

  // ---- Agent Tools ----
  {
    title: "GitHub CLI",
    href: "/settings/tools",
    section: "Agent Tools",
    anchor: "github-cli",
    description: "Let agents use the gh CLI (create issues, comment on PRs), set its token and whether tasks get it by default.",
    keywords: ["gh", "github", "cli", "issue", "token", "tool access", "permissions", "agent tools", "default access"],
  },
  {
    title: "Approve agent tool requests automatically",
    href: "/settings/tools",
    section: "Agent Tools",
    anchor: "auto-approve-tools",
    description: "Let agents download the tools, packages and models they ask for without waiting for your approval.",
    keywords: ["auto approve", "tool request", "download", "package", "pip", "npm", "agent tools", "approval"],
  },

  // ---- Notifications ----
  {
    title: "Email Delivery (SMTP / Amazon SES)",
    href: "/settings/notifications",
    section: "Notifications",
    anchor: "email-delivery",
    description: "Choose how emails are sent (SMTP server or Amazon SES) and the sender address.",
    keywords: ["email", "smtp", "ses", "aws", "sender", "from address", "mail server", "gmail", "app password"],
  },
  {
    title: "Email Notifications",
    href: "/settings/notifications",
    section: "Notifications",
    anchor: "email-notifications",
    description: "Send email when tasks complete or fail.",
    keywords: ["email", "notifications", "alerts"],
  },

  // ---- Integrations ----
  {
    title: "Slack Bot",
    href: "/settings/integrations",
    section: "Integrations",
    anchor: "slack-bot",
    description: "The Chat assistant in Slack: create and manage tasks from a DM or @mention, with Approve/Reject buttons.",
    keywords: ["slack", "bot", "integration", "chat", "assistant", "approvers"],
  },
  {
    title: "GitHub",
    href: "/settings/integrations",
    section: "Integrations",
    anchor: "github-integration",
    description: "Review open GitHub pull requests on a schedule, and turn labelled GitHub issues into tasks that open a pull request and comment back on the issue.",
    keywords: ["github", "pull request", "pr review", "code review", "integration", "inline comments", "issues", "issue", "issues to tasks", "label", "public repository", "write access"],
  },
  {
    title: "GitLab",
    href: "/settings/integrations",
    section: "Integrations",
    anchor: "gitlab-integration",
    description: "Review open GitLab merge requests on a schedule and post the review with inline comments.",
    keywords: ["gitlab", "merge request", "mr review", "pr review", "code review", "integration"],
  },
  {
    title: "Bitbucket",
    href: "/settings/integrations",
    section: "Integrations",
    anchor: "bitbucket-integration",
    description: "Review open Bitbucket Cloud or Data Center pull requests on a schedule and post the review with inline comments.",
    keywords: ["bitbucket", "pull request", "pr review", "code review", "integration", "data center"],
  },

  // ---- Observability ----
  {
    title: "User Monitoring (ObiStack)",
    href: "/settings/observability",
    section: "Observability",
    anchor: "user-monitoring",
    description: "Opt in to sending page views, clicks, web vitals and front-end errors from the UI to ObiStack.",
    keywords: ["obistack", "user monitoring", "analytics", "web analytics", "rum", "page views", "web vitals", "lsk"],
  },
  {
    title: "OpenTelemetry Export",
    href: "/settings/observability",
    section: "Observability",
    anchor: "otel-export",
    description: "Turn exporting traces, metrics and logs via OpenTelemetry on or off.",
    keywords: ["otel", "opentelemetry", "telemetry", "observability", "tracing", "monitoring"],
  },
  {
    title: "Telemetry Destinations",
    href: "/settings/observability",
    section: "Observability",
    anchor: "otel-destinations",
    description: "One or more OTLP collectors or backends to export to, each with its own endpoint, protocol, headers and signals.",
    keywords: ["otlp", "endpoint", "grpc", "http", "headers", "api key", "collector", "destination", "multiple", "dual", "fan out", "grafana", "honeycomb", "datadog", "jaeger", "test"],
  },
  {
    title: "Telemetry Service",
    href: "/settings/observability",
    section: "Observability",
    anchor: "otel-service",
    description: "Service name and resource attributes reported to every destination.",
    keywords: ["service name", "service.namespace", "resource attributes", "environment"],
  },
  {
    title: "Telemetry Signals",
    href: "/settings/observability",
    section: "Observability",
    anchor: "otel-signals",
    description: "Choose which of traces, metrics and logs are exported.",
    keywords: ["traces", "spans", "metrics", "logs", "console", "interval", "database", "db", "prisma", "sql", "query", "slow query"],
  },
  {
    title: "Agent Telemetry",
    href: "/settings/observability",
    section: "Observability",
    anchor: "otel-agent",
    description: "Forward a destination's settings to the agent CLIs (Claude Code, Codex) so they export their own telemetry, and see what each provider reports.",
    keywords: ["agent", "cli", "forward", "provider", "claude code", "codex", "openai", "anthropic", "CLAUDE_CODE_ENABLE_TELEMETRY"],
  },
  // ---- API ----
  {
    title: "API Keys",
    href: "/settings/api",
    section: "API",
    anchor: "api-keys",
    description: "Create and revoke keys used to authenticate against the public API.",
    keywords: ["api", "key", "token", "public api", "bearer", "authentication", "docs"],
  },
  {
    title: "Disable API Proxy Temporarily",
    href: "/settings/api",
    section: "API",
    anchor: "llm-gateway",
    description: "Pause the OpenAI / Anthropic-compatible endpoint for a while so it stops spending tokens.",
    keywords: ["gateway", "proxy", "llm", "disable", "pause", "turn off", "openai", "anthropic", "tokens"],
  },
  // ---- Plugins ----
  {
    title: "Plugins",
    href: "/settings/plugins",
    section: "Plugins",
    anchor: "plugins-list",
    description: "Which workload plugins are available, which are enabled, and turning them on or off.",
    keywords: ["plugin", "workload", "design", "video", "editing", "enable", "disable", "install", "available", "download", "ffmpeg", "whisper", "speech to text", "transcription", "motion graphics", "hyperframes", "model"],
  },
  {
    title: "Workers",
    href: "/settings/plugins",
    section: "Plugins",
    anchor: "plugin-workers",
    description: "Live workers and the tools (ffmpeg, Whisper, …) each one reports, so you can see which plugins it can run.",
    keywords: ["worker", "heartbeat", "capabilities", "ffmpeg", "whisper", "hostname"],
  },
  // ---- MCP Servers ----
  {
    title: "MCP Servers",
    href: "/settings/mcp-servers",
    section: "MCP Servers",
    anchor: "mcp-servers",
    description: "Connect external MCP servers (stdio commands or remote HTTP/SSE) whose tools agents can use while running tasks.",
    keywords: ["mcp", "model context protocol", "server", "connection", "connector", "agent", "tools", "stdio", "http", "sse", "integration"],
  },
  // ---- Connectors ----
  ...(CONNECTORS_ENABLED ? [{
    title: "Connected Accounts",
    href: "/settings/connectors",
    section: "Connectors",
    anchor: "connected-accounts",
    description: "Connect Google Calendar, Gmail, Google Drive and Notion so tasks that select them can use them as tools.",
    keywords: ["connector", "google", "gmail", "email", "calendar", "drive", "notion", "oauth", "account", "integration"],
  },
  {
    title: "Connector Defaults Per Workload",
    href: "/settings/connectors",
    section: "Connectors",
    anchor: "connector-defaults",
    description: "Connectors new tasks of each workload get pre-selected.",
    keywords: ["connector", "default", "workload", "general"],
  },
  {
    title: "Connector OAuth Apps",
    href: "/settings/connectors",
    section: "Connectors",
    anchor: "oauth-apps",
    description: "Google and Notion OAuth client id/secret and the redirect URI to register.",
    keywords: ["oauth", "client id", "client secret", "redirect uri", "google cloud", "notion integration"],
  }] : []),
  {
    title: "Vault",
    href: "/settings/connectors",
    section: CONNECTORS_ENABLED ? "Connectors" : "Vault",
    anchor: "vault",
    description: "Encrypted API keys and other secrets, granted to tasks and agents and injected as environment variables at run time; per-use approval and the access log.",
    keywords: ["vault", "secret", "api key", "token", "password", "credential", "env", "environment variable", "stripe", "encrypt", "audit"],
  },
  // ---- MCP ----
  {
    title: "MCP Access Tokens",
    href: "/settings/mcp",
    section: "MCP Access",
    anchor: "mcp-tokens",
    description: "Create read-only or read & write tokens that let MCP clients (Claude Code, Claude Desktop, Cursor) work with tasks.",
    keywords: ["mcp", "model context protocol", "token", "claude code", "claude desktop", "cursor", "vs code", "assistant", "connector", "read only", "write", "access"],
  },

  // ---- Data ----
  {
    title: "Backup & Restore",
    href: "/settings/data",
    section: "Data",
    anchor: "backup-restore",
    description: "Download a database backup or restore from a backup file.",
    keywords: ["backup", "restore", "export", "import", "dump", "database", "download", "upload", "snapshot"],
  },
  {
    title: "Automatic Cleanup",
    href: "/settings/data",
    section: "Data",
    anchor: "automatic-cleanup",
    description: "Automatically remove old tasks and workspaces — all finished tasks or Done tasks only.",
    keywords: ["cleanup", "auto", "prune", "workspaces", "retention", "done"],
  },
  {
    title: "File Retention",
    href: "/settings/data",
    section: "Data",
    anchor: "file-retention",
    description: "How long generated files are kept before deletion.",
    keywords: ["retention", "files", "keep", "storage"],
  },
  {
    title: "Delete Tasks",
    href: "/settings/data",
    section: "Data",
    anchor: "delete-tasks",
    description: "Bulk delete tasks and their history.",
    keywords: ["delete", "tasks", "remove", "clear"],
  },

  // ---- Account ----
  {
    title: "Change password",
    href: "/settings/account",
    section: "Account",
    anchor: "password",
    description: "Set or change the password for your account.",
    keywords: ["password", "login", "credentials"],
  },
  {
    title: "Passkeys",
    href: "/settings/account",
    section: "Account",
    anchor: "passkeys",
    description: "Register passkeys (Touch ID, Face ID, Windows Hello, security keys) to sign in without a password.",
    keywords: ["passkey", "webauthn", "fido", "yubikey", "touch id", "face id", "2fa", "mfa"],
  },
  {
    title: "Password sign-in",
    href: "/settings/account",
    section: "Account",
    anchor: "password-login",
    description: "Turn off email + password sign-in so only your passkeys work.",
    keywords: ["passkey only", "disable password", "passwordless"],
  },
  {
    title: "Active sessions",
    href: "/settings/account",
    section: "Account",
    anchor: "sessions",
    description: "See where you're signed in and sign other devices out.",
    keywords: ["sessions", "devices", "sign out", "logout"],
  },
  {
    title: "SSH keys",
    href: "/settings/account",
    section: "Account",
    anchor: "ssh-keys",
    description: "Your own SSH keys, used to clone and push private repos for the tasks you create.",
    keywords: ["ssh", "ssh key", "deploy key", "private repo", "clone", "git"],
  },
  {
    title: "Connected sign-ins",
    href: "/settings/account",
    section: "Account",
    anchor: "connected-sign-ins",
    description: "Link Google, GitHub or single sign-on accounts so you can sign in with them.",
    keywords: ["google", "github", "sso", "oidc", "single sign-on", "link account"],
  },

  // ---- Security ----
  {
    title: "Require sign-in",
    href: "/settings/security",
    section: "Security",
    anchor: "require-sign-in",
    description: "Turn signing in to the web UI on or off. Off on fresh installs.",
    keywords: ["authentication", "login", "sign in", "password", "auth", "disable login", "public"],
  },
  {
    title: "Sign-ups",
    href: "/settings/security",
    section: "Security",
    anchor: "signups",
    description: "Allow or block creating new accounts at /signup.",
    keywords: ["signup", "register", "registration", "new users", "accounts"],
  },
  {
    title: "Sign-in providers",
    href: "/settings/security",
    section: "Security",
    anchor: "sign-in-providers",
    description: "Let people sign in with Google, GitHub or any OpenID Connect provider (Okta, Microsoft Entra ID, Keycloak, …).",
    keywords: ["google", "github", "sso", "oidc", "openid", "okta", "entra", "azure ad", "keycloak", "single sign-on", "oauth", "email claim", "email_verified", "pkce"],
  },
  {
    title: "Accounts",
    href: "/settings/security",
    section: "Security",
    anchor: "accounts",
    description: "Every account on this instance; delete ones you don't recognise.",
    keywords: ["users", "accounts", "delete user"],
  },
  {
    title: "Sign-in log",
    href: "/settings/security",
    section: "Security",
    anchor: "sign-in-log",
    description: "Audit log of every sign-in attempt, sign-up and sign-out with IP and device.",
    keywords: ["audit", "login history", "sign in log", "failed logins", "security log"],
  },

  // ---- General → Server (formerly Admin) ----
  {
    title: "App Host",
    href: "/settings/general",
    section: "General",
    anchor: "app-host",
    description: "The server address used in links in email and Slack notifications.",
    keywords: ["host", "url", "domain", "base url", "admin", "server", "links"],
  },
];

/** Case-insensitive fuzzy-ish search over the settings index. */
export function searchSettings(query: string): SettingsIndexEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);

  const scored = SETTINGS_INDEX.map((entry) => {
    const haystack = [
      entry.title,
      entry.section,
      entry.description,
      ...(entry.keywords ?? []),
    ]
      .join(" ")
      .toLowerCase();

    // Every term must appear somewhere for the entry to match.
    if (!terms.every((t) => haystack.includes(t))) return null;

    let score = 0;
    const titleLower = entry.title.toLowerCase();
    for (const t of terms) {
      if (titleLower.includes(t)) score += 10;
      if (titleLower.startsWith(t)) score += 5;
      if ((entry.keywords ?? []).some((k) => k.toLowerCase().includes(t))) score += 3;
    }
    return { entry, score };
  }).filter((x): x is { entry: SettingsIndexEntry; score: number } => x !== null);

  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.entry);
}

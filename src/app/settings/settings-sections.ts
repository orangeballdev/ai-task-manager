// The structure of /settings: every settings page, grouped into the sections
// the sidebar shows. Pure data (no React) so the search index and its test can
// check against it. Add a page here when adding a new /settings/* route.

import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";

export interface SettingsPage {
  /** Route, e.g. "/settings/general". */
  href: string;
  /** Sidebar label and page heading. */
  label: string;
  /** One-line summary shown under the page heading. */
  description: string;
}

export interface SettingsGroup {
  label: string;
  pages: SettingsPage[];
}

export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    label: "Workspace",
    pages: [
      {
        href: "/settings/general",
        label: "General",
        description: "Task execution limits, navigation, the assistant, appearance and the server address.",
      },
      {
        href: "/settings/notifications",
        label: "Notifications",
        description: "How email is sent (SMTP or Amazon SES) and which alerts you get.",
      },
      {
        href: "/settings/data",
        label: "Data",
        description: "Backup & restore, automatic cleanup, file retention and bulk deletion.",
      },
      {
        href: "/settings/plugins",
        label: "Plugins",
        description: "See which plugins are available and enabled, turn them on or off, and check which workers can run them.",
      },
    ],
  },
  {
    label: "Agents",
    pages: [
      {
        href: "/settings/ai",
        label: "AI Providers",
        description: "Provider connections, smart picking and auto-switch, effort, health checks and agent instructions.",
      },
      {
        href: "/settings/ai/health",
        label: "Provider Health",
        description: "Live status of every AI provider connection: health, rate limits, usage windows, recent errors, models and tier mapping.",
      },
      {
        href: "/settings/git",
        label: "Git",
        description: "Git provider, access token, SSH key, repository defaults and committer identity.",
      },
      {
        href: "/settings/tools",
        label: "Agent Tools",
        description: "External CLIs (like the GitHub CLI) agents may use, and their credentials.",
      },
      {
        href: "/settings/storage",
        label: "Storage",
        description: "S3 and S3-compatible buckets tasks can read input files from and write outputs to.",
      },
      {
        href: "/settings/mcp-servers",
        label: "MCP Servers",
        description: "MCP servers attached to every agent run.",
      },
      {
        href: "/settings/connectors",
        label: CONNECTORS_ENABLED ? "Connectors" : "Vault",
        description: CONNECTORS_ENABLED
          ? "Google Calendar, Gmail, Google Drive and Notion accounts agents can use, read-only by default."
          : "Encrypted API keys and other secrets, granted to the tasks and agents that need them.",
      },
      {
        href: "/settings/approvals",
        label: "Rules & Permissions",
        description: "Approval rules for risky actions — pushing to main, posting publicly, external messages, expensive tasks, secrets — and the log of every decision.",
      },
    ],
  },
  {
    label: "Connections",
    pages: [
      {
        href: "/settings/integrations",
        label: "Integrations",
        description: "Create and manage tasks from Slack or by email.",
      },
      {
        href: "/settings/api",
        label: "API",
        description: "API keys for the REST API and the OpenAI/Anthropic-compatible gateway.",
      },
      {
        href: "/settings/mcp",
        label: "MCP Access",
        description: "Tokens and OAuth grants that let assistants drive this Task Manager over MCP.",
      },
      {
        href: "/settings/observability",
        label: "Observability",
        description: "OpenTelemetry export of traces, metrics and logs, and opt-in ObiStack user monitoring.",
      },
    ],
  },
  {
    label: "Account",
    pages: [
      {
        href: "/settings/account",
        label: "Account",
        description: "Your password, passkeys and active sessions.",
      },
      {
        href: "/settings/preferences",
        label: "Preferences",
        description: "How you like commit messages, pull requests, summaries and tone written — learned from your feedback.",
      },
      {
        href: "/settings/security",
        label: "Security",
        description: "Sign-in requirement, sign-ups, accounts and the sign-in log.",
      },
    ],
  },
];

export const SETTINGS_PAGES: SettingsPage[] = SETTINGS_GROUPS.flatMap((g) => g.pages);

/** The page a pathname belongs to (exact match or a nested route under it). */
export function findSettingsPage(pathname: string): SettingsPage | undefined {
  // The longest match wins, so a page nested under another (/settings/ai/health under
  // /settings/ai) is found as itself.
  let best: SettingsPage | undefined;
  for (const p of SETTINGS_PAGES) {
    if ((pathname === p.href || pathname.startsWith(`${p.href}/`)) && (!best || p.href.length > best.href.length)) best = p;
  }
  return best;
}

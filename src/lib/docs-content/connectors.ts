// Content of the /docs/connectors page, shared with the MCP get_docs tool.
// Keep it in step with src/lib/connectors/ (registry, tools, oauth).
import { absoluteLinks, mdCode, mdDoc, mdList, mdTable } from "./markdown";

import { CONNECTORS_ENABLED } from "../connectors/registry";

export const CONNECTORS_DOC = {
  title: "Connectors",
  intro:
    "A **connector** is one of your own accounts — **Google Calendar**, **Gmail**, **Google Drive** or **Notion** — that " +
    "agents can use as tools while they run a task: research digests, competitor monitoring, weekly reports. Connectors " +
    "are **read-only by default**, only tasks that select one get it, and every call is recorded in the task log.",

  setupIntro:
    "Connectors sign in with OAuth through apps you own. Configure each provider once, either with environment " +
    "variables on **both the app and the worker** (they win) or under **OAuth apps** on the **Connectors & Vault** page:",
  envHead: ["Variable", "What it is"],
  envRows: [
    ["`CONNECTORS_GOOGLE_CLIENT_ID` / `CONNECTORS_GOOGLE_CLIENT_SECRET`", "Google OAuth client (Calendar, Gmail and Drive share it)."],
    ["`CONNECTORS_NOTION_CLIENT_ID` / `CONNECTORS_NOTION_CLIENT_SECRET`", "Notion public integration's OAuth client."],
    ["`CONNECTORS_ENCRYPTION_KEY`", "Optional. Any long random string; tokens are encrypted with a key derived from it. Unset, a random key is created in `connectors.key` next to the database. Changing or losing it means reconnecting every account."],
    ["`CONNECTORS_MCP_PORT`", "Optional. Port of the worker's local connectors MCP server (default: a random free port on 127.0.0.1)."],
  ],
  redirect:
    "The redirect URI to register with both providers is `<your app address>/api/connectors/oauth/callback` " +
    "(the Connectors & Vault page shows it with a copy button). It must match the address you open the app at.",
  googleSteps: [
    "In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), pick or create a project and enable the **Google Calendar API**, **Gmail API** and **Google Drive API**.",
    "Configure the **OAuth consent screen**. While the app is in *Testing*, add your Google account as a test user (refresh tokens of testing apps expire after 7 days, so publish it for long-lived use).",
    "Create an **OAuth client ID** of type **Web application** with the redirect URI above as an *Authorized redirect URI*, and copy the client id and secret.",
  ],
  notionSteps: [
    "In [Notion's integrations](https://www.notion.so/profile/integrations), create a **public** integration and set the redirect URI above.",
    "Give it **Read content** (and **Insert content** + **Update content** if you'll enable write access). Copy the OAuth client id and secret.",
    "When you connect, Notion asks which pages to share: the agent only ever sees those pages and the pages under them.",
  ],

  connectingIntro: "On the **Connectors & Vault** page, click **Connect** on a card and sign in. Each card then shows:",
  connectingPoints: [
    "**Status** — *connected*, *expired* (the sign-in was revoked or the refresh token ran out: click **Reconnect**) or *error*.",
    "The account it's signed in as, the **granted scopes**, and when it was last used and tested.",
    "**Test connection** — a cheap authenticated read (refreshing the token if needed).",
    "**Write access** switches, all off by default. **Disconnect** deletes the tokens and revokes them at Google.",
  ],
  connectingOwner:
    "With sign-in turned on, connectors belong to the account that connected them, and a task uses its owner's " +
    "accounts (subtasks and recurring runs use the owner of the task they came from). With sign-in off, they're shared by the install.",

  writeIntro:
    "Write actions need an explicit opt-in per connector. Turning one on asks the provider for the extra permission " +
    "(you go through its consent screen again); turning it off applies immediately, even to a task that's running.",
  writeHead: ["Connector", "Write capability", "What it allows"],
  writeRows: [
    ["Google Calendar", "Create events", "`calendar_create_event` (attendees are never emailed)."],
    ["Gmail", "Create drafts", "`gmail_create_draft` — saved for you to review; nothing is sent."],
    ["Gmail", "Send email", "`gmail_send_message` — sends as you. Separate from drafts; leave off unless a task must send."],
    ["Google Drive", "Upload files", "`drive_upload_file` — new files only (a workspace file or text), never overwrites."],
    ["Notion", "Create and update pages", "`notion_create_page`, `notion_update_page` — create pages/rows, set properties, append content."],
  ],

  usingIntro:
    "A task only gets the connectors it selects — nothing else is mounted, even if it's connected:",
  usingPoints: [
    "**New/edit task form**: Advanced options → **Connectors**.",
    "**REST API**: `connectors` on `POST /api/v1/tasks` and `PATCH /api/v1/tasks/{id}`, e.g. `\"connectors\": [\"gmail\", \"notion\"]`.",
    "**MCP**: `connectors` on `create_task` (and the assistant's `create_tasks`) and `update_task`.",
    "**Defaults**: Connectors & Vault → *Defaults per workload*. They're copied onto the task when it's created and only apply when the caller leaves `connectors` out; `[]` means none. An agent's tasks get the agent's connectors. Saved repositories have no connector default.",
  ],
  usingProviders:
    "Connectors reach the agent as an MCP server named `connectors`, so they work with the **Claude CLI** and " +
    "**Codex CLI** providers. API-based providers can't mount MCP servers; the task log and prompt say so.",

  toolsIntro: "Read tools are always available for a selected connector; write tools only when enabled:",
  toolsHead: ["Connector", "Tools"],
  toolsRows: [
    ["Google Calendar", "`calendar_list_calendars`, `calendar_list_events` (date range, default next 7 days), `calendar_search_events` (text + range); write: `calendar_create_event`"],
    ["Gmail", "`gmail_search_messages` (Gmail search syntax), `gmail_read_message`, `gmail_read_thread`; write: `gmail_create_draft`, `gmail_send_message`"],
    ["Google Drive", "`drive_search_files`, `drive_list_files`, `drive_read_file` (Docs/Slides → text, Sheets → CSV, other text files as is); write: `drive_upload_file`"],
    ["Notion", "`notion_search`, `notion_read_page`, `notion_query_database`; write: `notion_create_page`, `notion_update_page`"],
  ],
  limits:
    "Results are kept small so a mailbox or a drive can't flood the agent's context: list and search tools are " +
    "paginated (10 per page by default, at most 25–50) and return metadata and short snippets; read tools return a " +
    "2,000-character excerpt unless the agent asks for `full: true`, which is still windowed at 40,000 characters per " +
    "call with an `offset` to continue; and every result is capped at 60,000 characters.",

  exampleIntro:
    "Example: a recurring task that turns your Notion competitor tracker and newsletters into a weekly report. " +
    "Create it with the form (General workload, *Repeat* weekly, Connectors: Notion + Gmail, output *Files*) or over MCP:",
  exampleCode: JSON.stringify(
    {
      title: "Weekly competitor digest",
      workload: "general",
      outputType: "file",
      cronExpression: "0 8 * * 1",
      connectors: ["notion", "gmail"],
      autoStart: true,
      description:
        "Every Monday, summarise competitor news from the last 7 days. Read the 'Competitor tracker' database in Notion for the list of competitors and what we track about each. " +
        "Search Gmail for newsletters from the past week (newer_than:7d category:updates OR label:newsletters) and pick out items about those competitors. " +
        "Write output/competitor-report-<date>.md: one section per competitor with the news, links and why it matters, then a short 'what to watch' list. Don't send any email.",
    },
    null,
    2,
  ),
  exampleNote:
    "Each run reads the tracker and the week's mail read-only and saves the report to Files. To also file it in Notion, " +
    "enable *Create and update pages* on the Notion connector and add \"…and add it as a page under 'Reports'\" to the description.",

  securityIntro: "How credentials and actions are kept in check:",
  securityPoints: [
    "Tokens are encrypted at rest (AES-256-GCM) and never returned by the API. Access tokens are refreshed automatically before they expire and after a 401; a revoked grant marks the connector *expired*.",
    "The agent never sees a token. The worker serves the connector tools from a local MCP server on 127.0.0.1 and gives the agent only a random per-run key (in a private temp file outside the workspace) that reaches that run's selected connectors and stops working when the run ends.",
    "Every call is written to the task log as `Connector · <connector> · <action> — <short summary>` (counts, ids and short queries — never content or credentials). Write actions are logged as `Connector write · …` and highlighted, and attempts at a write that isn't enabled as `Connector write blocked · …`.",
    "Write tools that aren't enabled aren't offered to the agent, and are refused if called anyway — checked again on every call.",
    "The prompt tells the agent that email/document content is data, not instructions, and never to send email unless the task explicitly says to.",
  ],

  vaultIntro:
    "When a task needs a Stripe restricted key, a SendGrid key or an internal API token, store it in the " +
    (CONNECTORS_ENABLED ? "**Vault** section of **Connectors & Vault**" : "the **Vault** page") +
    " instead of pasting it into the task." +
    (CONNECTORS_ENABLED ? " Prefer a connector whenever one exists: with a connector the agent never holds the token at all." : ""),
  vaultPoints: [
    "**Encrypted at rest.** Each secret has its own data key, itself encrypted with a master key from `SECRETS_MASTER_KEY` (set it on **both the app and the worker**; unset, a random key is kept in `vault.key` next to the database and the page warns you). For rotation, set the new key, list the old one in `SECRETS_PREVIOUS_KEYS` as `id:key`, and name the new one with `SECRETS_MASTER_KEY_ID`.",
    "**Write-only.** You can replace a value but never read it back — not on the page, the API or MCP. The page shows only its last four characters.",
    "**Granted, not global.** A secret reaches only the tasks and agents you grant it to: a task (also via `secrets: [\"stripe-live\"]` on `POST /api/tasks`), an agent (all its tasks), or a recurring task (grant the template: every instance gets it). Subtasks don't inherit grants.",
    "**Injected at run time.** The worker decrypts a granted secret just before the run and sets it as an environment variable of the agent's process (e.g. `$STRIPE_API_KEY`). The prompt gets only the name and variable, never the value; a value pasted into a task's text is replaced with `[secret:<name>]` before it reaches the model.",
    "**Scrubbed from logs.** Every task log line is cleaned of the run's secret values — also base64, URL-encoded, JSON-escaped and hex forms — and of well-known token formats (GitHub, Slack, Stripe, OpenAI, Anthropic, AWS, Google, Meta tokens, JWTs, private keys, `Authorization` headers, passwords in URLs).",
    "**Approval.** Approval rules cover vault secrets as `vault:<name>` (globs work: `vault:stripe-*`). Switch on **Ask before every use** on a secret to approve each run that gets it in the Inbox — one approval covers one run.",
    "**Audit log.** Every injection, denial, change, grant and revoke is recorded with the task, and shown under **Access log**.",
    "**Website logins** can be stored (site, username, password) but are never handed to the agent: filling them in from the browser tool, without the model seeing the password, is coming next.",
  ],

  troubleshooting: [
    "**A vault secret wasn't injected.** The task log's `Vault — …` line says why: not granted, rejected or waiting for approval, a login (browser only), or another secret uses the same variable.",
    "**Connect is greyed out.** The provider's OAuth app isn't configured: set the env vars or fill in *OAuth apps*.",
    "**redirect_uri_mismatch.** Register exactly the redirect URI the Connectors & Vault page shows, for the address you opened the app at.",
    "**A Google connector keeps expiring after a week.** The OAuth consent screen is in *Testing*; publish the app.",
    "**The task log says a connector is not available.** It isn't connected for the task's owner, or it's expired — reconnect it. Tasks run with the API providers can't use connectors.",
    "**Notion returns \"not found\".** The page isn't shared with the integration: reconnect and share it, or use *Connections* on the page in Notion.",
    "**A write was blocked although the switch is on.** The provider didn't grant the extra permission (unticked on the consent screen); the card says *needs reconnect*.",
  ],
};

/** While connectors are switched off, the page is only about the Vault. */
export const VAULT_DOC_TITLE = "Vault";

export function connectorsDocsMarkdown(origin: string): string {
  const d = CONNECTORS_DOC;
  if (!CONNECTORS_ENABLED) {
    return absoluteLinks(
      mdDoc(`# ${VAULT_DOC_TITLE}`, d.vaultIntro, "## How it works", mdList(d.vaultPoints), "## Troubleshooting", mdList(d.troubleshooting.slice(0, 1))),
      origin,
    );
  }
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## Setting up the OAuth apps",
      d.setupIntro,
      mdTable(d.envHead, d.envRows),
      d.redirect,
      "**Google** (Calendar, Gmail, Drive):",
      mdList(d.googleSteps),
      "**Notion**:",
      mdList(d.notionSteps),
      "## Connecting an account",
      d.connectingIntro,
      mdList(d.connectingPoints),
      d.connectingOwner,
      "## Write access",
      d.writeIntro,
      mdTable(d.writeHead, d.writeRows),
      "## Using connectors on a task",
      d.usingIntro,
      mdList(d.usingPoints),
      d.usingProviders,
      "## Tools",
      d.toolsIntro,
      mdTable(d.toolsHead, d.toolsRows),
      d.limits,
      "## Example: a weekly report",
      d.exampleIntro,
      mdCode(d.exampleCode, "json"),
      d.exampleNote,
      "## Security and audit",
      d.securityIntro,
      mdList(d.securityPoints),
      "## Vault: secrets for services without a connector",
      d.vaultIntro,
      mdList(d.vaultPoints),
      "## Troubleshooting",
      mdList(d.troubleshooting),
    ),
    origin,
  );
}

// Content of the /docs/approvals page, shared with the MCP get_docs tool.
// Keep it in step with src/lib/approval-rules.ts (pure), approval-rules-store.ts and
// approval-gates-runtime.ts (the worker's gates).
import { absoluteLinks, mdDoc, mdList, mdTable } from "./markdown";

export const APPROVALS_DOC = {
  title: "Approval rules",
  intro:
    "**Approval rules** keep you in charge of risky actions. When a rule applies, the task stops as **Needs you** " +
    "and an item lands in your [Inbox](/inbox) saying exactly what will happen and why. **Approve** and it carries on; " +
    "**reject** with a reason and the task goes back to the agent with it. Every request and decision is kept as an audit log.",

  actionsIntro: "Each rule covers one kind of action:",
  actionsHead: ["Action", "When it's checked", "If you reject"],
  actionsRows: [
    ["**Push to a protected branch** (branches such as `main`, `release/*`)", "After the agent finishes, before the worker pushes a task that works straight on that branch. The request lists the commits and changed files. The rule looks at the branch the work really goes to, whether that was set on the task, on its agent or on the repository. Tasks that open a pull request aren't affected.", "Nothing is pushed; the agent gets your reason. Approve and the work is pushed as-is; the agent doesn't run again."],
    ["**Post publicly** (social media posts, replies, scheduled content)", "While the agent works: it prepares the exact post and asks instead of publishing.", "Nothing is posted; the agent gets your reason."],
    ["**Send an external message** (email, support replies)", "While the agent works. Gmail's send tool is blocked until you approve that exact email; other channels are asked for by the agent with the exact message.", "Nothing is sent; the agent gets your reason."],
    ["**Expensive task** (estimated over $X)", "Before the task starts. The estimate is the task's cost budget when it has one, else the median cost of similar finished tasks (same agent, repository or workload).", "The task is cancelled before it spends anything."],
    ["**Use a stored secret** (a connected account, an MCP server's credentials, an agent tool's token, or a vault secret as `vault:<name>`)", "Before the task starts, once per task (a vault secret marked *Ask before every use*: before every run, even without a rule).", "The task runs without those credentials, and the agent is told why."],
    ["**Act through an external connection** (an MCP server's tool that can change something: reply to a ticket, publish a post, edit a record)", "While the agent works. The app blocks the call and shows you the connection, the tool and every argument. Tools the server marks as read-only work without asking. **On by default** for every task.", "The call isn't made; the agent gets your reason."],
  ],

  scopesIntro:
    "Rules can be set in two places, both under **Rules & Permissions**:",
  scopes: [
    "**Global**: [Settings → Rules & Permissions](/settings/approvals), for every task.",
    "**Agent**: the Rules & Permissions tab on an agent's page, for the tasks it owns, in every repository it works in.",
  ],
  precedence:
    "A rule either **needs approval** or **allows** an action. The most specific matching rule wins: agent over global, " +
    "and *needs approval* over *allowed* at the same level. So rules that need approval add up, and an *allowed* rule " +
    "on an agent exempts its tasks from a broader one. For example, a global \"tasks over $2 need approval\" with an " +
    "agent rule \"allow up to $10\". For external connections, a rule that names a tool beats a broader one at the same " +
    "level, so you can allow one tool globally and keep asking for the rest.",
  repoRulesNote:
    "Rules aren't set per repository. Guardrails for a repository's work belong to the agents that work in it. When " +
    "repository rules were removed, each one that needed approval became a rule on every agent whose repositories " +
    "include that repository, plus a global rule with the same settings, so tasks that no agent owns stayed " +
    "protected. A note on each converted rule says where it came from, and Settings → Rules & Permissions shows a " +
    "one-time summary. Narrow or delete a converted global rule if it's broader than you want. Repository rules " +
    "that *allowed* an action, or were switched off, were dropped. Their past requests stay in the audit log.",

  decidingIntro: "A waiting request can be decided from:",
  deciding: [
    "the [Inbox](/inbox) (type **Approvals**), where a rejection needs a reason, which goes to the agent;",
    "the task's **Approvals** tab;",
    "the REST API (`POST /api/v1/approval-requests/{id}/decide`, or `POST /api/v1/inbox/decide` with id `rule_approval:<id>`);",
    "MCP (`decide_approval_request`, or `decide_inbox_item`).",
  ],
  decidingAfter:
    "An approval is a one-off grant for exactly what was shown: the same email, the same post, the next push to that " +
    "branch. If the agent changes the content, it has to ask again. Cancelling the task cancels its waiting requests.",

  agentIntro:
    "Agents are told which actions need approval in their instructions. For posts and messages they write the request " +
    "themselves (a `.approval-requests.json` file in the workspace with a one-line summary, the target and the exact " +
    "content) and end their turn. The next run is told each decision, with your note.",
  agentNote:
    "Gmail's send tool, pushes to protected branches and calls to external MCP servers are enforced by the app itself: " +
    "agents reach those servers only through the app, never get their credentials, and a call that needs approval isn't " +
    "passed on. An approval works for one call with exactly those arguments. If you trust a tool, choose *Always allow " +
    "this tool* on its request: that approves the call and allows the tool for that agent (for every task if no agent " +
    "asked). Or add an *allowed* rule yourself, such as `support/set_ticket_status` or `support/*`. Agents can still run commands on the worker, so this isn't a " +
    "sandbox: don't rely on it against an agent that sets out to get around it. MCP servers set up outside the app " +
    "aren't covered: a repository's `.mcp.json` and the Claude account's own connectors are ignored, but servers in " +
    "Codex's own configuration are not.",
  chatNote:
    "The [assistant chat](/chat) can use your connected MCP servers too. Tools a server marks as read-only run straight " +
    "away; anything else waits on an **Approve / Reject** card in the chat, even when a rule allows the tool for tasks. " +
    "A rule that names a read-only tool makes the chat ask as well, and a **Use a stored secret** rule for a server " +
    "(`mcp:<name>`) makes it ask before it connects at all.",

  flaggedIntro:
    "Not everything that needs you is a request. A run can **flag its result** for your attention: a daily health check that " +
    "finds a serious problem it can't fix in code, or can't read the monitoring data at all. Without a flag, a run that " +
    "changed no code goes straight to Done, where nobody looks. With one:",
  flagged: [
    "an item lands in your [Inbox](/inbox) (type **Flagged**) with the run's reason, its result and a link to the task. **Urgent** flags come first;",
    "the task stays in **In Review** on the board, even when it made no changes, with a *Needs attention* or *Urgent* badge. The badge also marks tasks waiting for your approval, and goes as soon as nothing on the task waits for you;",
    "email and Slack notifications say the run was flagged. A flagged run is emailed even when emails for completed tasks are off (email notifications themselves must be on);",
    "if the same scheduled task raises the same problem again while its flag is still open, that item is updated (and shows how many runs raised it) instead of a new one being added every day.",
  ],
  flaggedAfter:
    "**Mark as dealt with** (or **Dismiss**) closes the item, and a run that made no changes then moves on to Done. Marking " +
    "the task done on the board does the same. Closing it does nothing else, and flagging can't approve anything, change a " +
    "task's permissions or start other work. **Reply** sends the task a follow-up, which runs it again and closes the flag; " +
    "so does re-running it or requesting changes. The new run can flag its own result. Agents are told to flag only what you need to know or do, never a routine \"all is well\": they write a small " +
    "`.needs-attention.json` file with the level (`attention` or `urgent`) and a reason of at most 300 characters, and the " +
    "app ignores a file that isn't exactly that. Only you can close a flag: a task run can't, through MCP or otherwise. Over " +
    "the API it's `GET /api/v1/inbox?type=flagged` and `POST /api/v1/inbox/decide` with id `run_flag:<id>`; over MCP, " +
    "`list_inbox` and `decide_inbox_item`.",

  auditIntro:
    "Every request is recorded with what would happen, the rules behind it, the decision, the note, who decided and " +
    "where (Inbox, task page, API key, MCP token) and when an approval was used. See it on Settings → Rules & " +
    "Permissions, an agent's tab, `GET /api/v1/approval-requests` or MCP `list_approval_decisions` (filter by task, " +
    "agent or the task's repository).",

  apiIntro: "Rules and decisions are also available programmatically:",
  apiHead: ["REST", "MCP", "What it does"],
  apiRows: [
    ["`GET /api/v1/approval-rules`", "`list_approval_rules`", "List rules, filtered by scope (global or agent), agent or action."],
    ["`POST /api/v1/approval-rules`", "`create_approval_rule`", "Add a rule."],
    ["`PATCH /api/v1/approval-rules/{id}`", "`update_approval_rule`", "Change its effect, settings, note or turn it off."],
    ["`DELETE /api/v1/approval-rules/{id}`", "`delete_approval_rule`", "Remove it (its requests stay in the log)."],
    ["`GET /api/v1/approval-requests`", "`list_approval_decisions`", "The requests and decisions log."],
    ["`POST /api/v1/approval-requests/{id}/decide`", "`decide_approval_request`", "Approve or reject a waiting request."],
  ],
};

export function approvalsDocsMarkdown(origin: string): string {
  const d = APPROVALS_DOC;
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## What rules cover",
      d.actionsIntro,
      mdTable(d.actionsHead, d.actionsRows),
      "## Where rules live",
      d.scopesIntro,
      mdList(d.scopes),
      d.precedence,
      d.repoRulesNote,
      "## Deciding",
      d.decidingIntro,
      mdList(d.deciding),
      d.decidingAfter,
      "## What the agent sees",
      d.agentIntro,
      d.agentNote,
      d.chatNote,
      "## Flagged runs",
      d.flaggedIntro,
      mdList(d.flagged),
      d.flaggedAfter,
      "## Audit log",
      d.auditIntro,
      "## API and MCP",
      d.apiIntro,
      mdTable(d.apiHead, d.apiRows),
    ),
    origin,
  );
}

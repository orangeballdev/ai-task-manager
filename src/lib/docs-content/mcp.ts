// Content of the /docs/mcp page, shared with the MCP get_docs tool. The tools and prompts
// reference is generated from the live definitions, which are passed in (rather than imported)
// because src/lib/mcp/tools.ts imports this module for get_docs.
import { mcpClientSnippets, mcpEndpoint, mcpOAuthClientSnippets } from "@/lib/mcp/client-config";
import type { McpPromptDefinition, McpToolDefinition, ToolInputSchema } from "@/lib/mcp/protocol";
import { absoluteLinks, mdCode, mdDoc, mdList, mdTable } from "./markdown";

export interface McpDocParam {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

interface SchemaProp {
  type?: string | string[];
  enum?: unknown[];
  items?: { type?: string; enum?: unknown[] };
  anyOf?: SchemaProp[];
  description?: string;
}

function schemaType(p: SchemaProp): string {
  if (p.anyOf && !p.type) return p.anyOf.map(schemaType).join(" | ");
  if (p.enum) return p.enum.filter((v) => v !== "").map((v) => JSON.stringify(v)).join(" | ");
  if (p.type === "array") {
    if (p.items?.enum) return `(${p.items.enum.map((v) => JSON.stringify(v)).join(" | ")})[]`;
    return `${p.items?.type ?? "item"}[]`;
  }
  if (Array.isArray(p.type)) return p.type.join(" | ");
  return p.type ?? "any";
}

/** A tool's input schema as a flat parameter list (for the docs tables). */
export function schemaParams(schema: ToolInputSchema): McpDocParam[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).map(([name, raw]) => {
    const p = raw as SchemaProp;
    return { name, type: schemaType(p), required: required.has(name), description: p.description ?? "" };
  });
}

export const MCP_USE_CASES: { id: string; title: string; intro: string; prompts: string[] }[] = [
  {
    id: "ask",
    title: "Ask questions about tasks",
    intro:
      "Read-only tokens are enough. The assistant searches with list_tasks, drills in with get_task / get_task_logs, and totals things up with get_task_stats. When a task produced files, get_task lists them and the assistant asks whether you want them downloaded; if you do, get_download_url returns a one-hour link (a presigned S3 URL for remote outputs) and a curl command to fetch it.",
    prompts: [
      "What's currently running, and what's waiting for my review?",
      "Why did the task about the Stripe webhook fail? Show me the error.",
      "Which tasks touched the acme/web repo this week, and what did each one change?",
      "How much did tasks cost in the last 30 days, broken down by status?",
      "Summarise the PR and test plan for task cmw123… in three bullet points.",
      "Find every task labelled \"security\" that hasn't been reviewed yet.",
      "Read the report that task cmw456… produced and give me the key findings.",
      "Download the video task cmw789… rendered into my Downloads folder.",
    ],
  },
  {
    id: "create",
    title: "Create tasks",
    intro:
      "Needs a Read & write token. Repo defaults from the Repositories page (branch, what happens after the task completes, priority, effort, model, provider, labels, budgets, team…) apply to anything you don't specify; anything you do specify wins. " +
      "Tasks created over MCP start disabled in the backlog, so nothing runs until you start them (start_task, or enable them on the board); " +
      "ask for them to start right away and the assistant passes autoStart: true. " +
      "start_task on a recurring task works like its Run now button: it creates and queues one new run of the schedule (the schedule itself, " +
      "paused or not, and its run count stay as they are), so it's an easy way to try out a new recurring job. " +
      "A started task normally waits for a free slot. Ask for it to start immediately and the assistant passes immediate: true: that one run skips the queue, " +
      "the concurrency limits, its schedule and any retry wait, while approvals, budgets and provider limits still apply. " +
      "It's refused while the task depends on one that hasn't finished.",
    prompts: [
      "Create a task on https://github.com/acme/web.git to add rate limiting to the /login endpoint, and open a PR when it's done.",
      "Create a high-priority task to upgrade Next.js in acme/web and start it right away.",
      "Break \"migrate the billing service from REST to gRPC\" into 4–5 tasks that run one after another, and show me the plan before creating them.",
      "Schedule a task for tomorrow 9am UTC to regenerate the API client in acme/sdk.",
      "Run the weekly dependency-report recurring task once now so I can check its output.",
      "Start the login hotfix task immediately, ahead of everything in the queue.",
      "Look at the TODO comments in this file and create one task per TODO against our repo.",
    ],
  },
  {
    id: "edit",
    title: "Edit and steer tasks",
    intro:
      "update_task changes fields of a queued or finished task; send_task_message steers one that's running (or re-runs a finished one with new instructions).",
    prompts: [
      "Bump the priority of the dark-mode task to urgent and add the label \"ux\".",
      "Rewrite the description of task cmw789… so it also covers the mobile layout.",
      "Tell the running migration task to skip the legacy tables.",
      "Move every pending task labelled \"experiment\" to the backlog.",
      "Cancel the task that's refactoring the auth module. I've changed my mind.",
      "Re-run all tasks that failed yesterday with a rate-limit error.",
    ],
  },
  {
    id: "review",
    title: "Review tasks",
    intro:
      "The assistant reads the task's description, logs, PR summary, test plan and CI state, then you decide. 'Approve' moves it to Done; 'request changes' re-runs the agent on the same branch with your feedback.",
    prompts: [
      "Review everything in In Review, oldest first, and tell me which look safe to approve.",
      "Review task cmw123…: did it fully do what was asked? Check the logs for skipped tests.",
      "Approve task cmw123… with the note \"merged manually\".",
      "Request changes on task cmw123…: add unit tests for the new validator and handle empty input.",
    ],
  },
  {
    id: "review-only",
    title: "Review work done elsewhere",
    intro:
      "create_task with reviewOnly: true makes a review-only ticket: a reminder to review work that was already done " +
      "somewhere else, such as a commit pushed by hand or from another agent session. It goes straight to In Review, " +
      "never runs an agent and spends no tokens. The description says what to review and why (e.g. the commit message); " +
      "reviewMetadata holds the repo (a saved repo or any Git URL), branch, commit SHAs (7–40 hex chars, stored as given) " +
      "and an optional PR link, all optional and editable later with update_task. list_tasks finds it by commit SHA or PR URL. " +
      "review_task approve moves it to Done; request_changes is refused because there's no agent run to continue, so " +
      "create a normal task on the referenced branch instead.",
    prompts: [
      "I just pushed 65948886 to develop on git@github.com:acme/web.git. Create an In Review ticket so I remember to review it, using the commit message as the description.",
      "Add commit a1b2c3d4 and PR https://github.com/acme/web/pull/42 to review ticket cmw123….",
      "Which task is about commit 65948886?",
      "Approve the review ticket for the executive summary change.",
    ],
  },
  {
    id: "repositories",
    title: "Manage saved repositories",
    intro:
      "list_repositories returns every saved repo with all of its task defaults (null when unset). add_repository " +
      "saves a new one (the alias defaults to the repo name) and refuses a repo that's already saved, even in its " +
      "other SSH/HTTPS form; update_repository changes only the fields you name, and null clears one; " +
      "remove_repository drops the saved entry but never touches tasks or their history. list_repositories also " +
      "returns recentRepositories: repos used by tasks in the last 90 days that were never saved (saved: false, " +
      "with lastUsedAt and lastBranch, the 20 most recent), so a repo you've worked on before can be found by name; " +
      "they have no task defaults until you save them.",
    prompts: [
      "Save git@github.com:acme/api.git as a repository; tasks on it should open a PR against develop.",
      "Cap acme/web at one task running at a time and give its tasks the label \"frontend\".",
      "Clear the default model on the billing repo so it uses the provider's default again.",
      "The repo moved to https://github.com/acme-inc/web.git. Update the saved one.",
      "Remove acme/legacy from my saved repositories.",
    ],
  },
  {
    id: "providers",
    title: "Change AI provider settings",
    intro:
      "list_providers shows every AI provider connection with the models it offers, and update_provider changes one: " +
      "its default model (defaultModel: one of the connection's models, or null for the provider's own default), " +
      "name, enabled, isDefault (making one the default unsets the previous default; the only default can't be unset), " +
      "inSmartPicker and usageCapPercent. Only the fields you pass change, with the same rules as Settings → AI. " +
      "Credentials (API keys, sign-ins, certificates) are never returned and can't be changed through MCP.",
    prompts: [
      "Switch my Claude subscription connection's default model to claude-opus-5-6.",
      "Make the API key connection the default provider.",
      "Keep the Codex connection out of the Smart Provider Picker.",
      "Cap my Claude subscription at 80% of each usage window.",
    ],
  },
  {
    id: "repo-memory",
    title: "Repo memory",
    intro:
      "Every saved repository has a memory of short lessons (\"run pnpm lint before committing\") learned in the " +
      "background when a review requests changes, when work is approved after changes, or when a failed task is fixed. " +
      "The most relevant are added to each new task on the repo within a token budget. list_repo_memory reads them; " +
      "add_repo_memory, update_repo_memory (edit, pin, archive) and delete_repo_memory manage them. Turn memory off for " +
      "a repo with update_repository memoryEnabled: false.",
    prompts: [
      "What has the agent learned about acme/api so far?",
      "Add a lesson to acme/web: UI uses shadcn/ui, don't add MUI. Pin it.",
      "Archive the acme/api lesson about yarn: we use pnpm now.",
    ],
  },
  {
    id: "user-preferences",
    title: "Your output preferences",
    intro:
      "A small profile (at most 15 short sentences) of how you like the agents' outputs written: commit messages, PR " +
      "titles and descriptions, final summaries, tone, and things to always or never include. It's learned in the " +
      "background from review feedback about style, task messages that state a standing preference and PR titles or " +
      "descriptions you edit, and a newer preference replaces an older one it conflicts with. Only the relevant ones are " +
      "added to each task within a small token budget (~200 by default). list_user_preferences reads the profile; " +
      "add_user_preference, update_user_preference (also switches preferences on/off or changes the budget) and " +
      "delete_user_preference manage it. MCP tokens use the shared profile; the in-app assistant uses yours.",
    prompts: [
      "What do you know about how I like my PRs and commit messages?",
      "From now on, always keep summaries to three bullets.",
      "Delete my preference about emoji, and turn preference learning off.",
    ],
  },
  {
    id: "rule-suggestions",
    title: "Turn repeated feedback into rules",
    intro:
      "When you request the same kind of change on three different tasks (the threshold is configurable), it's suggested " +
      "as a permanent rule: a drafted one-line rule, your original comments with their tasks, and where it should live: " +
      "the repo's default context when it's about one repo, a skill when it spans repos or is a how-to, or your output " +
      "preferences when it's about style. Grouping is keyword-based and free; a fast model only drafts the rule once a " +
      "group is big enough. list_rule_suggestions reads them; accept_rule_suggestion applies one (edit the rule or " +
      "destination first if you like), dismiss_rule_suggestion stops it coming back unless the feedback keeps growing, " +
      "and snooze_rule_suggestion hides it for a while or changes the threshold.",
    prompts: [
      "Are there any rules you'd suggest from my review feedback?",
      "Accept the lint suggestion, but word it as 'Run pnpm lint and pnpm test before pushing.'",
      "Dismiss the suggestion about button colours, and raise the threshold to 4.",
    ],
  },
  {
    id: "voice",
    title: "Write in your voice",
    intro:
      "The built-in Voice skill is a one-page guide to how you write: tone, formality, length, openers, sign-offs, " +
      "phrases to use and avoid. It's added automatically to tasks that write external communication (emails, blog posts, " +
      "support replies, social captions): tasks labelled external-comms, or detected from their title and description " +
      "and then labelled, so you can see it; the no-voice label opts a task out. start_voice_onboarding returns about ten " +
      "questions and asks for 3–5 writing samples; draft_voice_skill turns the answers into a draft (save: true stores " +
      "it). When you edit text written for you, learn_voice_from_edit diffs the before and after and proposes one concise " +
      "rule, which waits in the Inbox until you approve it. Request-changes feedback on a labelled task is learned from " +
      "the same way. get_voice shows the text, its size against the one-page limit and the changelog; update_voice edits " +
      "it and rollback_voice restores an earlier version. It's built in, so it can't be deleted.",
    prompts: [
      "Set up my voice. Ask me the onboarding questions.",
      "I rewrote your draft email like this: … Learn from it.",
      "Show my Voice changelog and roll back the last learned rule.",
    ],
  },
  {
    id: "suggested-tasks",
    title: "Suggested tasks from agents",
    intro:
      "Agents propose to-do tasks when work needs your go-ahead before it starts. To have a repository's work " +
      "proposed regularly, create an agent with that repository, a goal and a schedule (create_agent). Repositories " +
      "have no scans of their own. Each proposal has a title, agent-ready instructions, why it's worth doing, a size " +
      "(XS–L), a category and the agent that proposed it. list_task_proposals reads them (filter by status, repoUrl or " +
      "agentId); accept_task_proposal turns one into a task for that agent and queues it at once (start: false leaves it in the backlog, " +
      "title/description edit it first); dismiss_task_proposal declines it with an optional reason. In the app they wait on the agent's page, under Approvals, not in the Inbox. To have one changed first, use Request changes there " +
      "(decide_inbox_item with id proposal:<id> and reply): it's rewritten with your feedback and comes back for you to check before anything runs. Proposals left by " +
      "the old per-repository scans can still be accepted or dismissed.",
    prompts: [
      "Create an agent that keeps acme/api's dependencies up to date and proposes the upgrades weekly.",
      "What tasks have my agents suggested this week?",
      "Accept the dependency upgrade suggestion and start it; dismiss the docs one: we're rewriting the README.",
    ],
  },
  {
    id: "agents",
    title: "Goal-driven agents",
    intro:
      "An agent is a long-lived team member with a goal (and an optional numeric success metric) that owns its own tasks. " +
      "You don't have to list repositories: the agent works out which of your saved and recently used ones it needs from its goal, " +
      "or you can limit it to some by name or URL. " +
      "A repository you list can carry the agent's own branches: baseBranch (what its tasks and planning start from), afterCompletion " +
      "(branch, target, main or pr) and targetBranch, for example baseBranch and targetBranch both 'agent-work' with afterCompletion 'target'. They " +
      "apply to every task the agent gets unless the task sets its own; anything unset uses the repository's saved default, and so " +
      "do agents without a repository list. A branch you name must already exist: if it doesn't, the task fails with a message " +
      "naming the branch and the agent rather than using another one. On update_agent, a repository you keep in the list keeps its " +
      "settings, fields you leave out are unchanged and null clears one; existing tasks keep their branches. " +
      "create_agent sets its goal, instructions, connectors (the MCP servers from Settings → MCP Servers its runs get, by id or name, " +
      "even one switched off for other tasks), an optional team for the tasks it creates, a cron " +
      "schedule and/or triggers (one of its tasks finished or failed, one of its proposals was decided), optional token limits per " +
      "cycle, per week and per goal (agents have no money limits), and how many tasks one cycle may create (3 by default). It never runs " +
      "continuously: each wake is one short cycle. A cheap triage call on the fast model reads a compact summary (goal, memory, " +
      "open to-dos, recent outcomes) and only when there is work does a read-only planning run on the strong model decide the " +
      "next actions: tasks it queues itself, or proposals for you to approve. The planning run starts straight away: it doesn't wait for, or use up, a repository's concurrency limit or the global concurrent tasks setting (the tasks it creates do). With requireTaskApproval (\"Ask me before creating tasks\" on the agent's page) every task it plans waits for you too. Proposals and planned tasks are on the agent's page, under Approvals, and only become tasks, and start, once you approve them; list_task_proposals lists them, with the branch each would start from and where its work would go. Token limits are hard: once one is " +
      "reached the agent stops, its queued tasks are parked and it shows as blocked until you raise the limit and set it active. " +
      "give_agent_task hands an agent one specific task that starts right away, without a cycle, using its instructions, memory, " +
      "repositories and team (also on the agent's page, under Give it a task); wake_agent runs a cycle now; pause_agent stops its wakes and resume_agent starts them again (a blocked agent only once its " +
      "limits allow it); set_agent_metric records the metric's current value with a note; list_agent_cycles pages through its " +
      "cycles with the cost of each, and get_agent with cycles: true shows what each cycle saw and did. After a cycle with something to report the agent sends a short update to your Inbox; a cycle that found nothing new sends none. list_tasks and create_task " +
      "take an agentId to see or assign the tasks an agent owns. update_agent changes any of these settings; its connectors takes a " +
      "new list or { add, remove } to attach or detach some. list_mcp_servers lists the configured servers with their ids, URLs, " +
      "auth status and the agents they're attached to, never their credentials. grant_agent_secret and revoke_agent_secret give " +
      "an agent's runs a Vault secret (as an env var) or take it away; list_secrets and get_agent show secret names only, never " +
      "values. Agent runs connect to this same MCP server with a per-run token " +
      "tied to their task, so a run can't update, resume, wake, give tasks to or delete its own agent, set branches for any agent, edit its memory, change approval rules " +
      "or decide approvals, and no agent run can attach MCP servers or grant or revoke secrets for any agent; those calls are " +
      "refused. Memory is kept small: " +
      "pinned facts you write (update_agent_memory) and learned notes the agent saves itself: a cycle, or its runs with propose_memory_note, add a note or correct one of its own (noteId), " +
      "and it counts from the next cycle. Each one is listed in the cycle's actions and you can edit or delete it on the agent's Memory tab. With requireMemoryApproval " +
      "(\"Ask me before saving memory notes\" on the agent's page) a note only counts once you approve it there. " +
      "Notes are capped in total size (one that doesn't fit is refused, never made room for) and forgotten after a number of days unused (60 by default). get_agent_memory " +
      "shows both, the size against the cap and the exact block each cycle starts with. " +
      "Each cycle also sees your feedback on its recent work: whether you approved a task yourself (or it was only marked done " +
      "automatically), how many times you asked for changes, your latest review comments, merged PRs and why you dismissed its " +
      "proposals (quick reasons such as \"Wrong topic\" or \"Already done\", or your own words). About once a week " +
      "(selfReviewEnabled, on by default) the agent reviews that feedback and may suggest edits to its own instructions or " +
      "learned notes, each with an explanation and links to the evidence; review_agent_now runs one right away. Changes to the instructions, " +
      "and note changes that loosen a restriction, wait in the Inbox with a before/after diff until you approve them (decide_agent_suggestion, optionally with " +
      "edited text). Other note changes are applied right away, or wait too with requireMemoryApproval on. They never touch the goal, budgets, permissions, approval rules, connectors, secrets, repositories, " +
      "schedule or pinned facts, and one that would loosen a rule is flagged. list_agent_reviews shows the reviews and " +
      "suggestions; list_agent_instruction_versions and restore_agent_instructions show and bring back earlier versions of the " +
      "instructions. Task runs can't approve suggestions or restore versions.",
    prompts: [
      "Create an agent that keeps acme/api's docs complete: wake weekdays at 9, at most 2 million tokens a week, and wake it when one of its tasks fails.",
      "Wake the docs agent now and tell me what it decided.",
      "Why is the growth agent blocked? Raise its weekly token limit and resume it.",
      "Pause the docs agent until Monday, and tell me what its last five cycles cost.",
      "The docs agent's metric is now 33. Record it with a note that I counted it by hand.",
      "Pin a fact on the billing agent: use the Stripe connector for anything about payments.",
      "Attach the social-media-manager MCP server to the growth agent and give it the stripe-api-key secret.",
      "What has the docs agent's self-review suggested this week? Show me the diff before I approve anything.",
    ],
  },
  {
    id: "inbox",
    title: "Work through your Inbox",
    intro:
      "list_inbox returns everything waiting for you and what your agents report, urgent items first, then newest first, updates last: runs that flagged their result for you, team stages to approve, tool requests, actions approval rules stopped, " +
      "edits agents suggest to their own instructions and your assistant-chat actions waiting for Approve / Reject, each with the agent, task " +
      "or conversation it comes from, its workload and repos, a summary, the full content, whether you've read it and the actions it offers, plus needsYou " +
      "(how many need a decision), unread and counts by type. Filter by type (approval, flagged, proposal, review, question, update), agent, task, workload, repo or unread. " +
      "Agents' updates (type update) are one or two sentences an agent sends after a cycle with something to report, or a note that a cycle failed or its budget ran out. " +
      "Only the latest one per agent is listed; they count as unread but never in needsYou, and there is nothing to approve: decide_inbox_item with reject dismisses one. " +
      "Older ones, and each cycle's full summary, are in list_agent_cycles. " +
      "Finished tasks stay in the In Review column rather than the Inbox; type review lists them. " +
      "What an agent asks for on its own page isn't in the Inbox either: tasks it proposes or plans are under Approvals (list_task_proposals) " +
      "and memory notes waiting for your approval under Memory (get_agent_memory, update_agent_memory). Their ids, proposal:<id> and memory_note:<id>, still work with get_inbox_item and decide_inbox_item. " +
      "get_inbox_item reads one item in full (the complete draft or stage output, its agent and task, and which decisions need feedback) without " +
      "marking it read. " +
      "list_agents and get_agent show each agent's live status (Working, Idle, Needs you, Blocked) and what waits for your decision (waiting: approvals, memoryNotes, other), each item counted once; inboxCount is how many of those are in the Inbox. decide_inbox_item carries out one " +
      "decision exactly like the Inbox's buttons: approve (Approve, Retry, Mark done, Accept, Mark as dealt with), reject (Request changes, Decline, " +
      "Dismiss) or reply (a message to the task's agent, or changes you want to a proposal), with optional feedback (required for change requests and replies). A chat action " +
      "is approved or rejected exactly like its card in the chat (it runs and the result goes back into that conversation); the assistant can't " +
      "approve its own prepared actions, and neither can a task run, nor can one dismiss an agent's update. In the " +
      "assistant chat a decision asks you first. A task's own run can never decide its own items (or any item from its agent): " +
      "decide_inbox_item, approve_team_stage, decide_tool_request, review_task and decide_approval_request refuse it.",
    prompts: [
      "What's in my inbox?",
      "What have my agents reported? Dismiss the updates I've read.",
      "Show me the full draft reply the support agent wants to send.",
      "Approve the docs agent's pending stage, and mark the two finished review tasks done.",
      "What's unread in my inbox for the api repository?",
      "Decline the whisperx tool request and tell the agent to use the existing transcription instead.",
    ],
  },
  {
    id: "chats",
    title: "Pick up an assistant chat",
    intro:
      "Give your client a chat id from the Chat page (or ask it to find one with list_chats: your recent chats with their title, where " +
      "they were started, when they were last active and whether a reply is running) and it can carry on that conversation. get_chat " +
      "reads it: the turn state (a reply running, or how the last one ended, with its error), a readable transcript (your messages, the " +
      "assistant's replies and a one-line summary of each tool it called), the actions waiting for your Approve / Reject and the names " +
      "of attached files. Long chats come back a page at a time, newest first, with a clear note about what was left out. " +
      "send_chat_message (Read & write) adds a message and starts the assistant's reply exactly as if you'd typed it on the Chat page, on " +
      "the chat's last-used connection, model and effort; the client then reads the reply with get_chat, and both show up on the Chat page. " +
      "A message is refused while a reply is already running. Sending never approves anything: bulk or destructive actions the assistant " +
      "prepares still wait for you in the chat or the Inbox. The tools reach the chats of the account that created the token or approved " +
      "the OAuth sign-in; task and agent runs can't use them, and the assistant can't send messages to chats itself.",
    prompts: [
      "Open chat cmabc123 and tell me where it got to.",
      "In my chat about the release, ask the assistant to also create the changelog task, then show me its reply.",
      "Which of my assistant chats have actions waiting for approval?",
    ],
  },
  {
    id: "recent",
    title: "Recent tasks and pins",
    intro:
      "list_recent returns your recent tasks: pinned tasks first, then the most " +
      "recently updated ones, each with its status word (Running, Needs you, In review …), whether it needs you, its repo or " +
      "workload, whether it's pinned, when it was last updated and what kind of output it has. pinnedOnly lists just the " +
      "pins; limit sets how many (default 9). pin_item keeps a task at the top of this list " +
      "and unpin_item puts it back; both are safe to repeat. Pins belong to the signed-in user in the assistant chat; MCP " +
      "tokens share the app's pins.",
    prompts: [
      "What have I been working on recently? Which of those need me?",
      "Pin the billing docs task so it stays at the top of my recent tasks.",
      "Unpin everything that's done.",
    ],
  },
  {
    id: "approvals",
    title: "Set approval rules",
    intro:
      "Approval rules make risky actions wait for you: pushing straight to a protected branch, posting publicly, sending an " +
      "external message, a task estimated over a cost, or a run using stored secrets, globally or per agent (an agent rule " +
      "covers its tasks in every repository it works in; there are no per-repository rules). list_approval_rules shows them; create_approval_rule, update_approval_rule and delete_approval_rule change them. " +
      "list_approval_decisions is the audit log of every request a rule raised and how it was decided, and " +
      "decide_approval_request approves one or rejects it with a reason the agent gets.",
    prompts: [
      "Require my approval before the release agent pushes anything to main.",
      "Any task estimated over $5 should wait for me, except the docs agent, which may spend up to $15.",
      "What did I approve or reject this week, and why?",
    ],
  },
  {
    id: "teams",
    title: "Manage agent teams",
    intro:
      "Needs a Read & write token for changes. create_team makes a team and, in the same call, its whole pipeline: " +
      "members run in the order you give them, each with its own instructions, and requiresApproval pauses the " +
      "pipeline after that stage until you approve it. Each member can also set its own effort and a model tier " +
      "(fast, balanced or strong), never a model id, so the team works on any provider; unset, a stage inherits " +
      "the task's. list_providers shows which model each tier runs on per connection. A team can be tagged with a workload (e.g. video) so it only " +
      "runs those tasks. list_teams shows every team with its member ids; get_team returns one team's full, " +
      "untruncated instructions, so the assistant reads them before editing with update_team_member. " +
      "add_team_member, remove_team_member and reorder_team_members (every member id, in the new order) change the " +
      "pipeline; update_team renames a team, changes its workload or makes it the default. delete_team refuses while " +
      "unfinished tasks use the team, because they'd run as a single agent instead; the assistant tells you which, " +
      "and only deletes anyway (force) if you say so.",
    prompts: [
      "Create a video team with three stages: Selects (needs my approval), Editor, Grader, with sensible instructions for each.",
      "Make the Prep stage of my vlog edit team run on the fast model tier at low effort.",
      "Show me the full instructions of the Editor stage in my video team, then tell it to keep cuts under three minutes.",
      "Move the Tester before the Reviewer in the Coding team.",
      "Make the Research team the default.",
      "Delete the old Planner → Coder team if nothing queued is using it.",
    ],
  },
  {
    id: "files",
    title: "Browse, upload to and tidy Files, the Library and plugin tools",
    intro:
      "Read-only tokens are enough. list_files lists a folder in Files (the top level by default: Agent tools, Task " +
      "outputs and your own folders; 'Agent tools/Library' for the Library) with paging and an optional recursive " +
      "walk, search_files finds a file by name anywhere, get_file_info shows one item's details (for a Library file, " +
      "its description, the workloads it's offered to and who saved it) and read_file reads a text file. " +
      "list_agent_tools lists the plugin downloads and approved packages with their status, and get_plugin_status " +
      "says whether each workload plugin is ready, which tools it's still missing and what each worker reported. " +
      "Any file they return can be downloaded with get_download_url's fileId. With a write token, create_folder makes " +
      "a folder by path (missing parents too) and upload_files sends files from your machine into a folder: it " +
      "returns one curl script that uploads them all in chunks, resumes if re-run, and adds each file to the folder " +
      "as soon as it arrives. move_file renames or moves a file or folder, and delete_file permanently deletes one (a " +
      "folder only when empty unless recursive: true); protected items and the system folders (Task outputs, Agent " +
      "tools) are refused. There's no undo, so the assistant should confirm with you first. Protecting stays in the " +
      "Files page.",
    prompts: [
      "What's in my Files? Show the top level.",
      "List the Library and tell me what each file is for.",
      "Find the file called take_2.m4a and give me a download link.",
      "Make a folder Footage/2026-12 Lisbon and upload every .MP4 in ~/Videos/Lisbon into it.",
      "Read the notes.md in my Clients/Acme folder.",
      "Rename the folder 'Florida 2026' to 'Florida-2026'.",
      "Delete the empty folder Footage/old-tests.",
      "Is the Video plugin ready? If not, which tools are missing?",
      "Which agent packages failed to install, and why?",
    ],
  },
  {
    id: "docs",
    title: "Ask about the Task Manager itself",
    intro:
      "Any token works. The assistant reads these docs with get_docs, so it can answer setup questions and write integration code against this deployment.",
    prompts: [
      "How do I point my LangChain app at the Task Manager's OpenAI-compatible endpoint?",
      "Write a Python script that creates a task through the REST API and waits for it to finish.",
      "Which of my providers can do tool calling through the OpenAI-compatible API?",
    ],
  },
];

export const MCP_DOC = {
  title: "MCP Server",
  intro:
    "The Task Manager speaks the [Model Context Protocol](https://modelcontextprotocol.io), so AI assistants like " +
    "Claude Code, Claude Desktop, Cursor and VS Code can work with your tasks directly: ask questions about them, " +
    "create and edit them, start or cancel runs, steer running agents, and review the results, all from a chat.",
  transport: "Streamable HTTP, stateless, JSON responses.",
  auth:
    "OAuth 2.1 sign-in (authorization code + PKCE, dynamic client registration), or `Authorization: Bearer tm_mcp_…` " +
    "with a token from [Settings → MCP](/settings/mcp).",

  oauthIntro:
    "Clients that support MCP's OAuth sign-in (Claude Code, Claude Desktop, Codex, VS Code, Cursor and others) need " +
    "nothing but the server URL. The first time they connect, the server answers `401` and points them at its OAuth " +
    "metadata; the client registers itself, opens your browser on a consent page here, and you choose **Approve** with " +
    "Read only or Read & write access. No token to copy, and the client refreshes its access on its own.",
  oauthNotes: [
    "**Claude Code**: after `claude mcp add`, run `/mcp`, select `task-manager` and choose **Authenticate**. The browser " +
      "opens on this app's consent page.",
    "**Claude Desktop custom connectors** are connected from Anthropic's cloud, so the Task Manager must be reachable " +
      "over public HTTPS. For a server on localhost or your LAN, use the `mcp-remote` config instead; it runs the sign-in " +
      "on your machine.",
    "**Codex**: `codex mcp add` with a URL offers to sign in straight away; `codex mcp login task-manager` (re)does it " +
      "any time. Older Codex versions need `experimental_use_rmcp_client = true` in `~/.codex/config.toml` for HTTP servers.",
    "Each approved client shows up in [Settings → MCP](/settings/mcp) with an **OAuth** badge. Change its access or " +
      "disconnect it there, like any token. Access tokens last an hour and are refreshed automatically; a client that " +
      "hasn't connected for 30 days has to sign in again.",
    "The consent page has no login of its own: like the rest of the app, anyone who can open it can approve. Keep the " +
      "app on a trusted network or behind your own authentication proxy.",
  ],
  oauthEndpoints: [
    ["Protected resource metadata", "`/.well-known/oauth-protected-resource/api/mcp` (RFC 9728)"],
    ["Authorization server metadata", "`/.well-known/oauth-authorization-server` (RFC 8414)"],
    ["Client registration", "`POST /api/oauth/register` (RFC 7591)"],
    ["Authorization", "`/oauth/authorize` (code flow, PKCE `S256` required)"],
    ["Token", "`POST /api/oauth/token` (`authorization_code`, `refresh_token`)"],
    ["Revocation", "`POST /api/oauth/revoke` (RFC 7009)"],
    ["Scopes", "`mcp:read`, `mcp:write`; the consent page has the final say"],
  ],
  tokenSectionIntro:
    "For clients without OAuth support, scripts, or when you'd rather manage credentials yourself.",

  tokenIntro:
    "Go to [Settings → MCP](/settings/mcp), name the token after the client that will use it (e.g. \"Claude Code – " +
    "laptop\") and choose its access:",
  tokenAccess: [
    ["Read only", "Only the read tools are visible: search and inspect tasks, logs, output files, the Files section (including the Library and agent tools), plugin status, repos, teams (with their full member instructions), stats and these docs. Perfect for asking questions: it can't change anything."],
    ["Read & write", "Adds the tools that create, edit, start, cancel, message, review and delete tasks, and that save, update and remove repositories."],
  ],
  tokenNote:
    "The token is shown once. Copy it straight away. You can change a token's access or revoke it at any time; the " +
    "change applies to the client's next request. MCP tokens and REST API keys are separate: one never works in place " +
    "of the other. A token acts for the account that created it (an OAuth client for the account that approved it): " +
    "its chat tools reach that account's assistant chats.",

  connectIntro:
    "Replace `tm_mcp_YOUR_TOKEN` with your token. The URL below already points at this deployment. (Creating a token " +
    "in Settings shows these snippets with the token filled in.)",
  connectNotes: [
    "**Claude Code**: add `--scope user` to make the server available in every project, or `--scope project` to share " +
      "it via `.mcp.json` (don't commit the token; use an env var such as `${TASK_MANAGER_TOKEN}` in the header instead).",
    "**Claude Desktop**: uses the `mcp-remote` bridge (needs Node.js). Restart Claude Desktop after editing the config.",
    "Your client must be able to reach this server. If the Task Manager runs on a private network or localhost, run " +
      "the client on the same machine/network (or behind your VPN).",
  ],

  checkIntro:
    "In Claude Code run `/mcp`. The `task-manager` server should show as connected with its tools. Then just ask:",
  checkExample: "> What tasks are waiting for my review?",
  checkOutro:
    "The token's \"Last used\" time in Settings → MCP updates on every request, which is a quick way to confirm the " +
    "client is really talking to the server.",

  examplesIntro: "You talk to your assistant in plain language; it picks the tools. Some things to try:",
  promptsIntro:
    "The server also ships ready-made workflows. In Claude Code they appear as slash commands, e.g. " +
    "`/mcp__task-manager__review_task cmw123…`; other clients list them in their prompt/attachment menu.",
  toolsIntro: (reads: number, writes: number) =>
    `${reads} read tools available to every token, plus ${writes} write tools for Read & write tokens. Read-only ` +
    "tokens don't see write tools at all. Changing settings is deliberately not exposed.",

  connectedTitle: "Servers you connect",
  connectedIntro:
    "It also works the other way round. MCP servers you add in [Settings → MCP Servers](/settings/mcp-servers) (analytics, " +
    "monitoring, your website's admin tools) can be used by agent runs and by the assistant on the [Chat page](/chat). Ask " +
    "\"is my website getting visitors?\" and it finds the right server, queries it and answers in the chat. For longer " +
    "work it still creates a task.",
  connected: [
    "Every server that is switched on is available, with the sign-in or credentials saved for it. Changes in Settings apply to the next question.",
    "Tools the server marks as read-only run straight away. Any other tool waits on an **Approve / Reject** card that shows the " +
      "server, the tool and everything that will be sent. [Rules](/docs/approvals) can make the chat ask more often, never less.",
    "The assistant never sees the credentials, and they are hidden if a server repeats them in an answer. Credentials shorter than " +
      "8 characters can't be recognised, so avoid those.",
    "If a server is offline, slow or needs signing in again, the assistant tells you which one and where to fix it.",
    "Each call opens a new connection, so a choice made in one call (such as switching workspace) isn't kept for the next. Very long " +
      "answers are cut, and pictures aren't shown.",
    "Local (stdio) servers are started where the app itself runs, so their command must be installed there as well as on the worker.",
    "Only chats you start on the Chat page can do this. Slack threads, assistant webhooks and messages sent by another MCP client can't.",
  ],

  security: [
    "Only a SHA-256 hash of each token is stored; the token itself is shown once, at creation.",
    "Use one token per client/device so you can revoke one without disconnecting the rest.",
    "Prefer **Read only** unless you want the assistant to change tasks. Write tools that cancel, delete or re-run work are " +
      "marked destructive, so well-behaved clients ask before calling them.",
    "Anything an agent run can do, a write token can trigger: tasks run with the Git, provider and tool access " +
      "configured in Settings. Treat write tokens like a password.",
    "Serve the app over HTTPS when clients connect across a network, since the token travels in a header.",
    "OAuth clients get short-lived (1 hour) access tokens plus a rotating refresh token; only hashes of both are " +
      "stored. Approving is the only way an OAuth client gets access; registering one grants nothing on its own.",
  ],

  troubleshooting: [
    ["401 / “Invalid or revoked MCP token”", "Check the token was copied in full and hasn't been revoked. The header must be exactly `Authorization: Bearer tm_mcp_…`"],
    ["OAuth sign-in doesn't start", "Make sure no `Authorization` header is configured for the server: a client with a header never tries OAuth. Also check the client can fetch `/.well-known/oauth-protected-resource/api/mcp`; a reverse proxy must forward `/.well-known/*` and the `Host`/`X-Forwarded-Proto` headers."],
    ["Consent page says “Unknown client_id”", "The client registered against a different server (or the database was reset). Remove the server from the client and add it again so it re-registers."],
    ["OAuth client keeps asking to sign in again", "It was disconnected in Settings → MCP, or hadn't connected for 30 days. Approve a new sign-in."],
    ["“This MCP token isn't linked to an account”", "Sign-in is required and the token was created before tokens remembered their account (or its account was deleted). Create a new token in Settings → MCP while signed in, or disconnect the OAuth client there and approve a new sign-in."],
    ["“That's a REST API key”", "`tm_live_…` keys are for the REST API. Create an MCP token under Settings → MCP."],
    ["Write tools missing / “token is read-only”", "Switch the token to Read & write in Settings → MCP, then reconnect the client so it re-fetches the tool list."],
    ["Client can't connect at all", "Run the cURL snippet from the same machine as the client. If that fails, the client can't reach the server (firewall, VPN, localhost)."],
    ["Tasks are created but never run", "The worker process must be running alongside the app (`npm run worker`). Created tasks wait as pending until it picks them up."],
    ["Claude Desktop shows the server as failed", "Make sure Node.js/npx is installed and on PATH, then fully restart Claude Desktop. Its MCP logs are under Settings → Developer."],
  ],
};

export interface McpDocsDefinitions {
  // Only the documentation fields are read, so any context type will do.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: McpToolDefinition<any>[];
  prompts: McpPromptDefinition[];
}

/** Markdown heading text of a tool's block in the tools reference. */
function mcpToolHeading(t: Pick<McpToolDefinition<unknown>, "name" | "title" | "access">): string {
  return `\`${t.name}\`: ${t.title} (${t.access})`;
}

/**
 * Anchors for the sub-sections of /docs/mcp that have their own id on the page (each use case
 * and each tool), keyed by heading markdown, so docs search can jump straight to them.
 * Keep in sync with the ids in src/app/docs/mcp/page.tsx.
 */
export function mcpSubAnchors(defs: McpDocsDefinitions): Record<string, string> {
  return {
    "Read tools": "tools-read",
    "Write tools": "tools-write",
    ...Object.fromEntries(MCP_USE_CASES.map((uc) => [uc.title, `examples-${uc.id}`])),
    ...Object.fromEntries(defs.tools.map((t) => [mcpToolHeading(t), `tool-${t.name}`])),
  };
}

export function mcpDocsMarkdown(origin: string, defs: McpDocsDefinitions): string {
  const d = MCP_DOC;
  const reads = defs.tools.filter((t) => t.access === "read");
  const writes = defs.tools.filter((t) => t.access === "write");
  const toolBlock = (t: McpToolDefinition<unknown>) => {
    const params = schemaParams(t.inputSchema);
    return mdDoc(
      `#### ${mcpToolHeading(t)}`,
      t.description,
      params.length > 0 && mdTable(
        ["Argument", "Type", "Required", "Description"],
        params.map((p) => [`\`${p.name}\``, p.type, p.required ? "yes" : "", p.description]),
      ),
    );
  };

  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      mdList([`Endpoint: \`${mcpEndpoint(origin)}\``, `Transport: ${d.transport}`, `Auth: ${d.auth}`]),
      "## Setup",
      `### Option 1: Sign in with OAuth (recommended)\n\n${d.oauthIntro}`,
      ...mcpOAuthClientSnippets(origin).map((s) => `**${s.label}** (${s.where})\n\n${mdCode(s.code)}`),
      mdList(d.oauthNotes),
      mdTable(["OAuth endpoint", "Path"], d.oauthEndpoints),
      `### Option 2: Use an access token\n\n${d.tokenSectionIntro}`,
      `#### Create an access token\n\n${d.tokenIntro}`,
      mdTable(["Access", "What it allows"], d.tokenAccess),
      d.tokenNote,
      `#### Connect your client\n\n${d.connectIntro}`,
      ...mcpClientSnippets(origin).map((s) => `**${s.label}** (${s.where})\n\n${mdCode(s.code)}`),
      mdList(d.connectNotes),
      `### Check it works\n\n${d.checkIntro}`,
      mdCode(d.checkExample),
      d.checkOutro,
      "## Examples",
      d.examplesIntro,
      ...MCP_USE_CASES.map((uc) => mdDoc(`### ${uc.title}`, uc.intro, mdList(uc.prompts.map((p) => `“${p}”`)))),
      "## Built-in prompts",
      d.promptsIntro,
      mdTable(
        ["Prompt", "Access", "Description", "Arguments"],
        defs.prompts.map((p) => [
          `\`${p.name}\``,
          p.access ?? "read",
          p.description ?? "",
          (p.arguments ?? []).map((a) => `${a.name}${a.required ? "" : " (optional)"}`).join(", "),
        ]),
      ),
      "## Tools reference",
      d.toolsIntro(reads.length, writes.length),
      "### Read tools",
      ...reads.map(toolBlock),
      "### Write tools",
      ...writes.map(toolBlock),
      `## ${d.connectedTitle}`,
      d.connectedIntro,
      mdList(d.connected),
      "## Security",
      mdList(d.security),
      "## Troubleshooting",
      mdTable(["Problem", "Fix"], d.troubleshooting),
    ),
    origin,
  );
}

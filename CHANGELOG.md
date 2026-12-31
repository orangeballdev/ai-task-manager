# Changelog

What's new in AI Task Manager, newest first. This file is published as the
[What's new](https://aitaskmanager.orangeball.dev/changelog/) page on the website,
and the latest entries appear on the homepage.

Only customer-facing changes belong here: new features, visible behaviour changes and
user-noticeable fixes. Each entry is a `## YYYY-MM-DD · Title` heading, a one-paragraph
summary (shown on the homepage and in the feed), then optional detail. Link docs pages
as root paths, e.g. `/docs/teams`.

## 2026-12-31 · Start a task immediately

When something can't wait, start it immediately: the task begins within seconds, ahead of the queue, even when all your task slots are busy. Nothing that's already running is stopped.

- Use "Start immediately" on the task page or on the task's card on the board. It also works for tasks in the backlog, scheduled for later or waiting to retry.
- It applies to that one run. Your limits and the task's priority stay as they are.
- Approvals, budgets and provider limits still apply, and a task that depends on an unfinished one can't be started this way.
- If another task is running on the same repository, you're asked first. Tasks that push to the same branch now always keep each other's commits: if their changes conflict, the later task stops with a clear message instead of overwriting anything.
- Your assistant can do it too: see the [MCP guide](/docs/mcp).

## 2026-12-31 · Daily backups, and agents locked out of your data

Agents, and everything they run, can no longer open AI Task Manager's database, its encryption keys or another task's files. The system itself enforces it, so it holds even if an agent finds out where they are. The database is also backed up every day, so you can go back if something goes wrong.

- Agents can write in their own workspace, their home folder and the temp folder. The rest of the machine is read-only or closed to them.
- Connections from agents to the usual database ports (Postgres, MySQL, Redis, MongoDB and others) are refused. If your agents need one, change the list with `AI_TASK_MANAGER_AGENT_BLOCKED_PORTS`.
- Agents only get the environment variables they need. Name any others in `AI_TASK_MANAGER_AGENT_ENV`, or store them as a secret and give the task access.
- This needs Linux 5.19 or later, and 6.7 or later for the database ports. Elsewhere tasks still run, and their log says they aren't isolated. Set `AI_TASK_MANAGER_AGENT_ISOLATION` to `required` to stop them instead.
- The last 7 daily backups are kept, plus one a week for the 4 weeks before. In Docker they are in `/data/backups`. Restore one in Settings → Data → Backup & Restore, and keep a downloaded copy somewhere else too: backups are on the same disk as the database.

## 2026-12-31 · Agents keep their own memory notes

Agents now save what they learn and correct notes that are out of date without asking you each time. If you'd rather approve every note first, turn that back on in the agent's settings.

- Each saved or corrected note is listed in the cycle's actions, and you can edit or delete it on the agent's Memory tab.
- Pinned facts stay yours: an agent can't add, change or delete them.
- The size limit still applies. A note that doesn't fit isn't saved, and the cycle says why.
- Changes the weekly self-review makes to notes are applied too, unless one loosens a restriction. Changes to an agent's instructions always wait for you.
- The agents you already have work this way from now on. Notes that were waiting for approval keep waiting until you decide.
- The setting is "Ask me before saving memory notes". It's also in the assistant, the API and the [MCP server](/docs/mcp#examples-agents).

## 2026-12-27 · Give an agent its own branch

An agent can now start from and push to its own branch in a repository, while your own tasks keep using the repository's usual one. Its work stays separate until you decide to merge it.

- Set the base branch, what happens after completion and the target branch beside the agent's repositories. Anything you leave unset follows the repository's defaults, and a branch set on a task still wins.
- When an agent asks you to approve a task, you now see which branch it starts from and where the finished work goes.
- If the branch you chose doesn't exist, the task stops and tells you, instead of using another one.
- You can also set it from the assistant, the API and the [MCP server](/docs/mcp#examples-agents).

## 2026-12-23 · The assistant can use your connected servers

Ask the assistant a question like "is my website getting visitors?" and it now looks up the answer itself in the servers you've connected, such as your analytics, monitoring or website admin tools. Before, it had to create a task for that.

- Looking things up happens straight away. Anything that could change something waits for you to approve or reject it, showing the server, the tool and what will be sent.
- Every MCP server switched on in Settings is available, using the sign-in you already set up. Your credentials are never shown in the chat.
- If a server is offline or needs signing in again, the assistant tells you which one and what to do.
- It works in chats you start on the Chat page, not in Slack or webhook chats. See [Servers you connect](/docs/mcp#connected-servers).

## 2026-12-23 · Short updates from your agents in the Inbox

Your agents now tell you what they found or did in one or two sentences, right in your Inbox. You only hear from them when there is something worth knowing, and each update links to the full details.

- An update can also say that an agent hit a problem or stopped because it used up its budget.
- There is nothing to approve: read it, open it or dismiss it. Updates sit below the items that need a decision and aren't counted as needing you.
- Only the latest update from each agent is listed. Older ones are in the history on the agent's page.
- Assistants connected to the [MCP server](/docs/mcp) can list and dismiss them too.

## 2026-12-23 · One tidy folder per task, one subfolder per version

When you ask for changes to a task's files, each round is now saved in its own version folder inside the task's folder. Every version is complete and file names stay the same, so the newest folder always has everything you need and nothing earlier is lost.

- Files that didn't change are carried over into the new version, and large ones don't take up extra space.
- Outputs sent to a storage bucket are split into the same version folders.
- Outputs you already have stay where they are.
- See [Files](/docs/files) for how versions work.

## 2026-12-23 · Agent requests show up in one place

Tasks an agent suggests and notes it wants to remember no longer fill up your Inbox. Each request now waits in one place, on the agent's own page, and is counted once.

- Suggested and planned tasks are on the agent's Approvals tab.
- Notes it wants to remember are on its Memory tab.
- The Agents page and its badge still show which agents need you, with a link to each request.
- Everything else stays in the Inbox, including risky actions waiting for approval and edits agents suggest to their own instructions.
- Assistants connected to the [MCP server](/docs/mcp) can still list and decide all of them.

## 2026-12-22 · Attach files to a skill

Skills can now carry files as well as text: reference pictures, templates, scripts, PDFs or anything else. Every agent that uses the skill gets them, so you can show it what you want instead of describing it.

- Add files when you create or edit a skill on the Skills page, and mention them by name in the instructions.
- Skills synced from a Git repository bring along the other files in their folder.
- Up to 25 MB a file, and 100 files or 100 MB a skill.
- Assistants connected to the [MCP server](/docs/mcp) can read, add and remove a skill's files too.

## 2026-12-22 · Ask for changes to a task an agent suggests

You can now ask for changes to a task an agent suggests, instead of only approving or dismissing it. Say what you want different, and the rewritten version comes back to your Inbox for you to check before anything runs.

- The revised suggestion shows what changed, and you can ask for changes as often as you like.
- If it can't be rewritten, it comes back unchanged with the reason.
- Rewrites count towards the agent's token limits.

## 2026-12-22 · Finished tasks no longer fill up your disk

The repository copies that finished tasks leave behind are now removed automatically after a day, so you no longer have to delete tasks to get disk space back. The tasks, their logs and their files stay.

- A follow-up on a finished task clones the repository again. Copies holding work that was never pushed are kept.
- Choose how long to keep them, or free the space straight away, in Settings → Data → Disk Space.
- Deleting an agent's tasks no longer lowers its recorded token usage, so its budgets hold.
- Agents also remember the outcome of recently deleted tasks, so they don't repeat finished work.

See [Files](/docs/files).

## 2026-12-22 · Runs can flag a result that needs you

A task can now flag its result for your attention, so an important finding reaches you even when the run changed no code. A daily health check that spots a serious problem, or can't read its monitoring data, lands in your Inbox instead of sitting unseen in Done.

- Flagged runs show in the Inbox with the reason, the run's result and a link to the task, urgent ones first, until you mark them as dealt with.
- The task stays in In Review on the board until then, with a "Needs attention" or "Urgent" badge.
- If the same scheduled task raises the same problem again while it's still open, the existing item is updated instead of a new one appearing every day.
- Email and Slack notifications say when a run was flagged.
- Agents are told to flag only what you need to know or do. Flagging can't approve anything or start other work.

See [Flagged runs](/docs/approvals#flagged).

## 2026-12-22 · A scheduled tasks page that scales to dozens of jobs

The Scheduled tab now groups your recurring tasks by project in a compact table, so you can see at a glance what runs next, what runs today and whether the last run of each job worked, even with 50 or more schedules.

- Schedules read in plain English ("Daily at 08:30", "Thursdays at 10:00"), with the cron expression and the server's time zone on hover.
- Each project's header shows how many schedules it has, how many are on, the next run, and a warning when a latest run failed or is waiting for approval. Collapse the ones you don't need; the page remembers.
- Search by name and filter by project, on/off or "needs attention". Filters are kept in the link, so Back and shared links work.
- An Agenda view lists the runs coming up in the next 7 days, day by day, across projects.
- Select a whole project to switch it off, run it or edit it in one go. "Select all" only picks what the filters show.
- New and deleted schedules appear without reloading, and phones get compact two-line rows.

## 2026-12-22 · Run a recurring task now from MCP, the API and the chat

You can now start a recurring task on demand from Claude Code or any other MCP client, the REST API or the assistant chat, just like the Run now button. It's the quickest way to try out a new scheduled job without making a one-off copy of it.

- Each start creates one new run of the schedule and queues it. Paused schedules stay paused, and the next scheduled run and run count don't change.
- Manual and scheduled runs now get exactly the same settings from the recurring task, including its reference files, priority, effort and smart provider choice.
- An agent that needs your approval to create tasks can't use this to start a recurring task.

See [MCP](/docs/mcp) and the [REST API](/docs/api).

## 2026-12-22 · Continue assistant chats from Claude Code and other MCP clients

Give Claude Code, Cursor or any other MCP client the id of a chat from the Chat page and it can read the conversation, add a message and read the assistant's reply. The message and the reply also show up on the Chat page.

- A client can list your recent chats, so you don't need the id. Long chats come back a page at a time, newest first.
- A message is answered on the chat's usual AI connection, model and effort. Actions that need your approval still wait for you in the chat or the Inbox.
- Tokens and OAuth sign-ins now remember which account created or approved them, and only reach that account's chats. If sign-in is required, create a new token or reconnect older OAuth clients before using chats over MCP. Task and agent runs can't use these tools.

See [MCP](/docs/mcp) for the tools.

## 2026-12-22 · Suggested tasks now live in the Inbox

The separate Suggested tasks page is gone. Everything your agents propose waits in your Inbox with your other approvals, so there is one place to decide.

- Approve a proposal to start it, or dismiss it with an optional reason. Older proposals from the removed repository scans are in the Inbox too.
- To edit a proposal first, add it to the backlog or look back at past decisions, ask the assistant or use the [API](/docs/api).

## 2026-12-22 · Agents learn from your feedback

Agents now see how you reacted to their recent work, and once a week they can suggest improvements to their own instructions and notes. Nothing changes until you approve it in your Inbox.

- Each cycle sees whether you approved a task yourself or it was only marked done automatically, how often you asked for changes, your latest review comments and merged pull requests.
- When you dismiss a proposal you can pick a quick reason (Wrong topic, Not worth it, Already done, Wrong timing) or write your own. Dismissing without a reason is still one click.
- The weekly self-review shows each suggestion as a before/after diff with the evidence behind it. You can approve it, edit and approve, or reject it with a reason. A suggestion that would loosen one of your rules is clearly flagged. You can turn the review off or run one now from the agent's Self-review tab.
- Every change to an agent's instructions is kept as a version you can restore.
- Learned notes are now forgotten after a number of days unused (60 by default) instead of a number of cycles. Upgrading doesn't remove any notes.

See [MCP](/docs/mcp) for the matching tools.

## 2026-12-22 · An Inbox for decisions only

Your Inbox now holds only what is waiting for your decision. Finished tasks no longer appear there: they stay in the In Review column until you have time to look at them.

- An agent says "Needs you" only when it really is waiting for you, not because it finished something.
- Each agent's page has an Approvals tab with everything that agent is waiting on you for.
- Requests to act through a connected service are easier to read: what happens if you approve or reject, then every detail in its own field.
- An agent that must ask before creating tasks can now also ask to schedule a follow-up.

## 2026-12-21 · Approve an agent's tasks before they run

You can now have an agent ask before it creates any task. Each task it plans waits in your Inbox with its full instructions, and only runs once you approve it.

- Turn on "Ask me before creating tasks" when you create or edit an agent. It's off by default.
- Approving an agent's own suggestion now starts it straight away too, instead of leaving it in the backlog.
- Dismiss a task with a reason and the agent sees it the next time it plans.
- Tasks you give the agent yourself still start right away.

## 2026-12-21 · Agents ask before acting through your connections

When an agent wants to change something through a connected service, such as replying to a support ticket or publishing a post, the app now blocks the call and shows you exactly what it would do. Nothing happens until you approve it in your Inbox.

- On by default for every task and every MCP server. Looking things up still works without asking.
- An approval covers that one call, once. If the agent changes a word, it asks again.
- Trust a tool? Choose "Always allow this tool" on its request, or add an "Allowed" rule under Rules & Permissions.
- Agents no longer receive the credentials of your MCP servers, and ignore MCP servers configured in a repository's own files.

See [Approval rules](/docs/approvals).

## 2026-12-21 · Give an agent a one-off task

You can now hand an agent a specific task whenever you like, from its page or by asking the assistant. It starts right away, using what the agent already knows: its instructions, memory, repositories and team.

- Ask the assistant for a task and it checks your agents first: if one suits the work, that agent gets it, otherwise it creates a regular task.
- On the agent's page, use "Give it a task". In the chat, say something like "have the docs keeper fix the README in the api repo".
- It works on paused agents too, and counts toward the agent's token limits.
- Also available over [MCP](/docs/mcp) and the REST API.

## 2026-12-21 · Give agents MCP servers and secrets from the assistant

The assistant and the MCP server can now attach MCP servers to an agent and grant it Vault secrets, so you no longer have to set these up by hand. An agent's runs get the servers attached to it, even one you've switched off for every other task.

- Ask for it in plain words, e.g. "attach the analytics MCP server to the growth agent and give it the stripe-api-key secret". The assistant asks you to approve first.
- Agents never see secret values or server credentials, and an agent's own runs can't change these settings.
- See the [MCP server guide](/docs/mcp) for the tools.

## 2026-12-21 · A home for scheduled tasks

Tasks now has Board, List and Scheduled tabs, so you can see what's due to run in one place.

- Scheduled shows one-off tasks waiting for their time as well as your recurring tasks.

## 2026-12-21 · Connectors are switched off for now

The built-in Gmail, Google Calendar, Google Drive and Notion connectors are no longer available, because each one needed you to register your own OAuth app first. Tasks and agents that used them still run, but without access to those accounts.

- To give agents other tools, add an MCP server in Settings → MCP Servers.
- If you had connected an account, disconnect it in Settings → Vault to delete the stored sign-in.
- The [Vault](/docs/connectors) for API keys and other secrets works as before.

## 2026-12-21 · One navigation bar

The second sidebar is gone, so every page has more room. Everything it held is now in the icon bar on the left, and your agents have their own page.

- Inbox, Assistant and Agents show a count on their icon when something needs you.
- Task list, Analytics, Teams and Webhooks are under More. On phones the menu shows every item with its name.

## 2026-12-21 · Agents work out their own repositories

You no longer have to paste repository URLs when you create an agent. Describe the goal and the agent picks the repositories it needs from your saved and recently used ones, as the Assistant does.

- This also applies to existing agents that had no repositories set. To keep an agent to certain repositories, list them by name or URL.

## 2026-12-21 · The app opens on the Assistant, and a tidier Inbox

The app now opens on the Assistant, where you describe a goal and have it turned into tasks, instead of a separate Home page. And the Inbox filters fit on one line.

- Prefer another start page? Pick it in Settings → General → Home page, such as the task board.
- The Inbox has All and Unread tabs, with type, workload, repository and sender in a single Filter menu that only lists what's in your Inbox.

## 2026-12-21 · Claude Opus 5.6 and Claude Sonnet 5.6

Claude Opus 5.6 and Claude Sonnet 5.6 are now in the model pickers, and Opus 5.6 is the new default for the assistant and for strong-tier work in the smart model picker and teams. They cost the same as the 5.5 models they replace, and both default to Medium effort.

- Connections and tasks pinned to Opus 5.5 or Sonnet 5.5 keep running on them; pick 5.6 in Settings → AI to move over.
- The Claude CLI needs a release that knows the new models. An older CLI warns and carries on with the model you picked.

## 2026-12-21 · Agents own proposals, connectors and guardrails, not repositories

Saved repositories no longer have default connectors, scheduled suggested-task scans or their own approval rules. Proposing work, choosing connected accounts and setting guardrails now live on agents, which already have repositories, connectors, a schedule, budgets and their own rules.

- Every repository rule that asked for approval became the same rule on each agent working in that repository, plus a global rule, so nothing became less protected. Settings → Rules & Permissions shows once what was converted. Narrow or delete a converted global rule if it's too broad.
- Suggestions your agents make still appear in Suggested tasks and the Inbox. Suggestions left by the old repository scans can still be accepted or dismissed.
- New tasks get connectors from the task, its agent or the workload default. Existing tasks keep theirs.
- See [/docs/approvals](/docs/approvals).

## 2026-12-21 · Chat approvals in your Inbox, Inbox filters and unread items

Actions the assistant is waiting for you to approve now show up in your Inbox next to everything else, and the chat makes them much harder to miss. The Inbox can also be filtered by workload and repository, and works like an email inbox: new items are unread until you open them.

- Approve or reject a chat action from the Inbox and it runs exactly as if you'd clicked the card in the chat. The result appears in the conversation, and an action can never be decided twice.
- In the chat, each pending action is a clearly marked "Needs your approval" card after the assistant's reply. Several actions from one reply are grouped into a single checklist with Approve all and Reject all, and a bar above the reply box shows how many are waiting.
- Filter the Inbox by workload, repository or unread items. Filters are kept in the link, so you can bookmark or share a filtered view.
- Opening an item marks it as read but keeps it in the Inbox until you decide it. Mark items unread again with `u`, or mark everything as read. The Inbox badge counts unread items.

## 2026-12-21 · Assistant replies keep going when you leave the chat

The assistant now finishes its reply on the server even if you navigate away, close the tab or lose your connection. Come back to the conversation, from any tab or device, and you'll see the finished reply, or the reply still streaming live from where it is.

- Conversations with a reply in progress show a spinner in the chat list, and you get a notice when one finishes while you're elsewhere in the app.
- Approve / Reject cards prepared while you were away are waiting for you.
- Only Stop cancels a reply. Messages you send while one is running are queued and go out when it finishes.
- If the server restarts mid-reply, the conversation says it was interrupted and offers Retry.

## 2026-12-21 · Dark mode

The app now has a dark theme, on by default. Choose Light, Dark or System (follows your device) in Settings → General → Appearance; Home, the assistant chat and every other page follow it.

## 2026-12-21 · Secrets vault: API keys for agents without pasting them into tasks

Store API keys and other secrets in an encrypted vault and grant them to the tasks and agents that need them. Agents get them as environment variables at run time; the value never appears in the prompt, the task or the logs.

- Add secrets under Settings → Connectors & Vault. Values are encrypted at rest and can be replaced but never shown again.
- Grant a secret to one task, to an agent (all its tasks) or to a recurring task. Pass `secrets` when creating a task through the API.
- Every task log line is cleaned of the run's secrets, including their base64 and URL-encoded forms, and of common token formats.
- Turn on "Ask before every use" to approve each run in the Inbox, or cover secrets with approval rules (`vault:<name>`). Every use and change goes in the access log.
- Prefer a connector when one exists: with a connector the agent never holds the token at all.
- Guide: /docs/connectors

## 2026-12-21 · Assistant chat: pending approvals you can't miss

When the assistant prepares something that needs your approval, it no longer gets lost as the conversation scrolls on. A bar above the chat input lists every action still waiting, with Approve and Reject right there, and the Assistant entry in the sidebar shows an orange count from any page.

- Each approval card shows its state and when it happened: Waiting for your approval, Approved, Rejected, Failed or Expired. Decided cards shrink to a single line.
- "Jump to" scrolls to the original card and highlights it.
- Pending chat approvals also count toward the Inbox badge, and the Inbox links to the chat that holds them.
- An action left waiting for 7 days expires and can't be approved any more. Ask the assistant to prepare it again.

## 2026-12-21 · Agents: pause, resume, metrics and cycle costs from MCP and the API

Agents can now be fully managed from an AI assistant or a script. Pause and resume an agent, record the latest value of its success metric with a note, and page through its cycles with the cost of each. Tasks can be assigned to an agent when you create them, and you can list the tasks an agent owns.

- New MCP tools: `pause_agent`, `resume_agent`, `set_agent_metric` and `list_agent_cycles`. Matching REST endpoints: `POST /api/v1/agents/{id}/pause`, `/resume` and `/metric`, and `GET /api/v1/agents/{id}/cycles?compact=true`.
- Resuming a blocked agent only works once its budget allows it. Raise the budget first. In the assistant chat, resuming asks for your approval.
- `create_task`, `create_tasks` and `POST /api/v1/tasks` accept an `agentId`, and `list_tasks` and `GET /api/v1/tasks` can filter by it.
- Agents can't change their own settings. When an agent's task connects to this app's MCP server, it gets a short-lived token tied to that task, not your own token. The task can't raise its agent's budget, unblock, wake or delete the agent, edit its memory, or change approval rules. It also can't approve its own requests.
- Guide: /docs/mcp

## 2026-12-21 · Approval rules: you decide on risky actions

Set rules that make risky actions wait for you: pushing straight to main, posting publicly, sending an email or support reply, running a task estimated over a dollar amount, or using a stored secret. When a rule applies, the task pauses and your Inbox says exactly what will happen and why; approve and it carries on, reject with a reason and the agent gets it.

- Rules can be global (Settings → Rules & Permissions), per repository or per agent (their Rules & Permissions tabs). The most specific rule wins, so a repository or agent can be exempted from a global rule.
- An approval covers exactly what you saw: the same email, the same post, the next push. An approved push goes out as-is without running the agent again.
- Every request and decision is kept in an audit log, and rules and decisions are available over the REST API and MCP.
- Guide: /docs/approvals

## 2026-12-21 · Your Voice: tasks that write like you

A new built-in Voice skill describes how you write, and tasks that produce emails, blog posts, support replies or social captions get it automatically, so their drafts sound like you. Set it up in a few minutes by answering about ten questions and pasting a few things you've written. After that it keeps learning from the edits you make.

- Skills → Voice has a guided setup: questions about tone, formality, length, openers, sign-offs and phrases to use or avoid, plus 3–5 writing samples, then a one-page draft you can edit.
- Tasks that look like external communication are labelled `external-comms` and get your voice. Add the label yourself to opt a task in, or add `no-voice` to leave it out.
- When you rewrite text a task wrote, or request changes on it, the difference becomes one short proposed rule (for example "Shorter sentences; never open with 'I hope this finds you well'"). Nothing changes until you approve it in the Inbox.
- The skill stays short, and you get a warning once it grows past about a page. Every change is versioned with a changelog, and you can roll back to any version. Voice is built in, so it can't be deleted by accident.
- The MCP server can run the same setup and learning: `start_voice_onboarding`, `draft_voice_skill`, `learn_voice_from_edit`, `get_voice`, `update_voice` and `rollback_voice`.

## 2026-12-21 · Agent memory: pinned facts and approved notes

Agents now have a small, deliberate memory. Pin the facts an agent must always know, such as which connector to use or your brand colours, and approve or discard the lessons it proposes to remember. Everything else, like task history and logs, stays out of memory and is looked up when needed.

- Each agent page has a Memory tab: see, edit and delete pinned facts and learned notes, approve waiting notes, and watch a size meter against the agent's memory cap.
- Learned notes only count once you approve them in the Inbox. Their total size has a hard cap (2,000 tokens by default), and a note the agent doesn't use for a number of cycles (10 by default) is forgotten. You can change both limits.
- Memory is also available from the REST API and the MCP server (`get_agent_memory`, `update_agent_memory`, `propose_memory_note`).

## 2026-12-21 · An Inbox you can act on, and live agent status

The Inbox now collects everything that needs you in one place: team stages waiting for approval, tool requests, finished work to review and proposals from your agents. Approve, reject or reply right from the list, without opening each task.

- Every item shows where it came from (the agent or task), what it is and when it arrived, with the action that fits it: Approve, Retry, Mark done, Accept, Request changes, Decline or Dismiss. Approve and Reject wait a few seconds with Undo before they take effect.
- On wide screens (1280px and up) the Inbox opens as a split view: the list on the left and the selected item in full on the right, with its context and a reply box. Switch between list and split at any time; the app remembers your choice. Use j/k or the arrow keys to move and Enter to open.
- Agents now show a live status dot everywhere they appear: Working, Idle (with the next wake), Needs you (something of theirs is in your Inbox) or Blocked (over budget, a failed cycle or a connector that isn't connected).
- The Inbox is also available from the REST API and the MCP server. `list_inbox` returns how many items need you, by type. `get_inbox_item` (and `GET /api/v1/inbox/{id}`) shows one item in full, including which decisions need feedback. `decide_inbox_item` asks you first in the assistant chat. `list_agents` and `get_agent` show each agent's live status and how many Inbox items it has.
- Agents can't approve their own work. A task's run can't decide its own Inbox items or anything its agent produced. That covers team stages, tool requests, reviews and approval requests, whichever MCP tool it uses.

See [the MCP server](/docs/mcp) and [the REST API](/docs/api) docs.

## 2026-12-21 · Agents that work toward a goal

You can now create agents: long-lived team members with a goal, a way to measure success and optional token limits, that plan and queue their own tasks. Each time an agent wakes, on a schedule, when one of its tasks finishes or fails, or when you press "Wake now", it takes a quick look at its goal, its notes and how its recent tasks went, and decides the next one to three things to do.

- A cheap first check on a fast model decides whether there's anything to do; the stronger model only plans when there is.
- An agent queues tasks it owns, or proposes riskier ones for you to accept in the Suggested inbox. Its tasks use its repositories, connectors and, optionally, a team.
- Optional token limits per cycle, per week and for the whole goal are hard limits: when one runs out the agent stops and shows as blocked until you raise it. There are no dollar limits; what each cycle cost is still shown.
- Every cycle is recorded with what the agent saw, what it did and what it cost. Agents can be managed from the Agents page, the REST API and the MCP server.

See [the MCP server](/docs/mcp) and [the REST API](/docs/api) docs for the agent tools and endpoints.

## 2026-12-21 · A new look: left-hand navigation and a Home page

The app has a calmer, lighter design with navigation on the left: an icon rail for jumping between workloads, Files, Skills, Repositories and Settings, and a sidebar with your Inbox, Tasks and the tasks you worked on most recently. A new Home page asks "What should your agents work on?": describe a goal, pick the workload and repository, and the assistant turns it into tasks.

- **Inbox** lists every task that needs you, either waiting for a decision or finished and ready to review, with a count in the sidebar.
- **Recent** on the Home page shows real previews of what tasks produced: designs, videos, reports and pull requests with their +/- line counts. Pin the ones you keep coming back to: pins are saved to your account, so they follow you to every device, and pins you made earlier in this browser are moved over automatically.
- Your recent tasks and pins are also available to AI assistants and scripts: the MCP tools `list_recent`, `pin_item` and `unpin_item`, and `GET /api/v1/recent` with `POST`/`DELETE /api/v1/recent/{taskId}/pin`. Guide: /docs/mcp
- Press ⌘K (Ctrl-K) anywhere to jump to a page, a recent task or an action.
- The board has workload filter chips, and each workload icon in the rail opens the board filtered to it.
- Collapse the sidebar to the icon rail when you need room. On phones everything moves into a menu drawer.
- Home is the new default start page. Choose another in Settings → General.

## 2026-12-21 · Webhooks that hand events to the assistant

A webhook can now pass its event to the Chat assistant instead of creating a fixed task. GitHub, Sentry, CI or your own scripts post an event, and the assistant decides what to do with it: it finds the right repository, writes the task, creates one per repository, or starts it, without anyone needing to approve.

- Your instructions per webhook, for example "for Sentry errors in logs-saas, create a fix task and start it".
- Guardrails per webhook: which actions are allowed (destructive ones stay off by default), a cap on tasks per event and a rate limit.
- Signed deliveries only (GitHub's signature works as is). The call returns at once, and retried deliveries run only once.
- Every run is saved as a Chat conversation marked Webhook, with its tool calls and auto-approved actions, and its tasks are labelled `webhook`. See [Webhooks](/docs/webhooks).

## 2026-12-20 · The Chat assistant comes to Slack

The Slack bot now runs on the same assistant as the Chat page. Ask it in a DM or with an @mention to create tasks across your repositories, start or cancel them, or answer questions about them. Bigger changes wait for you to click Approve in Slack.

- Each Slack thread is one conversation: reply in the thread to follow up. It also appears on your Chat page, marked Slack.
- Creating several tasks, cancelling or deleting, and repository or team changes show Approve and Reject buttons with the same summary as the Chat page. Only the person who asked (or an approver you name) can click them.
- With sign-in on, the bot acts as the account matching your Slack email, so tasks are yours and use your SSH keys.
- Task and download links open your app, and the thread hears when its tasks finish.
- Existing Slack setups keep their tokens and provider settings. Add the new scopes and turn on Interactivity, as described in the [Slack guide](/docs/slack).

## 2026-12-20 · Suggested tasks: agents propose work for your repositories

Opt a repository in and an agent scans it every week, read-only, then suggests a few worthwhile to-dos: TODO comments, outdated dependencies, missing tests, bugs, security issues, dead code, missing docs or small UX fixes. Accept the ones you want and they go straight into your backlog.

- Switch on **Suggest tasks** for a repository on the Repositories page. You can change the schedule (weekly on Monday mornings by default) and the most suggestions per scan (5 by default), or click **Scan now** to run one straight away.
- Each suggestion comes with ready-to-run instructions, why it's worth doing, a rough size and a category. Accept it to add it to the backlog, accept and start it, edit it first, or dismiss it with a reason that later scans take into account.
- Work that's already a task, already suggested or recently dismissed isn't suggested again.
- Scans never commit or push. They use the repository's provider and budget defaults, and their cost shows up in your stats.
- Manage suggestions on the new Suggested tasks page, through the REST API, over MCP or in the chat assistant.

## 2026-12-20 · Repeated review feedback becomes a permanent rule

When you ask for the same kind of change on three different tasks, it's offered as a permanent rule, with your original comments and a suggested home. Accept it, and the agents follow it from then on without being told again.

- A rule about one repository goes in that repo's default context. One that spans repositories, or is a reusable how-to, goes in a skill (new or existing). One about output style goes in your preferences. You can edit the wording and the destination before accepting.
- Similar feedback is spotted for free. A fast model only drafts the short rule once a group of comments reaches the threshold, which you can change.
- Accepted rules are merged without duplicating what's already there, and you're warned when a repo's default context gets long. Dismissed suggestions stay away unless the feedback keeps piling up, and you can snooze one for later.
- Manage suggestions on the new Suggestions page, through the REST API or over MCP.

## 2026-12-20 · Agents learn how you like PRs, commits and summaries

Agents now remember your style ("use conventional commits", "keep the summary to three bullets", "no emoji"), learned from your feedback, and apply it to every later task in every repo, so you stop correcting the same formatting.

- Learned in the background only when your review feedback or a message is about style, when you tell the assistant a preference, or when you edit a PR title or description the agent wrote. Code feedback is ignored and costs nothing.
- A small profile of at most 15 preferences: a newer one replaces an older one it conflicts with. Each task gets only the relevant ones (commit and PR preferences only when it pushes code), in about 200 tokens at most.
- View, edit, add or delete preferences, or switch them off, in Settings → Preferences, the REST API, MCP or the in-app assistant. Each task's page shows the tokens injected and what learning cost.

## 2026-12-20 · Repo memory: agents learn from your reviews

Agents now remember short lessons about each repository ("run pnpm lint before committing", "the UI uses shadcn, don't add MUI"), learned from your reviews, and later tasks on that repo get the relevant ones automatically, so you stop repeating the same feedback.

- Lessons are learned in the background only when a review requests changes, when work is approved after changes, or when a failed task is fixed, using the cheapest model on a small input.
- Each task gets at most a small, configurable token budget of lessons (default 400 tokens, Settings → AI). Each task's page shows how many lesson tokens it used and what the learning cost.
- View, edit, pin, archive, delete or add lessons, or switch memory off, per repository on the Repositories page, or through the REST API and MCP tools.

## 2026-12-20 · Connect Gmail, Google Calendar, Google Drive and Notion

Agents can now work with your own accounts: connect Gmail, Google Calendar, Google Drive and Notion in Settings → Connectors, pick which ones a task may use, and agents can search and read your mail, events, files and pages. Handy for research digests, competitor monitoring and weekly reports.

- Read-only by default. Creating drafts, sending email, adding calendar events, uploading to Drive and editing Notion pages each need their own opt-in.
- Choose connectors per task in the form, the REST API or MCP (`connectors`), with defaults per workload and per saved repository.
- Every call the agent makes is recorded in the task's log, with write actions highlighted. Your tokens are stored encrypted and never handed to the agent.
- See [Connectors](/docs/connectors) for setup and an example weekly report.

## 2026-12-20 · Preview a task's output files on its page

Tasks that write files now show an Output files panel beside the task details, so you can browse the output folder and preview a file (documents, data, images, video, audio, PDFs and HTML designs) without leaving the task.

- Expand a preview for comfortable reading, download any file, or jump to the folder in Files.
- While a task is running, the panel lists what the agent has written so far and keeps itself up to date.
- See [Files](/docs/files).

## 2026-12-20 · Steadier subscription usage figures

Claude subscription usage in Provider Health now stays up to date far more reliably: the app checks Anthropic's usage service much less often, backs off properly when it's told to slow down, and shows each connection's own "updated 4 min ago · next update in 3 min" line instead of a rate-limit error.

- Figures that are only a few minutes old are no longer flagged; an amber note appears only when they're genuinely out of date, with when the next attempt will be made.
- Each connection also shows the tokens and estimated cost its tasks used in the last 5 hours and 7 days, as recorded by the app, so there are useful numbers even when the usage service is unavailable.

## 2026-12-20 · Manage your chat history

You can now clean up the Chat page's history: delete every chat at once, delete chats you haven't used in 7, 30 or 90 days, or have old chats deleted automatically.

- Open the history menu beside "New chat" in the chat sidebar. Every deletion asks for confirmation first and removes the chats' messages and attached files; tasks they created are kept.
- "Auto-delete chats" is off ("Never") by default. When you pick a number of days, chats you haven't used for that long are deleted whenever the chat list loads. The setting is per account.
- Single chats can still be deleted from their ⋯ menu; deleting the chat you have open switches to a new one.

## 2026-12-19 · Turn GitHub issues into tasks that open a pull request

The GitHub integration can now pick up issues: label an open issue (`ai-task` by default) and the task manager creates a task for it, does the work, opens a pull request that closes the issue, and comments on the issue with the pull request and a summary of the change.

- Turn it on in Settings → Integrations → GitHub → Issues → tasks. It watches the same repositories as pull request review, on the same schedule, and needs no webhooks.
- Only labelled issues are picked up. In a private repository any labelled issue runs. In a public one, issue templates and Actions can add labels too, so the label only counts when it was added by someone with write access, and only if the issue wasn't edited afterwards. Otherwise the issue gets one comment saying why, and a maintainer can remove and re-add the label to approve the current text. The access token also needs Metadata: read for these checks.
- Each issue gets one task, shown with its status in the integration's list.
- The issue gets a comment when its task starts (optional) and when it ends: the pull request, or why there isn't one. Add your own instructions for every issue task, such as "always add tests".

## 2026-12-19 · A wider Chat column

The Chat conversation and composer now use more of the screen on laptops and wide monitors: the column grows from 768px to 1024px on laptop-width screens and to 1088px on wide ones, with the message list, composer and disclaimer kept aligned. Code blocks, tables and approval cards use the full width, while running text keeps a comfortable line length. Phones and narrow windows look the same as before.

## 2026-12-19 · See what the Chat assistant costs in Analytics and OpenTelemetry

Analytics has a new Chat tab showing how much the Chat assistant is used and what it costs, kept apart from task runs: tokens and cost over time, conversations and messages, tool calls, how often you approve or reject its confirmation cards, errors and response times, per provider, model and user. With OpenTelemetry on, every chat turn is also exported as traces and metrics tagged `chat`.

- The Overview's "Token Spend by Source" now shows chat next to task runs and the API proxy.
- Only counts, names and outcomes are recorded, never what you wrote. Settings → Observability → "Record chat content" (off by default) adds the chat's prompts and tool arguments to telemetry.

## 2026-12-19 · Chat can now do everything the MCP server can

The Chat assistant now has the same tools as the built-in MCP server, so it can read task logs, message a running agent, review finished work, find and open task output files and anything in Files, and change saved repository defaults, teams and skills. Changes that affect future tasks or can't be undone still wait for you to approve them.

- Ask it for a task's output files and it gives you download links, including files the task wrote that aren't in Files yet.
- Changing a repository's defaults (for example "push logs-saas to develop after completion"), deleting tasks or files, and editing teams or skills show an Approve / Reject card first.

## 2026-12-19 · Tasks no longer hang on stuck background jobs, and output files are kept when a task stops early

A task whose agent left a background command running (a headless browser render, a dev server) no longer sits In Progress until the task timeout: after a grace period, 10 minutes by default, the leftover processes are stopped and the task finishes on the agent's result. Files the agent already wrote to its output folder now show up under Files → Task outputs even when the task is cancelled, fails or times out.

- Change the grace period in Settings → AI → "Background task grace period".
- Cancelling or timing out a task now stops everything the agent started, including child processes such as browser renderers.
- An unfinished run's output is replaced by the next run's output instead of being saved as another copy.

## 2026-12-19 · Smart provider tasks move off a rate-limited provider straight away

When a provider hits its rate limit, tasks using the Smart Provider Picker now go to the provider it ranks next, not just the oldest connection that's free. That covers new tasks, retried tasks and team pipelines, and it now holds even when Auto-Switch Provider is turned off. If every provider is rate-limited, smart tasks wait and then start as soon as any provider frees up, without waiting for the reset they were scheduled for.

## 2026-12-18 · Docker installs use about half the memory

A Docker Compose install now runs two long-lived containers instead of three, and the background worker starts without its extra build tooling, so an idle install uses roughly 400–500 MB less memory. Nothing changes in how tasks or the Slack bot behave.

- The Slack bot now runs inside the worker container instead of a container of its own. Set `AI_TASK_MANAGER_INTEGRATIONS=false` to turn it off completely if you don't use Slack.
- When updating by hand, run `docker compose pull && docker compose up -d --remove-orphans` so the old Slack container is removed. Left running, it would answer Slack alongside the worker. The installer already does this.

## 2026-12-18 · Chat with an assistant that runs your tasks

A new Chat page lets you ask for work in plain language: the assistant looks up your tasks and repositories, answers questions about them, and creates, edits, starts or cancels tasks for you, including one task per repository for requests like "rename CLAUDE.md to AGENTS.md on all my repos". It replaces the old Chat tab on the New Task page.

- Replies stream in as they're written, show each step the assistant takes, and link to every task it creates.
- Creating several tasks, editing several, or cancelling one waits for you to approve or reject it.
- Attach text, code, data files, images or PDFs to a message (drag, paste or the paperclip) and the assistant reads them.
- Conversations are kept in a sidebar and are private to your account.
- Chat runs on the same AI provider as your tasks: the smart provider pick when that's on, otherwise your default provider. That includes Claude and Codex subscriptions, Anthropic API and OpenAI-compatible connections.
- Pick the provider, model and thinking effort for a conversation right in the message box. The effort levels offered match what the chosen provider supports.

## 2026-12-17 · Model tier and effort per team stage

Each stage of a team can now run on a faster or stronger model, and at its own effort, without tying the team to one AI provider. Give a mechanical prep stage the Fast tier at low effort and a planning stage the Strong tier; the connection running the task picks which of its models each tier means.

- Set **Model tier** (Fast, Balanced, Strong) and **Effort** per member on the Teams page. Both default to inheriting the task's.
- Choose which model each tier runs on per connection in Settings → AI. Claude and Codex connections come filled in. A model pinned on a task always wins.
- The Team tab shows the model and effort each stage ran with, and why.
- Also in MCP (`create_team`, `add_team_member`, `update_team_member`, `get_team`, `list_teams`) and the REST API; see [/docs/teams](/docs/teams).

## 2026-12-17 · Upload to and tidy Files from MCP and the API

You can now create folders in Files, upload files into them, and rename, move or delete files and folders from an MCP client or the REST API, including large batches of video. Ask your assistant to make a folder and upload a set of files, and it gets a single script that sends them all, picks up where it left off if it's interrupted, and adds each file to the folder as soon as it arrives.

- MCP: `create_folder`, `upload_files`, `move_file` and `delete_file`; see [/docs/mcp](/docs/mcp).
- Deleting is permanent: a folder is only deleted when empty unless you ask for everything inside, and protected items, Task outputs and Agent tools are never deleted.
- REST API: `GET /api/v1/files`, `POST /api/v1/files/folders`, `POST /api/v1/files`, `PATCH`/`DELETE /api/v1/files`, and a `folderPath` option when starting an upload; see [/docs/api](/docs/api).

## 2026-12-17 · Change provider, model and effort when following up

When you send a follow-up to a finished task, the settings cog in the chat box lets you switch the AI provider, model and thinking effort for that run, without opening the task's edit form first. The new settings stay with the task for later runs, and the task's activity log notes what changed.

- MCP clients can do the same through the `provider`, `model` and `effort` arguments of `send_task_message`.

## 2026-12-15 · Docker health checks and dependency security updates

The Docker image now reports its health, so `docker ps` shows when the web app stops answering and orchestrators can act on it. All dependencies were updated to their latest compatible versions, which picks up the published security fixes (Next.js, simple-git, undici and others).

- The app container is healthy once its login page responds. The worker, Slack and migrate containers use the same image and always report healthy, because they serve nothing to probe.

## 2026-12-15 · Claude logins stay signed in, and the smart picker avoids dead ones

Claude subscription logins no longer expire after a few hours when they're used from more than one place, and the smart provider picker now skips any connection whose login has failed until it works again. Tasks stop bouncing off a dead account before moving to a working one.

- Docker Compose installs: download the new `docker-compose.yml` and run `docker compose up -d`. The app, worker and Slack containers now share one volume for the logins. Before, each container kept its own copy, so a refresh in one container signed out the others.
- A connection is picked again as soon as a task or health check succeeds on it, or you sign it in again under Settings → AI.

## 2026-12-15 · Tasks can update the Skills Library

Ask a task to change a skill, or to add a new one, and the change now reaches the Skills Library. Before, a task got only a read-only copy of each skill that was replaced on every run, so its edits never got back to the library and you had to make them by hand.

- The agent writes the new SKILL.md and lists it in `.skill-updates.json`. The change is applied when the run succeeds, and the Activity log says which skills were updated or added.
- Skills synced from a Git repository stay read-only. Change those in their repository.
- Rebase and pull-request review runs never change skills.

## 2026-12-11 · Context compaction for every AI provider

The "Context compaction" setting now applies to every provider, not just Claude Code. Long runs on the Anthropic API, OpenAI-compatible servers and Codex summarise their conversation once it nears your limit or the model's own context window, so later turns stop paying for stale tool output and long runs no longer fail on a full context.

- Each run's Activity log says when its conversation will be compacted, based on that model's context window.
- Models the task manager doesn't recognise, such as a self-hosted model, are treated as having a 128k-token window.
- Claude Code runs work exactly as before.

## 2026-12-11 · Private, unguessable webhook URLs

Every webhook now gets a randomly generated trigger URL instead of one based on its name, and belongs to the account that created it: only you see and manage your webhooks, and the tasks they create are yours. Existing webhooks keep working on their old URL until you switch.

- Existing webhooks get a new URL straight away; the old name-based URL keeps working until you click **Retire old URL** on the Webhooks page, so repoint your integrations first.
- Calls to an old URL get a `Deprecation: true` response header.
- If a URL leaks, **New URL** in the webhook's settings replaces it at once.
- Webhooks created before owners existed, or while signed out, show **no owner** and become yours when you next edit them.

## 2026-12-11 · Agent telemetry for every provider

The agent telemetry setting (Settings → Observability, formerly "Claude Code Telemetry") now covers Codex as well as Claude Code. It shows what each of your providers reports and where its telemetry goes. User monitoring with ObiStack now also accepts every analytics key format, including the new one.

- Codex sends its own events (API requests, tool calls, token usage) to your collector, tagged with the task. Claude Code keeps sending its metrics and events as before.
- The Anthropic API and OpenAI-compatible providers were already fully traced by the task manager itself. They are now listed as covered.

## 2026-12-11 · Test a provider's connection and set your own model prices

You can now check that an OpenAI-compatible or Anthropic API provider works before you save it: Test connection uses the URL and API key you typed and tells you clearly whether it connected, or why it didn't. You can also give any provider your own price per model, and every cost figure for that provider uses it instead of the built-in price.

- Test connection lists the endpoint's models, so it uses no tokens. It also warns you if your default model isn't in that list.
- Custom prices are in USD per million tokens, for input, output and, if you want, cache reads and writes. Models without a custom price keep the built-in one.

## 2026-12-11 · Ready to go out of the box: no login and a default Coder team

New installs now open straight into the app with no username or password. They also come with a default Coder team, and repositories you save run their tasks with that team unless you choose otherwise. Existing installs keep their settings and teams.

- Turn sign-in on in Settings → Security before you expose the app to the internet.
- To save a repository without a team, untick "Run tasks with a team by default" on the Repositories page. See [Teams](/docs/teams).

## 2026-12-11 · Sign in with Google, GitHub or SSO, and your own SSH keys

You can now sign in with Google, GitHub or any OpenID Connect provider such as Okta or Microsoft Entra ID. Each account also keeps its own SSH keys in the app, and tasks clone private repos with them instead of using the keys of the machine running Docker.

- Add sign-in providers in Settings → Security. A provider signs in the account with the email address it has verified. You choose whether it can create new accounts, and you can limit it to your own email domains.
- Generate or import SSH keys in Settings → Account → SSH keys. Your tasks, plus the webhooks and API keys you create, use them. An optional shared key in Settings → Git covers tasks from Slack, email or MCP.
- **Action needed:** Docker no longer mounts `~/.ssh` into the worker. If your tasks use private repos over SSH, add your key in Settings → Account before you run the next one.

## 2026-12-11 · Automatic pull request reviews for GitLab, Bitbucket and GitHub

Turn on the new GitHub, GitLab or Bitbucket integration, list the repositories to watch, and the task manager reviews their open pull requests on a schedule, with no webhooks to set up. Each review is posted on the pull request as a summary comment plus inline comments on the lines it's about.

- Settings → Integrations now has GitHub, GitLab and Bitbucket (Cloud or Data Center), with pull request review as their first capability. Choose how often to check, whether to skip drafts, and add your own review instructions.
- Only changes nobody has reviewed get reviewed: when new commits are pushed, the next review covers just what changed, the same commit is never reviewed twice, and merged pull requests are no longer tracked.
- Line comments that fall outside the pull request's diff are added to the summary instead. Each integration lists the pull requests it tracks and when each was last reviewed.
- Each integration can use its own access token, or the one in Settings → Git.
- Prefer webhooks? On Webhooks, create one with **Review pull requests** selected and every new pull request gets a review comment. Deliveries signed by GitHub and Bitbucket, and GitLab's secret token, are accepted.
- Bitbucket is now a Git provider in Settings → Git, so the task manager can open pull requests, track them and comment on them there too.

## 2026-12-10 · Build and edit agent teams from MCP and the API

AI assistants and scripts can now create and edit agent teams without opening the Teams page: set up a whole pipeline (say Selects, Editor and Grader for video, with an approval gate after the first stage) in one request, then change a stage's instructions, reorder the stages or delete the team.

- New MCP tools: `get_team`, `create_team`, `update_team`, `delete_team`, `add_team_member`, `update_team_member`, `remove_team_member` and `reorder_team_members`. `list_teams` now includes member ids.
- New REST endpoints under `/api/v1/teams`, using your API key.
- A team that queued or running tasks still use isn't deleted unless you insist, since those tasks would fall back to a single agent.
- See [Teams](/docs/teams), the [MCP server guide](/docs/mcp) and the [API reference](/docs/api).

## 2026-12-10 · MCP-created tasks use your repository defaults

Tasks created by an AI assistant over MCP now pick up every default saved for the repository on the Repositories page (priority, effort, model, provider, labels, budgets, team, follow-up validation task, subtasks and what happens when the task completes) for anything the assistant didn't specify. Previously only the branch, team and "after task completes" choice carried over, so, for example, tasks on a repo saved as low priority were created as normal priority. The same fix applies to tasks created through the public REST API (`POST /api/v1/tasks`).

- Anything the assistant does specify still wins. Passing an empty `teamId` runs the task as a single agent even when the repo has a default team.
- See the [MCP server guide](/docs/mcp).

## 2026-12-10 · Browse Files and check plugins from MCP

AI assistants connected over MCP can now look through the whole Files section (task outputs, your own folders, Agent tools and the Library), find a file by name, read text files and download anything they find. They can also tell you whether a workload such as Video is ready to run and which tools it's still missing.

- New read-only tools: `list_files`, `search_files`, `get_file_info`, `read_file`, `list_agent_tools` and `get_plugin_status`.
- Library files show their description, the workloads they're offered to and who saved them.
- See the [MCP server guide](/docs/mcp).

## 2026-12-09 · Delete tasks from the API and MCP

Scripts and AI assistants can now delete tasks: the REST API has `DELETE /api/v1/tasks/{id}` and the MCP server a `delete_task` tool, both working like the Delete button.

- Output files are kept in Files unless you ask for them to be deleted too.
- A running task has to be cancelled first.
- See the [API reference](/docs/api) and the [MCP server guide](/docs/mcp).

## 2026-12-09 · Earlier runs stay on the task

Retrying a task or sending it a follow-up no longer wipes what the previous run said: the full activity log is kept, the Result tab lists what each earlier run ended with, and the agent is given those earlier results so you can talk back through them.

- **Earlier runs** on the Result tab shows each previous run's request and result, newest first.
- A retry carries on with the previous attempt's output in view, instead of starting blind.

## 2026-12-07 · Attach files to a follow-up

The message box on a task page ("Send a follow-up", "Guide the agent", "Add instructions") now takes files, just like the new-task form: click "Attach files", or paste or drop them onto the message. They're copied into the task's workspace and the message tells the agent which files came with it.

- Any file type or size; screenshots pasted from the clipboard get a timestamped name.
- Files sent to a running agent are copied into its workspace straight away.
- You can send files with no text; the agent is asked to look at them.

## 2026-12-07 · Tasks created by assistants wait for you to start them

Tasks an assistant creates through the MCP server now start disabled in the backlog, so nothing runs until you've looked them over and started them. Ask the assistant to start a task straight away and it will queue it as before.

- See the [MCP server guide](/docs/mcp).

## 2026-12-06 · Agents can drive a web browser

The image now includes a headless browser and the Playwright MCP server, so agents can open websites, click through them, take screenshots and record demo videos with an animated cursor and chapter cards. Turn it on by adding it in Settings → MCP Servers.

- Type `stdio`, command `playwright-mcp`, arguments `--headless --browser chromium --isolated --caps devtools --output-dir output`.
- Recordings and screenshots saved under `output/` appear in the task's Files.

## 2026-12-05 · Send a follow-up to one team member

On a task run by a team, you can now address a follow-up to a specific member with the new "Send to" picker next to the message box. The team picks up at that member and carries on through the rest of the team, keeping the earlier members' work instead of redoing it.

- "Whole team" (the default) now re-runs the team from its first member, rather than picking up after the last approved stage.
- While a team task is running, a message addressed to a member is handed over when that member starts working.
- The MCP `send_task_message` tool takes the same choice as a `member` argument.

## 2026-12-05 · Table layout for the Tasks page

The Tasks page has a new table layout, like a Jira backlog: one compact row per task with its key, title, repo, status, priority, labels and last update. It makes a long backlog easy to scan.

- Switch between List, Grid and Table with the toggle beside the tabs, or in Settings → General.
- Click a column header to sort by it. Use **Group by** to split rows by repo, status or priority, and **Columns** to choose what's shown, including type, provider, cost and created date.
- The existing filters, the Sort menu and pinned tasks still apply.

## 2026-12-05 · LLM gateway requests now show up in your traces

Requests sent through the Anthropic- and OpenAI-compatible gateway now appear in your OpenTelemetry backend as `chat <model>` spans with token usage and the API key that made them. Before this fix only their metrics were exported. The app's own request spans are exported again too.

## 2026-12-05 · Sign in to MCP servers with OAuth

Agents can now use MCP servers that you sign in to in a browser, such as Notion. Set the server's authentication to OAuth sign-in and sign in once. Every task run then gets a valid token, renewed automatically.

- Works with any remote server that follows the MCP authorization spec. The app registers itself with the provider automatically. If the provider doesn't support that, you can enter your own client ID and secret.
- If a server's sign-in expires or is revoked, tasks run without that server and the task log says so. Use **Reconnect** in Settings → MCP Servers to sign in again.

## 2026-12-04 · Paused tasks pick up where they stopped, and long runs cost less

A task paused by your Claude usage limit now continues the agent's own conversation when it resumes, instead of starting over and re-reading the code. Long runs also summarise their conversation sooner, so each step re-sends far less, which uses fewer tokens.

- Resuming works when the task moves to another Claude connection too. If the earlier conversation can't be found, the task starts fresh as before.
- Settings → AI → Context compaction now takes a token limit (default 400k) instead of a percentage.
- Smart model now keeps most tasks on the strongest model. Only clearly small changes step down, and the task page shows the model and effort each run actually used.
- Title, budget and similar suggestions on the task form use a light model.
- Traces now show one span per model call in a Claude run, each with its own token usage.

## 2026-12-04 · Fewer false tool failures in your traces

Agent tool calls in your OpenTelemetry traces are now marked as failed only when they really failed. A command that simply exits non-zero, such as a search that finds nothing, no longer shows up as a failed tool in your observability backend.

- The exit code is still recorded on the tool call, so you can still find these commands.
- Commands that couldn't run (not found, not executable, killed or timed out), permission denials and MCP tool errors still count as failures.
- Error messages on tool calls no longer include parts of the agent's command.

## 2026-12-04 · Claude subscription tasks use less of your usage window

Tasks and assistant features that run on a Claude subscription now count against your 5-hour window at the same rate as using Claude Code yourself. Before, the same work could use about twice as much of the window.

- This covers task runs, team stages, the assistant buttons on the task form, Slack, chat and the API proxy.

## 2026-12-03 · Right-size the model and effort for every task

Choose Smart model or Smart effort on a task and clearly small tasks run on a lighter model and lower effort, which saves tokens. Bigger work keeps the strongest model.

- Typos and small tweaks run on a light model, simple contained changes on a balanced one.
- Team members get a model sized for their role, such as a stronger model for planners and reviewers.
- Pick **Smart model** or **Smart effort** on any task, or turn the picker on in Settings → AI to make it the default.

See [Connections](/docs/connections).

## 2026-12-03 · Review a team member's files before you approve

When a team pauses for your approval, the approval card now lists the files that member wrote, and you can open each one right there before letting the next member start. Team members also save their files as they finish each stage, instead of leaving it to the end of the pipeline.

See [Teams](/docs/teams).

## 2026-12-03 · See when files were last used, and cheaper follow-ups

Files now show when each file was last accessed, and whether it was you or an agent, so you can tell what's still in use before cleaning up. Back-and-forth follow-ups on a task and long agent runs also use fewer tokens.

- A sortable "Last Accessed" column in Files, and the date on each file's page. Opening or downloading a file counts as you; a task that gets the file (or reads a Library file) counts as an agent.
- Follow-ups keep a short, trimmed history of earlier requests instead of repeating every previous description in full.
- Settings → AI → Context compaction: agent conversations are summarised at 70% of the context window by default instead of near the limit.
- The Library is managed from Files → Agent tools → Library; it's no longer a separate settings page.

## 2026-12-03 · Follow-ups keep earlier output files

Agents that produce files now give them descriptive names taken from the task, such as `podcast-intro-teaser.mp4` instead of `final.mp4`. When you send a follow-up or re-run a task, the new version is saved next to the old one as `_v2`, `_v3` and so on, so the earlier file is never overwritten.

## 2026-12-03 · Prompts in your OpenTelemetry traces

When OpenTelemetry export is on, the prompts sent to models are now recorded too, so you can see exactly what each agent run, assistant helper and API proxy request asked the model in your observability backend.

- Prompts are attached to each model call's span using the standard GenAI fields, and also exported as log events, including messages you send to a running task.
- Model replies aren't recorded. Values that look like secrets are masked and very long prompts are shortened.
- On by default whenever telemetry is enabled; turn it off with **Record prompts** in Settings → Observability.

## 2026-12-03 · Test MCP servers and give each one guardrails

In Settings → MCP Servers you can now check that a server is reachable and accepts its credentials before an agent relies on it, and give each server its own rules for agents, such as "never publish a piece of content" for a social media server.

- **Test connection** runs the standard MCP handshake and lists the server's tools. It tells you whether the server is connected, rejected its credentials, or couldn't be reached. Use it in the form before saving, or on any saved server, which then shows when it was last tested.
- **Guardrails** is an optional text box per server. Its rules go into every agent's instructions and take priority over the task itself. They guide the agent but the server doesn't enforce them, so for hard limits also restrict the credentials you give the server.

## 2026-12-02 · Manage saved repositories from the API and MCP

Your own scripts and AI assistants can now save, update and remove repositories, and their task defaults, instead of only listing them. A repository that's already saved, even under its SSH or HTTPS address, isn't added twice.

- New [REST API](/docs/api) endpoints: `GET`, `POST`, `PATCH` and `DELETE /api/v1/repos`, using your API key.
- New [MCP](/docs/mcp) tools: `add_repository`, `update_repository` and `remove_repository`. `list_repositories` now returns every setting, so an assistant can read a repository, change it and save it back.
- Removing a repository only removes the saved entry. Tasks and task history are not touched.

## 2026-12-02 · Tasks waiting for approval no longer hold up the queue

A task waiting for your approval (a team stage or a tool request) now goes back to the top of To Do while it waits, and other queued tasks run in the meantime, even on repos with a concurrency limit.

## 2026-12-02 · Skills Library

Keep all your agent skills in one place: write them on the new Skills page, or point it at a Git repository and every skill file in it is kept in sync. Every task's agent gets the whole library, and the AI assistants you use yourself can connect over MCP to use the same skills.

- Watch one or more repositories (branch and skills folder of your choice); each is pulled every 5 minutes by default, or straight away with "Sync now". New, changed and deleted skill files are picked up, and sync problems are shown on the page.
- Skills from a repository are read-only and show the repository and commit they came from; edit them by committing to the repository.
- Sync only ever pulls, and private repositories use the Git credentials already saved in Settings.
- Task agents get every skill on each run, so edits apply from the next run. Claude Code agents load them as their own skills, and other agents are told where to find them.
- Connect Claude Code, Claude Desktop, Cursor or VS Code to the [MCP server](/docs/mcp) to use the library from there, with the new `list_skills`, `get_skill`, `create_skill`, `update_skill` and `delete_skill` tools.

## 2026-12-01 · Accurate task costs

A task's cost now includes everything the model read from its prompt cache, which is most of what an agent sends, so the figure on the task page matches what the API bills. A task that pauses, retries or is re-run keeps a running total instead of starting again from zero.

- Cache reads and cache writes appear next to input and output tokens on the task page, team stages and exports, and in the REST API and MCP `get_task`.
- Claude subscription and Codex runs show their cost at API prices, marked with "~".
- Prices are updated for the current GPT models, and the API proxy prices cached tokens too.
- Costs already stored on finished tasks are unchanged.

## 2026-12-01 · Agents can save files for later tasks

Ask a task to keep something for future work, such as a clone of your voice, a trained model or a style guide, and the agent now saves it to your Library. Every later task is given it automatically, and you'll find it in Files → Agent tools.

- The agent writes a description of how to use each file, which is what later tasks see.
- An agent can update a file an agent saved earlier, but never replaces one you uploaded.
- Library files now also show in Files → Agent tools, next to downloaded tools. Hover one to see what it is and which task saved it.

## 2026-12-01 · Tasks find files in your Files section

A task that mentions one of your files (say `Ai reference/reference_v2.m4a`) now gets it even if you didn't attach it. The agent receives files you name by their Files path, with or without the `files/` prefix, and can look up and fetch any other file from your Files section while it works instead of reporting it missing.

- Paths written the way they appear in Files are copied into the task's workspace before the agent starts.
- The agent sees a list of your files and can fetch the one a task only describes ("my reference recording").

## 2026-12-01 · Task page adapts to your window size

The task details page now resizes properly on small and large screens. The sidebar and its token and cost boxes grow and shrink with the window, and nothing spills off the edge on a phone.

- Input, output, total and cost now sit in boxes that rearrange themselves to fit the space available.
- On tablets the sidebar cards sit two side by side under the main content instead of each taking the full width.
- On very wide screens the page uses more of the width, and the activity log grows with the window height.
- Result, remote-output and terminal toolbars wrap onto a new line instead of overflowing, and video and image previews resize to fit.

## 2026-11-30 · Download task outputs from your AI assistant

Assistants connected over MCP (Claude Code, Claude Desktop, Cursor, …) can now download the files a task produced, from the Files section or from remote storage, including large videos and images. When a task has output files, the assistant asks whether you want them downloaded instead of fetching them unasked.

- The new `get_download_url` tool returns a link that works for an hour, plus a ready-to-run `curl` command. Remote outputs get a presigned S3 URL, so the bytes come straight from the bucket.
- Reading a task's text output now still works after its workspace has been cleaned up, using the copy saved in Files.
- See [MCP Server](/docs/mcp).

## 2026-11-30 · Re-runs keep their earlier output

Running a task again no longer overwrites what its earlier runs produced in Files. Each run's output is saved as its own version, "Task title", then "Task title (v2)", "(v3)" and so on, so you can compare them or go back to an earlier one.

- **View files** on the task and the board opens the latest version.
- Handing a design off to a coding task uses its latest version.
- On the task page, the agent's tool request now starts collapsed once it's settled, and stays open while it's waiting for you or downloading.

## 2026-11-30 · Tidier clean-up when you delete tasks

Deleting a task now lets you delete its output files too, with a checkbox in the delete dialog that shows how much would go. Leave it unticked and the files stay in Files → Task outputs, marked "Task deleted", where one button clears them all out later.

- The checkbox is also on the board's "Clear all" for Done and on the task list's bulk delete. Protected files are never deleted.
- Images you pasted or attached to a task are now deleted with it (unless another task still uses them), and ones from forms you never submitted are cleared out after a day.
- Deleting output files now frees their disk space too. Before, large files such as videos stayed on disk after you deleted them in Files.
- Downloaded agent tools are shared by every task, so deleting a task never removes them.

## 2026-11-30 · Filter the board by workload

When your board mixes coding, general, design and video tasks, a new **Workload** filter in the board header shows just one kind. Like the repository filter, it's remembered between visits.

## 2026-11-30 · Agents ask before installing what they need

When an agent needs a tool, package or model it doesn't have, its task now pauses and asks you, instead of quietly settling for a workaround. Approve it and the download is installed and the task carries on where it stopped; anything you approve stays available to every later task.

- The task page lists what the agent asked for and why, with **Approve & install** and **Continue without**. You can add a note for the agent.
- If a download fails, you don't have to step in: the agent is handed the error, checks its request for a mistake such as a mistyped link or version, and asks again, asks for an alternative, or carries on without it. Agents also double-check names and links before asking.
- While it downloads, each item shows what it's doing right now (waiting for a worker, downloading the model, installed) and how long it has been going.
- A task whose tools are downloading shows **downloading tools** instead of "awaiting approval", and if the agent then asks for something else, the new request appears with its own buttons.
- Prefer not to be asked? Turn on **Settings → Plugins → Approve agent tool requests automatically**.
- Agents can ask for a plugin download (such as speech-to-text or the new Voiceover), a Python or npm package, or a model file. System packages are never installed.
- Works for every workload, and from MCP clients too.

## 2026-11-30 · Task outputs, agent tools and multi-select in Files

Files now opens on two folders: **Task outputs**, holding every task's results, and **Agent tools**, showing everything downloaded for agents (plugin tools, speech and voice models, and packages you approved on a task) as ordinary files you can remove. You can also select many files and folders at once and move, protect or delete them together.

- Select like Finder: click, ⌘/Ctrl-click to add, Shift-click for a range, or drag a box across empty space; double-click opens. The **Actions** menu (or a right-click) works on the whole selection, and dragging a selected item moves all of it.
- A task's output folder stays in Task outputs after the task is deleted, instead of moving to the top level. Folders left behind by tasks deleted earlier are moved there too.
- See the new [Files](/docs/files) guide.

## 2026-11-30 · Watch and listen to files in the browser

Videos and audio in Files now play right on the file's page, with seeking, instead of only offering a download. If your browser can't play a file's format (some .mov files, for example), the page says so and offers the download instead.

## 2026-11-30 · One place to add files to a task

Every file you give a task from your computer now goes in one Files area under the description: drop or paste it on the description, or click Attach files. On the General and Video workloads that takes any file, whatever its format or size (.mov, .mp4, .mkv, audio, documents…); before, dropping a video on the description silently did nothing.

- When you have a storage connection, **Attach files** asks whether to add files **From computer** or **From remote storage**, and both kinds are listed together. Without a connection there's nothing extra on the form.
- On Coding and Design tasks the Files area takes images, and tells you so if you drop anything else. Where those images land in the workspace is still under Advanced Options.

## 2026-11-30 · Download only the tools you need, and a Library for agents

Optional plugins no longer need a different worker image: in **Settings → Plugins**, download just the tools your work needs, such as FFmpeg for video, speech-to-text for subtitles and transcripts, or motion graphics for animated titles. And the new **Settings → Library** lets you upload files once (models, LUTs, fonts, brand assets, reference documents) for agents to use on any task.

- **One image for everything.** The worker downloads the tools you pick into its data volume, so they survive updates, and shows progress on the page. Video needs FFmpeg; speech-to-text and motion graphics are optional.
- **Pick your speech-to-text model.** The English-only `small.en` is the default; multilingual and larger models are a click away.
- **Voiceover.** A new Video download reads scripts aloud in a natural AI voice (Kokoro, 50+ voices), for new narration or replacing an existing voiceover.
- **Agents know what they have.** Each agent is told which tools are installed, and asks you for anything missing instead of installing it or working around it.
- **Library.** Describe each file so agents know when to use it, and offer it to every workload or only some. Large files are fine, and nothing is copied per task.

See [Workload plugins](/docs/workloads) and the [Video workflow](/docs/video-workflow).

## 2026-11-29 · Design, video and general workloads, plus S3 storage

Tasks aren't just for code any more: choose a workload (Coding, General, Design or Video) when you create a task, and the form, the agent's instructions and the results change to match. Tasks can also read their input files from S3 or an S3-compatible bucket and write their results back there.

- **Workload plugins.** Coding and General are always on. Design is on by default. Video is optional and off unless you turn it on in **Settings → Plugins**, which shows whether a worker can run each one and the exact steps if it can't. Turning a plugin off hides it everywhere and never touches existing tasks.
- **Design.** Pick a fidelity and number of variants, attach a repo read-only so it matches your UI, and review the mockups live in the Files section. **Implement this design** turns a finished design into a coding task with the mockups attached.
- **Video.** Edit footage into a rendered cut, a Premiere/Final Cut timeline, subtitles, graphics, YouTube metadata and thumbnails: describe what you want, add creative notes, and upload footage from your computer or pick it from a bucket, or skip the footage and have it make a video from scratch, such as an animated intro or explainer. Play the results inline and approve or request changes one file at a time.
- **Upload input files.** Send footage or documents straight from your computer as task inputs: from the new-task form, the REST API (`POST /api/v1/uploads`) or MCP (`create_upload`). Large files go up in resumable chunks and are deleted along with the last task that uses them.
- **Storage connections.** Add an Amazon S3 bucket or one on any S3-compatible service (Cloudflare R2, MinIO, Backblaze B2, Wasabi, DigitalOcean Spaces, …) in **Settings → Storage**, browse them from the new-task form, and send results to local files, the bucket or both. Credentials never reach the agent.
- **Starter teams.** Turning on Design or Video adds a ready-made team for it, with an approval step before the expensive work starts.
- Existing tasks, API clients and installs keep working as before.

See [Workload plugins](/docs/workloads), [Storage connections](/docs/storage), the [Design workflow](/docs/design-workflow) and the [Video workflow](/docs/video-workflow).

## 2026-11-29 · What's new, on the website

There's now a **What's new** page on the website, and the homepage shows the latest
changes, so you can see what's landed since you last updated without reading commit logs.

- Every entry has a date, a short summary and, where it helps, more detail and a link to the docs.
- Subscribe to `changelog.xml` in any feed reader to hear about new releases.
- Update to the latest version with `docker compose pull && docker compose up -d`.

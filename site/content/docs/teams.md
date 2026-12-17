---
title: Teams
description: Run a task through a pipeline of specialised agents, such as Planner, Coder, Tester and Reviewer, with optional approval gates.
---

# Teams

A team is an ordered pipeline of agents. Instead of one agent doing everything, a task runs through each member in turn. Each member has a role and its own instructions, and gets the previous member's output as its starting point.

![The Teams page](/screenshots/teams.png)

## Create a team

Open **Teams** and click **New Team**. Add members in the order they should run, and give each one instructions, for example:

| Member | Instructions |
| --- | --- |
| Planner | Read the codebase and write a step-by-step plan. List the files you'll touch and the risks. Don't write code. |
| Coder | Implement the approved plan. Follow the repo's conventions in `CLAUDE.md`. |
| Tester | Add or update tests, run the full suite and fix anything that fails. |
| Reviewer | Review the diff for correctness and edge cases. Fix real problems, then summarise for the PR. |

Drag members to reorder them. Mark one team as the default so it's preselected on the new-task form.

A new install comes with a **Coder** team already set up as the default: a single Coder member for coding tasks. Rename it, add stages such as a Planner or Reviewer, or delete it. It's only added to a new install, so it won't reappear on an install where you've deleted it.

## Model tier and effort per stage

Stages don't all need the same horsepower. A stage that makes proxies, runs transcription or writes a script doesn't need your strongest model; planning and creative stages do. Each member has two optional settings, both **Inherit from task** by default:

- **Model tier:** **Fast**, **Balanced** or **Strong**. A team never names a model, so it runs the same on a Claude, Codex or OpenAI connection. The connection running the task decides which of its models each tier means (see "Model tiers for team stages" in [Connections](/docs/connections)).
- **Effort:** the same levels as a task's effort (Low to Max), or **Smart** to size it for the stage's role. It applies to that stage only. If the connection can't do that level (Codex tops out at High), the stage runs at the closest level it can and the log says so.

Which model a stage runs on, in order:

1. a model you pinned on the task (it always wins);
2. the stage's tier, mapped by the connection running the task;
3. the smart model picker's choice, if the task uses **Smart model**;
4. the connection's default model.

The **Team** tab on the task page shows the model and effort each stage ran with. Hover to see why: inherited, stage setting, tier mapping or fallback. The activity log has the same, one line per stage.

## Manage teams from an assistant or the API

You don't have to use the Teams page. An AI assistant connected over [MCP](/docs/mcp) can create a team with its whole pipeline in one go (`create_team`), read every member's full instructions (`get_team`), edit, add, remove and reorder members, change the team's workload or default flag, and delete it. Just ask, for example: "Create a video team with Selects (needs my approval), Editor and Grader stages."

Scripts can do the same through the [REST API](/docs/api) with an API key: `GET`/`POST /api/v1/teams`, `GET`/`PATCH`/`DELETE /api/v1/teams/{id}`, and `/api/v1/teams/{id}/members` for the members.

A team that unfinished tasks (queued, running, paused or waiting for approval) still use isn't deleted from MCP or the API unless you insist: those tasks would run as a single agent instead.

## Run a task with a team

On the new-task form, switch on **Use a team** and pick one. A saved repository can also have a default team, so every task on that repo uses it unless you switch it off. A newly saved repository gets the default team automatically, as long as the team suits the repository's workload. To save a repository without one, untick **Run tasks with a team by default** on the Repositories page. Tasks created through the REST API, MCP, Slack, webhooks or email inherit it too.

The task page's **Team** tab shows a progress tracker: who has finished, who is working, how long each stage took and how many tokens it used. Every line in the activity log is tagged with the member that wrote it, and you can filter the log to one member.

![A team task in progress](/screenshots/task-team.png)

## Approval gates

Turn on **Wait for my approval before the next member** for a member, typically the Planner. When it finishes, the pipeline stops and the task goes back to the top of **To Do** to wait for you. It doesn't hold a worker slot (or a slot on a repo with a concurrency limit) while it waits, so other queued tasks run in the meantime. Nothing is committed or pushed yet.

The tracker shows that member's output, plus every file it wrote or changed during its stage (drafts in `output/`, edited repo files). Click a file to preview it right there (videos, audio and images play in place; anything that can't be shown has a **Download** button), use the arrow beside a file to open it in the Files view, or use **Open in Files view** to look around the whole workspace. Every member is told to save its files as it goes rather than leaving them to the last member, so what you review is what the next member will build on. Then choose:

- **Approve & continue:** the next member starts, with the approved output and any notes you added.
- **Request changes:** the same member runs again, with your feedback and its previous attempt.

You can also approve from an MCP client with the `approve_team_stage` tool.

## Good to know

- A failed stage stops the pipeline and the log names the stage. Later members don't run on bad input.
- The roster is read when the task runs, so editing a team affects its next run, including tasks already queued.
- Every member runs on the task's connection, chosen the usual way. Only the model and effort can differ per stage. See [Connections](/docs/connections).
- Git handling (branch, commit, push, PR) is the same as for single-agent tasks and happens once, after the last member.

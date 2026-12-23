---
title: Connections
description: Connect Claude and ChatGPT subscriptions or API keys, run several accounts side by side, and let the smart picker spend capacity before it resets.
---

# Connections

A connection is one way of reaching a model: a subscription login or an API key. Add as many as you like in **Settings → AI providers**. Every task, team member and API proxy key runs on one of them.

![Connections in Settings → AI providers](/screenshots/connections.png)

## Connection types

| Type | What it uses | Billing |
| --- | --- | --- |
| **Claude CLI** | Your Claude Pro or Max login, through the `claude` CLI | Your subscription |
| **Codex CLI (ChatGPT)** | Your ChatGPT login, through the `codex` CLI | Your subscription |
| **Anthropic API** | An Anthropic API key (custom base URL optional) | Per token |
| **OpenAI / compatible** | An OpenAI key, or any OpenAI-compatible endpoint | Per token |
| **Claude (PKI / mTLS)** | A self-hosted Claude-compatible gateway with a client certificate | Your gateway |

## Use your CLI-only subscription

Claude Pro/Max and ChatGPT plans don't come with API keys: they only work through their own CLIs. AI Task Manager runs those CLIs for you, so a subscription you already pay for can do the work.

- **Claude:** add a *Claude CLI* connection and click **Sign in with Claude**. You get a link; log in, paste the code back, and the login is stored for that connection. It works the same in Docker and on a bare host.
- **ChatGPT:** run `codex login` on any machine and paste the contents of `~/.codex/auth.json` into a *Codex CLI* connection.

To run several Claude accounts, give each connection its own config directory. Each instance of AI Task Manager needs its own login, because refresh tokens rotate and two installs sharing one keep logging each other out.

## Plan usage at a glance

**Settings → Provider Health** (or **Provider health** in the **You** menu at the bottom of the navigation bar, whose avatar shows an amber or red dot when something needs attention) shows every connection's status, a short note if something is wrong (rate-limited, signed out, out-of-date usage figures) and, for subscriptions, how much of the 5-hour and 7-day windows you've used and when they reset. Select a connection to see the rest: whether it's enabled and the default, recent errors, when its usage figures were last updated, and its models and fast / balanced / strong tier mapping.

![Plan usage per subscription](/screenshots/plan-usage.png)

## Leave some for yourself

A subscription connection can set **Max usage**, such as 85%. Once either plan window reaches it, the task manager stops using that connection until the window resets, which leaves the rest of your plan for your own use. It's checked when a task is picked up, so a long run that starts just under the cap can finish above it.

## Smart provider picker

Turn on **Smart Provider Picker** and each task gets the best connection available when it starts:

1. Subscriptions come before metered API keys.
2. Among subscriptions, the one whose **weekly window resets soonest** goes first, so capacity that's about to expire gets used rather than lost.
3. Accounts that are already spent, or over their usage cap, are skipped.

A connection marked **Exclude from Smart Pick** is never used by smart picking, not even when it is your default connection or the only one left. It is still used when you pick it by name for a task, and as the default when smart picking is off.

## Smart model and effort picker

Choose **Smart model** in a task's Model list, or **Smart effort** in its Effort list (Advanced Options), and the model or effort is picked for that task when it starts, so small jobs don't burn your biggest model's tokens. The two are independent: you can pin a model and let the effort be picked, or the other way round. Saved repositories can use them as defaults too.

The task is sized up from its title and description, the number of repos and any attachments. No model is asked, so sizing costs no tokens.

- **Trivial** changes, such as typos, version bumps and copy tweaks, run on a light model (Haiku, GPT-5.6 Luna) at low effort.
- **Simple**, contained changes run on a balanced model (Sonnet, GPT-5.6 Terra) at low effort.
- **Everything bigger** runs on the strongest model (Opus, GPT-5.6 Sol), with more effort for complex work. A weaker model rarely fails outright on a task that's too big for it; it finishes with a worse result. So the picker only steps down when a task is clearly small.
- **Team** members are sized for their role: planners, architects and reviewers get the strongest model, implementers the task's size, and docs or summary members a lighter one. A member with its own model tier or effort keeps it (see [Teams](/docs/teams)).

To make it the default for every task, turn on **Smart Model & Effort Picker** in Settings → AI: tasks that leave Model or Effort on the provider default are then picked smartly too. A connection pinned to a custom model, such as a gateway alias, is left alone. Each run's activity log says what was picked and why.

## Model tiers for team stages

A team stage can ask for a **Fast**, **Balanced** or **Strong** model instead of naming one, so the same team works on any connection. Each connection decides which of its models a tier means: edit **Team stage model tiers** on the connection in Settings → AI. They're filled in for you on stock connections (for Claude: Haiku, Sonnet and Opus; for Codex: GPT-5.6 Luna, Terra and Sol). A connection with a custom base URL or a custom model starts with none. A stage whose tier has no model on the connection running it uses that connection's default model, and the activity log says so.

## When a connection runs out

- **Rate limited:** with **Auto-switch provider** on, the task moves to another connection with capacity. Otherwise it pauses and resumes when the window resets.
- **Login expired or key revoked:** the task is handed to another connection rather than failed, and you get a notification. The **Sign in** button on the connection fixes the login.

Either way the next run reuses the same workspace, so the agent continues from where it stopped.

## Disabled means never used

A disabled connection is never picked: not by the smart picker, not by fallback, not by the API proxy and not by Slack. Disabled subscription connections still appear in the health view so you can see their usage, but nothing is run on them.

---
title: Slack
description: Talk to the Chat assistant from Slack. Create, start and check tasks from a DM or an @mention, with Approve and Reject buttons for bigger changes.
---

# Slack

The Slack bot is the app's Chat assistant, in Slack. Mention it in a channel or send it a DM, and it answers with the same assistant as the **Chat** page. It has the same tools and the same approvals, and it acts as your account. It can look up your repositories and their defaults, write the task description, create one task or one per repository, start, edit and cancel tasks, and answer questions about tasks, logs and files.

## How conversations work

- **A thread is a conversation.** The bot always replies in a thread. Reply in that thread to follow up, and it remembers everything said there. A new @mention or a new DM starts a new conversation.
- **It shows in the app.** Every Slack conversation is saved on the Chat page of the account it runs as, marked **Slack**. You can read it there, carry on from there, or approve its pending actions there.
- **Links open the app.** Task links and download links in replies point at your app, using the address set in **Settings → Admin → App Host**. Set it to the address your team opens the app at, for example `https://tasks.example.com`.
- **Finished tasks are reported.** When a task the bot created or started finishes, it posts the result in the thread. If the run [flagged its result for your attention](/docs/approvals#flagged), the message leads with that and the reason.
- While it works, the bot adds a ⏳ reaction to your message and shows a *Thinking…* reply, which the answer replaces.

## Approvals

Anything the Chat page would ask you to approve shows **Approve** and **Reject** buttons in Slack, with the same summary. That covers creating several tasks at once, cancelling or deleting, and changes to repositories, teams or skills. Nothing happens until someone clicks. Destructive actions ask you to confirm once more.

Only these people can click the buttons:

- the person who asked,
- someone signed in to Slack as the same app account,
- anyone listed under **Approvers** in the Slack settings.

Everyone else gets a private note saying who can decide. In the same way, only the person who started a thread (or the same account) can give the bot instructions in it. Anyone else can start their own thread.

## Which account the bot acts as

- **Sign-in off:** everything runs without an account, like the rest of the app.
- **Sign-in required:** the bot acts as the account whose email matches the Slack user's profile email. Tasks it creates belong to that account and use that account's SSH keys. Slack users without a matching account are refused, unless you set a **Fallback account email**. Then they act as that account.

## Set it up

1. Create a Slack app at [api.slack.com/apps](https://api.slack.com/apps) (from scratch).
2. **Socket Mode:** turn it on and create an app-level token with the `connections:write` scope (`xapp-…`). With Socket Mode on, you don't need a public request URL for events or for the buttons.
3. **Interactivity & Shortcuts:** turn it on. You don't need a request URL in Socket Mode. The Approve and Reject buttons need it.
4. **OAuth & Permissions → Bot Token Scopes:** `app_mentions:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `chat:write`, `im:read`, `im:write`, `reactions:write` (the ⏳ reaction), `users:read` and `users:read.email` (to match Slack users to accounts).
5. **Event Subscriptions → Subscribe to bot events:** `app_mention`, `message.im`, `message.channels`, `message.groups`.
6. **App Home:** under Show Tabs, allow users to send messages from the Messages tab, so people can DM the bot.
7. Install the app to your workspace, then paste the Bot token (`xoxb-…`) and the App token into **Settings → Integrations → Slack Bot** and switch it on.
8. Invite the bot to the channels where you want to mention it (`/invite @your-bot`).

The **AI provider** and **Model** settings pick what a new Slack conversation starts on. If that provider is disabled or rate-limited, the bot uses another enabled one, like the Chat page does.

If you're upgrading from an earlier version, add the new scopes (`reactions:write`, `users:read`, `users:read.email`), turn on Interactivity, and reinstall the app. Your tokens and provider settings carry over. Tasks the old bot created still get their completion message.

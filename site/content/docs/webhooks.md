---
title: Webhooks
description: Let GitHub, Sentry, CI or any script hand an event to the Chat assistant, which decides what to do with it — write a task, fan out over repos, start it — without anyone watching.
---

# Webhooks

A webhook is a URL that external systems call. Open **Webhooks** and click **New Webhook**, then pick what it does:

- **Create a task**: every call creates a task from templates you write, with `{{body.field}}` placeholders.
- **Review pull requests**: GitHub, GitLab and Bitbucket pull request events queue a review that's posted back on the PR.
- **Ask the assistant**: the event goes to the Chat assistant. It reads the event and decides what to do, the same way it would in Chat. It can find the right repository, write a well-structured task, use the repository's defaults, create one task per repository, or start the task.

## Ask the assistant

Each delivery becomes a new conversation. The message holds your instructions, the event's type and headers, and its payload. Secret-looking fields such as tokens and passwords are redacted, and large payloads are cut down. The assistant uses its usual tools and system prompt.

Nobody watches these conversations, so the assistant is told not to ask questions. It makes its best decision and gets on with it. If it can't act, it says why and stops.

Settings:

| Setting | What it does |
| --- | --- |
| Instructions | What to do with events, for example *"For Sentry errors in logs-saas, create a fix task and start it. Ignore warnings."* |
| Runs as | The account the conversation runs as. It owns the tasks and sees the conversation on its Chat page. The default is the webhook's owner. |
| Allowed actions | The changes the assistant may make. The defaults are creating, starting, updating and messaging tasks. Destructive actions (deleting tasks or files, removing repositories, deleting teams or skills) stay off unless you tick them. Read-only tools are always allowed. |
| Max tasks per event | The most tasks one delivery may create. The default is 5. |
| Deliveries per hour | The rate limit. Further calls in the same hour get `429`. The default is 30. |

### Approvals happen automatically

In Chat, creating several tasks at once or making a bigger change waits for you to click **Approve**. In a webhook conversation, anything within the webhook's allowed actions and caps is approved straight away through the same approval step, and the assistant gets the real result. Anything outside them is refused. The assistant gets a clear error explaining why, so it can do something else or stop.

### Where to see what happened

- **Webhooks → event log** (the activity icon on the webhook) lists each delivery with its status, a link to the conversation, the tasks it created and a log of every tool call, auto-approved action and refused action.
- **Chat** shows the conversation, marked **Webhook**, on the Chat page of the account it ran as. Auto-approved actions are marked **Auto-approved**.
- Tasks it creates are labelled `webhook` and `webhook:<name>`.

## Calling it

Deliveries must be signed. Compute the HMAC-SHA256 of the raw request body, using the webhook's secret as the key, and send it in one of these headers:

- `X-Webhook-Signature: sha256=<hex>`, for your own scripts.
- `X-Hub-Signature-256: sha256=<hex>`, which GitHub sends when you set the webhook's secret there.
- `Sentry-Hook-Signature: <hex>`, which Sentry integrations send.

A plain secret in a header isn't accepted for assistant webhooks.

```bash
BODY='{"type":"build.failed","repo":"logs-saas","url":"https://ci.example.com/runs/42"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST "https://tasks.example.com/api/webhooks/receive/<webhook id>" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Signature: sha256=$SIG" \
  -H "X-Delivery-Id: run-42" \
  -d "$BODY"
```

The call returns `202` straight away, with `eventId`, `conversationId` and a `conversationUrl`, while the assistant works in the background.

**Retries run only once.** Send a delivery id that stays the same when the call is retried. That can be `X-Delivery-Id`, `Idempotency-Key`, or the sender's own header, such as GitHub's `X-GitHub-Delivery` or Sentry's `Request-ID`. A repeated id gets `200` with `"duplicate": true` and the original conversation. GitHub's `ping` event is answered without starting a conversation.

You can also manage webhooks from the [REST API](/docs/api).

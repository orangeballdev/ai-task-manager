// The Slack bot (Socket Mode) and its notification poller, as a service either
// process can host: the standalone integrations process (src/integrations/index.ts,
// `npm run dev`, the Helm chart) or the worker, when
// AI_TASK_MANAGER_INTEGRATIONS_IN_WORKER=1 (docker-compose.yml). Never run both
// against one database: each would open its own Socket Mode connection.
//
// @slack/bolt is imported only once Slack is configured, so a host where Slack is
// off doesn't pay for it.
import type { App } from "@slack/bolt";
import { registerSlackHandlers, startNotificationPoller } from "./slack";
import { prisma } from "./db";

interface SlackTokens {
  botToken: string;
  appToken: string;
}

async function getSlackTokens(): Promise<SlackTokens | null> {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: "slack" } });
    if (integration) {
      if (!integration.isEnabled) return null;
      const config = integration.config ? JSON.parse(integration.config as string) : {};
      const botToken = (config.botToken as string | undefined) || process.env.SLACK_BOT_TOKEN;
      const appToken = (config.appToken as string | undefined) || process.env.SLACK_APP_TOKEN;
      if (botToken && appToken) return { botToken, appToken };
      return null;
    }
  } catch (err) {
    console.error("[integrations] Failed to read integration config from DB:", err);
  }

  // Fall back to env vars when no DB record exists yet
  const botToken = process.env.SLACK_BOT_TOKEN;
  const appToken = process.env.SLACK_APP_TOKEN;
  if (botToken && appToken) return { botToken, appToken };
  return null;
}

// Hot-reload state
let currentBotToken: string | null = null;
let currentAppToken: string | null = null;
let currentApp: App | null = null;
let stopPoller: (() => void) | null = null;

async function stopCurrentApp() {
  if (stopPoller) { stopPoller(); stopPoller = null; }
  if (currentApp) {
    try { await currentApp.stop(); } catch { /* ignore */ }
    currentApp = null;
  }
  currentBotToken = null;
  currentAppToken = null;
}

async function reconcile() {
  const tokens = await getSlackTokens();

  if (!tokens) {
    if (currentApp) {
      console.log("[integrations] Slack integration disabled or unconfigured — stopping bot");
      await stopCurrentApp();
    }
    return;
  }

  // No change — nothing to do
  if (tokens.botToken === currentBotToken && tokens.appToken === currentAppToken) return;

  // Tokens changed (or first start) — (re)start
  if (currentApp) {
    console.log("[integrations] Slack credentials changed — restarting bot…");
    await stopCurrentApp();
  } else {
    console.log("[integrations] Starting Slack bot…");
  }

  currentBotToken = tokens.botToken;
  currentAppToken = tokens.appToken;

  const { App: BoltApp } = await import("@slack/bolt");
  const app = new BoltApp({
    token: tokens.botToken,
    appToken: tokens.appToken,
    socketMode: true,
  });

  registerSlackHandlers(app);
  await app.start();
  currentApp = app;
  stopPoller = startNotificationPoller(app.client);
  console.log("[integrations] Slack bot connected via Socket Mode");
}

const RECONCILE_INTERVAL_MS = 30_000;

/**
 * Connects the Slack bot if it's configured, then re-checks the configuration
 * every 30s (connecting, reconnecting with new tokens or disconnecting).
 * `beforeEachCheck` runs first on every round; the standalone process uses it to
 * restart after a backup restore. Returns once the first check has run.
 */
export async function startIntegrations(opts: { beforeEachCheck?: () => void } = {}): Promise<void> {
  let loggedIdle = false;
  const check = async () => {
    opts.beforeEachCheck?.();
    try {
      await reconcile();
    } catch (err) {
      console.error("[integrations] reconcile error:", err);
    }
    if (!currentApp && !loggedIdle) {
      console.log("[integrations] Slack not configured or disabled — checking again every 30s");
      loggedIdle = true;
    } else if (currentApp) {
      loggedIdle = false;
    }
  };
  await check();
  setInterval(check, RECONCILE_INTERVAL_MS);
}

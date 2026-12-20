// Small helpers shared by the repository chat (src/lib/repo-chat.ts): its message shape and
// writing a CLI connection's credentials before a one-off `claude` call.
//
// The in-app chat that creates tasks is the platform assistant (src/lib/assistant.ts),
// which creates tasks through tool calls; Slack runs on that assistant too
// (src/integrations/slack.ts).
import { writeFileSync, mkdirSync, existsSync } from "fs";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export function writeCliCredentials(configDir: string, credentialsJson: string) {
  try {
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
    writeFileSync(`${configDir}/.credentials.json`, credentialsJson, { encoding: "utf8", mode: 0o600 });
  } catch { /* non-fatal */ }
}

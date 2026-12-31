/**
 * The environment anything we launch for an agent starts from: agent and helper CLIs, their shell
 * commands, stdio MCP servers, git (it runs a repo's hooks) and package installers.
 *
 * Only the variables listed here are passed on, so one that points at a database or holds a
 * credential stays behind whatever it is called. Why it matters: on 2026-12-31 an agent working on
 * this repo ran a test that clears tables. It had inherited DATABASE_URL, so the test emptied the
 * live database. Never pass `process.env` to such a process (guarded by agent-env.test.ts).
 *
 * What a process can reach without being told where it is, is limited by agent-sandbox.ts.
 */

type Env = Record<string, string | undefined>;

/** Operators name extra variables for agents here: `NAME, PREFIX_*`. */
export const AGENT_ENV_VAR = "AI_TASK_MANAGER_AGENT_ENV";

const NAMES = new Set([
  // The system and the user.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "LANG", "LANGUAGE", "TZ", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI",
  "TMPDIR", "TMP", "TEMP", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "NODE_ENV",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
  // Reaching the internet through a proxy or a private certificate authority.
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  // Tools and where they are installed.
  "LD_LIBRARY_PATH", "NODE_PATH", "NODE_OPTIONS", "PYTHONPATH", "VIRTUAL_ENV", "NVM_DIR", "NVM_BIN", "PNPM_HOME", "BUN_INSTALL",
  "GOPATH", "GOROOT", "GOPROXY", "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "CHROME_PATH",
  "GH_PATH", "BROWSER",
]);
const PREFIXES = [
  "LC_", "XDG_", "NPM_CONFIG_", "PIP_", "UV_", "PLAYWRIGHT_", "PUPPETEER_", "HYPERFRAMES_", "CTM_",
  // The agent CLIs and how they sign in.
  "CLAUDE_", "ANTHROPIC_", "CODEX_", "OPENAI_",
];
const BEDROCK = ["AWS_"];
const VERTEX = ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "CLOUD_ML_REGION", "VERTEX_"];

const isOn = (value: string | undefined) => /^(1|true)$/i.test(value ?? "");

export function isAgentEnv(name: string, env: Env = {}): boolean {
  const upper = name.toUpperCase();
  if (NAMES.has(upper) || PREFIXES.some((p) => upper.startsWith(p))) return true;
  if (isOn(env.CLAUDE_CODE_USE_BEDROCK) && BEDROCK.some((p) => upper.startsWith(p))) return true;
  if (isOn(env.CLAUDE_CODE_USE_VERTEX) && VERTEX.some((p) => upper.startsWith(p))) return true;
  // The operator's choice to let git keep the host's variables (git-env.ts).
  if (isOn(env.AI_TASK_MANAGER_KEEP_GIT_ENV) || /^(yes|on)$/i.test(env.AI_TASK_MANAGER_KEEP_GIT_ENV ?? "")) {
    if (/^(GIT_|SSH_|AI_TASK_MANAGER_KEEP_GIT_ENV$)|^(EDITOR|VISUAL|PAGER)$/.test(upper)) return true;
  }
  return (env[AGENT_ENV_VAR] ?? "").split(/[\s,]+/).some((entry) => entry.endsWith("*") ? entry.length > 1 && name.startsWith(entry.slice(0, -1)) : entry === name);
}

export function agentBaseEnv(source: Env = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => isAgentEnv(name, source))) as NodeJS.ProcessEnv;
}

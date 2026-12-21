/**
 * Outbound proxy support for `fetch`.
 *
 * Node's built-in `fetch` (undici) ignores HTTP_PROXY / HTTPS_PROXY / NO_PROXY,
 * unlike curl, git and the agent CLIs. Every process entry point (the Next.js
 * server via instrumentation.node.ts, the worker, the integrations process)
 * calls installProxyDispatcher() once at startup, which swaps undici's global
 * dispatcher for an EnvHttpProxyAgent. Node's `fetch` reads that dispatcher
 * from a global symbol, so every `fetch` in the process — our own, the
 * Anthropic SDK's, Next.js's patched one — then honours the proxy variables
 * without any per-call changes.
 *
 * With none of the proxy variables set nothing is installed, so behaviour is
 * exactly what it was. Upper- and lowercase variants are both read (lowercase
 * wins, as with curl); HTTPS_PROXY falls back to HTTP_PROXY; NO_PROXY accepts
 * comma/space separated hosts, `.domain` / `*.domain` suffixes, `host:port`
 * and `*`.
 *
 * Callers that pass their own `dispatcher` (the PKI provider) bypass this and
 * handle proxying themselves.
 */
import { EnvHttpProxyAgent, setGlobalDispatcher, type Dispatcher } from "undici";

type Env = Record<string, string | undefined>;

export interface ProxySettings {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

const globalForProxy = globalThis as unknown as { __ctmProxyDispatcher?: Dispatcher };

function pick(env: Env, name: string): string | undefined {
  const value = env[name.toLowerCase()] ?? env[name.toUpperCase()];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** The proxy variables from `env`, with empty values treated as unset. */
export function proxySettingsFromEnv(env: Env = process.env): ProxySettings {
  return {
    httpProxy: pick(env, "http_proxy"),
    httpsProxy: pick(env, "https_proxy"),
    noProxy: pick(env, "no_proxy"),
  };
}

/** True when a proxy URL is configured (NO_PROXY alone changes nothing). */
export function hasProxyConfigured(settings: ProxySettings): boolean {
  return !!(settings.httpProxy || settings.httpsProxy);
}

/** Strips credentials from a proxy URL so it's safe to log. */
export function redactProxyUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "(invalid URL)";
  }
}

/** Builds the proxy-aware dispatcher, or null when no proxy is configured. */
export function createProxyDispatcher(settings: ProxySettings): Dispatcher | null {
  if (!hasProxyConfigured(settings)) return null;
  return new EnvHttpProxyAgent({
    httpProxy: settings.httpProxy,
    // Like undici's own default: HTTPS traffic uses HTTP_PROXY when HTTPS_PROXY is unset.
    httpsProxy: settings.httpsProxy ?? settings.httpProxy,
    noProxy: settings.noProxy ?? "",
    // Plain-HTTP requests are forwarded, not tunnelled with CONNECT (undici's default): many
    // proxies refuse CONNECT to port 80, and undici then retries forever. HTTPS still tunnels.
    proxyTunnel: false,
  });
}

/**
 * Routes every `fetch` in this process through the configured proxy. Idempotent;
 * returns true when a proxy dispatcher is (now) installed. Call it after the
 * environment is loaded (e.g. after `dotenv/config`).
 */
export function installProxyDispatcher(env: Env = process.env): boolean {
  if (globalForProxy.__ctmProxyDispatcher) return true;
  const settings = proxySettingsFromEnv(env);
  let dispatcher: Dispatcher | null;
  try {
    dispatcher = createProxyDispatcher(settings);
  } catch (err) {
    // A malformed proxy URL shouldn't take the process down; fetch then goes direct as before.
    console.error("[proxy] Ignoring invalid proxy configuration:", err instanceof Error ? err.message : err);
    return false;
  }
  if (!dispatcher) return false;
  setGlobalDispatcher(dispatcher);
  globalForProxy.__ctmProxyDispatcher = dispatcher;
  const parts = [
    settings.httpProxy && `http=${redactProxyUrl(settings.httpProxy)}`,
    settings.httpsProxy && `https=${redactProxyUrl(settings.httpsProxy)}`,
    settings.noProxy && `no_proxy=${settings.noProxy}`,
  ].filter(Boolean);
  console.log(`[proxy] Routing fetch through proxy (${parts.join(", ")})`);
  return true;
}

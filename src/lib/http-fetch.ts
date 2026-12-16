/**
 * The one `fetch` for outbound HTTP from server-side code (Next.js routes, the
 * worker, the integrations process). Use it instead of the global `fetch`.
 *
 * It makes sure the proxy dispatcher (HTTP_PROXY / HTTPS_PROXY / NO_PROXY, see
 * http-proxy.ts) is installed before the first request, so a call from a code
 * path that didn't go through one of the startup preloads (a script, a test, a
 * new entry point) still honours the proxy. With no proxy variables set it is
 * exactly the global `fetch`.
 *
 * It looks `globalThis.fetch` up on every call rather than capturing it, so
 * tests that stub the global still intercept these requests.
 *
 * Not for browser code ("use client" components, fetch-json.ts, the chunked
 * upload client): the browser handles proxies itself.
 */
import { installProxyDispatcher } from "./http-proxy";

let proxyChecked = false;

export function httpFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (!proxyChecked) {
    proxyChecked = true;
    installProxyDispatcher();
  }
  return globalThis.fetch(input, init);
}

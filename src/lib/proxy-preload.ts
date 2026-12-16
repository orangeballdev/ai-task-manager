/**
 * Side-effect import for process entry points: makes every `fetch` honour
 * HTTP_PROXY / HTTPS_PROXY / NO_PROXY (see http-proxy.ts). Import it after the
 * environment is loaded (`dotenv/config`) and before anything makes requests.
 */
import { installProxyDispatcher } from "./http-proxy";

installProxyDispatcher();

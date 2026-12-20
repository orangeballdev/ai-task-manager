// Must stay first: patches `http` before any HTTP client loads (see the module).
import "../lib/otel-preload";
import "dotenv/config";
// After dotenv so proxy variables from .env count: routes every fetch through HTTP(S)_PROXY.
import "../lib/proxy-preload";
import { prisma } from "./db";
import { isRestartPending, restartForRestore } from "../lib/restart-signal";
import { initTelemetry } from "../lib/otel";
import { startIntegrations } from "./service";

// The standalone integrations process (`npm run dev`, the Helm chart). docker-compose
// runs the same service inside the worker instead (see ./service.ts).
async function main() {
  // OpenTelemetry export (Settings → Observability); re-reads its settings on its own.
  await initTelemetry({
    role: "integrations",
    loadSettings: async () => {
      const rows: { key: string; value: string }[] = await prisma.setting.findMany();
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    },
  });

  await startIntegrations({
    // A backup restore swaps out the SQLite file this process has open — this
    // process has no in-flight work of its own, so it's always safe to restart
    // as soon as we notice.
    beforeEachCheck: () => {
      if (isRestartPending()) restartForRestore("Detected a completed database restore");
    },
  });
}

main().catch((err) => {
  console.error("[integrations] Fatal error:", err);
  process.exit(1);
});

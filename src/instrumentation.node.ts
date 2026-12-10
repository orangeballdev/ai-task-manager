import "@/lib/otel-preload";
import { prisma } from "@/lib/db";
import { initTelemetry } from "@/lib/otel";

export async function startTelemetry(): Promise<void> {
  try {
    await initTelemetry({
      role: "app",
      loadSettings: async () => {
        const rows: { key: string; value: string }[] = await prisma.setting.findMany();
        return Object.fromEntries(rows.map((r) => [r.key, r.value]));
      },
    });
  } catch (err) {
    console.error("[otel] Failed to initialise telemetry:", err);
  }
}

/** Moves the old Library's files into Files → Agent tools (idempotent; the worker does it too). */
export async function migrateLibrary(): Promise<void> {
  const { migrateLibraryOnStartup } = await import("@/lib/agent-tool-files-store");
  await migrateLibraryOnStartup(prisma);
}

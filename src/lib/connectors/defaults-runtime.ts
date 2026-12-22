/**
 * Resolves the connectors a new task gets: an explicit `connectors` value (validated
 * strictly; an agent's tasks pass the agent's connectors here), else the workload default from
 * the Connectors & Vault page (`connector_workload_defaults`). The result is stored on the
 * task, so the worker never enables a connector the task didn't ask for.
 */
import { prisma } from "@/lib/db";
import {
  CONNECTORS_ENABLED,
  CONNECTOR_WORKLOAD_DEFAULTS_KEY,
  normalizeWorkloadDefaults,
  parseConnectorsInput,
  resolveTaskConnectors,
  serializeConnectors,
  type ConnectorTypeId,
} from "./registry";

export async function getWorkloadConnectorDefaults(): Promise<Record<string, ConnectorTypeId[]>> {
  if (!CONNECTORS_ENABLED) return {};
  const row = await prisma.setting.findUnique({ where: { key: CONNECTOR_WORKLOAD_DEFAULTS_KEY } });
  return normalizeWorkloadDefaults(row?.value ?? "{}");
}

export async function resolveConnectorsForNewTask(
  explicit: unknown,
  workload: string,
): Promise<{ ok: true; value: string | null } | { ok: false; message: string }> {
  if (explicit !== undefined) {
    const parsed = parseConnectorsInput(explicit);
    if (!parsed.ok) return parsed;
    return { ok: true, value: serializeConnectors(parsed.value) };
  }
  const workloadDefaults = await getWorkloadConnectorDefaults();
  return { ok: true, value: serializeConnectors(resolveTaskConnectors(undefined, workloadDefaults[workload])) };
}

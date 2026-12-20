/**
 * Every connector tool, by connector type. Add a new connector's tools here.
 */
import type { ConnectorTypeId } from "../registry";
import type { ConnectorToolDef } from "./types";
import { GOOGLE_CALENDAR_TOOLS } from "./google-calendar";
import { GMAIL_TOOLS } from "./gmail";
import { GOOGLE_DRIVE_TOOLS } from "./google-drive";
import { NOTION_TOOLS } from "./notion";

export const CONNECTOR_TOOLS: Record<ConnectorTypeId, ConnectorToolDef[]> = {
  "google-calendar": GOOGLE_CALENDAR_TOOLS,
  gmail: GMAIL_TOOLS,
  "google-drive": GOOGLE_DRIVE_TOOLS,
  notion: NOTION_TOOLS,
};

export const ALL_CONNECTOR_TOOLS: ConnectorToolDef[] = Object.values(CONNECTOR_TOOLS).flat();

export function findConnectorTool(name: string): ConnectorToolDef | undefined {
  return ALL_CONNECTOR_TOOLS.find((t) => t.name === name);
}

export type { ConnectorToolDef } from "./types";

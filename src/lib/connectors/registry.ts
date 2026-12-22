/**
 * Connectors — the user's external accounts (Google Calendar, Gmail, Google Drive,
 * Notion, …) that agents can use through the worker's connectors MCP server.
 *
 * This file is the *pure* registry: which connector types exist, which OAuth provider
 * signs each one in, the read-only scopes they always ask for, and the opt-in write
 * capabilities (each with the extra scopes it needs). It also normalizes a task's
 * connector selection. No DB or network access, so client components import it too.
 * Unit-tested in src/lib/__tests__/connectors.test.ts.
 *
 * Adding a connector type (e.g. Slack, GitHub issues, RSS):
 *   1. an entry in CONNECTOR_TYPES here (and an OAuth provider in OAUTH_PROVIDERS if it
 *      signs in with a new one — see src/lib/connectors/oauth.ts),
 *   2. its tools in src/lib/connectors/tools/<type>.ts, registered in
 *      src/lib/connectors/tools/index.ts (write tools name the capability they need),
 *   3. a `testConnection` branch in src/lib/connectors/service-runtime.ts.
 * The Connectors & Vault page (/vault), the task form, the API/MCP validation and the worker
 * all read the registry, so nothing else needs to change.
 */

/**
 * Connectors are switched off for now: every type needs an OAuth app the user registers with the
 * provider, which is too much setup. While this is false nothing offers or uses them (settings,
 * task form, API, MCP, docs, worker); stored selections and accounts are kept, and an account
 * connected earlier can still be disconnected. Set it to true to bring them back.
 */
export const CONNECTORS_ENABLED: boolean = false;

export const CONNECTORS_OFF_MESSAGE = "Connectors are currently switched off. Leave 'connectors' out, or attach an MCP server in Settings → MCP Servers.";

export const CONNECTOR_TYPE_IDS = ["google-calendar", "gmail", "google-drive", "notion"] as const;
export type ConnectorTypeId = (typeof CONNECTOR_TYPE_IDS)[number];

export type OAuthProviderId = "google" | "notion";

export const CONNECTOR_STATUSES = ["pending", "connected", "expired", "error"] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

export interface ConnectorCapability {
  /** Stable id stored in Connector.capabilities. Never rename. */
  id: string;
  label: string;
  description: string;
  /** Extra OAuth scopes the capability needs on top of the read scopes. */
  scopes: string[];
}

export interface ConnectorTypeDef {
  id: ConnectorTypeId;
  name: string;
  /** Short description shown on the settings card and the task form. */
  description: string;
  oauthProvider: OAuthProviderId;
  /** Scopes always requested: read-only access plus whatever identifies the account. */
  readScopes: string[];
  /** Opt-in write capabilities. Each is off until the user turns it on for the connector. */
  capabilities: ConnectorCapability[];
  /** Human description of what read access covers (shown next to the scopes). */
  readAccess: string;
}

const GOOGLE_IDENTITY_SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email"];

export const CONNECTOR_TYPES: readonly ConnectorTypeDef[] = [
  {
    id: "google-calendar",
    name: "Google Calendar",
    description: "List and search events in a date range.",
    oauthProvider: "google",
    readScopes: [...GOOGLE_IDENTITY_SCOPES, "https://www.googleapis.com/auth/calendar.readonly"],
    readAccess: "Read your calendars and events.",
    capabilities: [
      {
        id: "create_events",
        label: "Create events",
        description: "Lets agents add events to your calendars.",
        scopes: ["https://www.googleapis.com/auth/calendar.events"],
      },
    ],
  },
  {
    id: "gmail",
    name: "Gmail",
    description: "Search mail and read messages and threads.",
    oauthProvider: "google",
    readScopes: [...GOOGLE_IDENTITY_SCOPES, "https://www.googleapis.com/auth/gmail.readonly"],
    readAccess: "Read your messages, threads and labels.",
    capabilities: [
      {
        id: "drafts",
        label: "Create drafts",
        description: "Lets agents save drafts in your mailbox. Nothing is sent.",
        scopes: ["https://www.googleapis.com/auth/gmail.compose"],
      },
      {
        id: "send",
        label: "Send email",
        description: "Lets agents send email as you, without review. Leave off unless a task really must send.",
        scopes: ["https://www.googleapis.com/auth/gmail.send"],
      },
    ],
  },
  {
    id: "google-drive",
    name: "Google Drive",
    description: "Search, list and read files; Docs and Sheets are exported as text or CSV.",
    oauthProvider: "google",
    readScopes: [...GOOGLE_IDENTITY_SCOPES, "https://www.googleapis.com/auth/drive.readonly"],
    readAccess: "Read your files and their contents.",
    capabilities: [
      {
        id: "upload",
        label: "Upload files",
        description: "Lets agents upload new files to your Drive.",
        scopes: ["https://www.googleapis.com/auth/drive.file"],
      },
    ],
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search, and read pages and databases shared with the integration.",
    oauthProvider: "notion",
    // Notion has no OAuth scopes: access is the pages the user shares during sign-in,
    // and the integration's capabilities set in Notion. Write access is enforced here.
    readScopes: [],
    readAccess: "Read the pages and databases you share with the integration.",
    capabilities: [
      {
        id: "edit_pages",
        label: "Create and update pages",
        description: "Lets agents create pages and update page properties and content. The Notion integration must also have its insert/update content capabilities.",
        scopes: [],
      },
    ],
  },
];

export function getConnectorType(id: string): ConnectorTypeDef | undefined {
  return CONNECTOR_TYPES.find((t) => t.id === id);
}

export function isConnectorType(v: unknown): v is ConnectorTypeId {
  return typeof v === "string" && (CONNECTOR_TYPE_IDS as readonly string[]).includes(v);
}

export function isConnectorStatus(v: unknown): v is ConnectorStatus {
  return typeof v === "string" && (CONNECTOR_STATUSES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// Capabilities and scopes
// ---------------------------------------------------------------------------

/** Keep only the capability ids the type defines, de-duplicated, in registry order. */
export function normalizeCapabilities(type: ConnectorTypeDef, input: unknown): string[] {
  const raw = parseJsonArray(input);
  const wanted = new Set(raw.filter((v): v is string => typeof v === "string"));
  return type.capabilities.filter((c) => wanted.has(c.id)).map((c) => c.id);
}

/** Every scope to request for these capabilities (read scopes first, de-duplicated). */
export function scopesFor(type: ConnectorTypeDef, capabilities: string[]): string[] {
  const out = new Set(type.readScopes);
  for (const c of type.capabilities) if (capabilities.includes(c.id)) c.scopes.forEach((s) => out.add(s));
  return [...out];
}

/**
 * Whether a capability is usable: switched on for the connector *and* every scope it
 * needs was actually granted. A user can untick a box on Google's consent screen, so
 * asking for a scope isn't the same as getting it.
 */
export function capabilityGranted(
  type: ConnectorTypeDef,
  capabilityId: string,
  enabled: string[],
  grantedScopes: string[],
): boolean {
  const cap = type.capabilities.find((c) => c.id === capabilityId);
  if (!cap || !enabled.includes(capabilityId)) return false;
  return cap.scopes.every((s) => grantedScopes.includes(s));
}

/** The capabilities that need scopes the connector doesn't have yet (so a new sign-in is required). */
export function capabilitiesNeedingConsent(type: ConnectorTypeDef, capabilities: string[], grantedScopes: string[]): string[] {
  return type.capabilities
    .filter((c) => capabilities.includes(c.id) && c.scopes.some((s) => !grantedScopes.includes(s)))
    .map((c) => c.id);
}

// ---------------------------------------------------------------------------
// Per-task selection (Task.connectors)
// ---------------------------------------------------------------------------

function parseJsonArray(input: unknown): unknown[] {
  let value = input;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (!trimmed.startsWith("[")) return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
    try {
      value = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value : [];
}

/**
 * Coerce stored or user input into a clean list of known connector type ids
 * (de-duplicated, registry order). Unknown ids are dropped, so removing a type from
 * the registry never makes old tasks unreadable. Accepts an array, a JSON string or a
 * comma-separated string.
 */
export function normalizeConnectorSelection(input: unknown): ConnectorTypeId[] {
  const wanted = new Set(parseJsonArray(input).filter((v): v is string => typeof v === "string").map((v) => v.trim()));
  return CONNECTOR_TYPE_IDS.filter((id) => wanted.has(id));
}

/** The stored selection that's in effect: none while connectors are switched off. */
export function activeConnectors(input: unknown): ConnectorTypeId[] {
  return CONNECTORS_ENABLED ? normalizeConnectorSelection(input) : [];
}

/** Stored form of a task's selection: a JSON array, or null for none. */
export function serializeConnectors(input: unknown): string | null {
  const list = normalizeConnectorSelection(input);
  return list.length > 0 ? JSON.stringify(list) : null;
}

/**
 * Strict validation for API / MCP callers: an explicit value must be an array of known
 * type ids (or null / [] for none). Returns the cleaned list, or an error message. While
 * connectors are switched off, only "none" is accepted.
 */
export function parseConnectorsInput(input: unknown, enabled: boolean = CONNECTORS_ENABLED): { ok: true; value: ConnectorTypeId[] } | { ok: false; message: string } {
  if (input === null) return { ok: true, value: [] };
  if (!Array.isArray(input) || !input.every((v) => typeof v === "string")) {
    return { ok: false, message: `'connectors' must be a list of connector types: ${CONNECTOR_TYPE_IDS.join(", ")}.` };
  }
  if (!enabled) return input.length === 0 ? { ok: true, value: [] } : { ok: false, message: CONNECTORS_OFF_MESSAGE };
  const unknown = input.filter((v) => !isConnectorType(v.trim()));
  if (unknown.length > 0) {
    return { ok: false, message: `'connectors': unknown connector ${unknown.map((u) => `'${u}'`).join(", ")}. Known: ${CONNECTOR_TYPE_IDS.join(", ")}.` };
  }
  return { ok: true, value: normalizeConnectorSelection(input) };
}

/** Setting row: JSON map workload id → connector type ids new tasks of that workload get. */
export const CONNECTOR_WORKLOAD_DEFAULTS_KEY = "connector_workload_defaults";

export function normalizeWorkloadDefaults(input: unknown): Record<string, ConnectorTypeId[]> {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, ConnectorTypeId[]> = {};
  for (const [workload, list] of Object.entries(value as Record<string, unknown>)) {
    const clean = normalizeConnectorSelection(list);
    if (clean.length > 0 && /^[a-z0-9-]{1,40}$/.test(workload)) out[workload] = clean;
  }
  return out;
}

/**
 * The connectors a new task gets. The one rule (same as every other task default): a
 * value the caller passed — including `[]`/`null`, "none" — always wins; only when the
 * caller left it out (`undefined`) does the workload's default apply. An agent's tasks get
 * the agent's connectors as an explicit value. Saved repositories have no connector default.
 * Resolved once at creation and stored on the task, so the worker never enables a connector
 * the task didn't ask for.
 */
export function resolveTaskConnectors(explicit: unknown, workloadDefault: unknown): ConnectorTypeId[] {
  if (explicit !== undefined) return normalizeConnectorSelection(explicit);
  return normalizeConnectorSelection(workloadDefault);
}

// ---------------------------------------------------------------------------
// Public view
// ---------------------------------------------------------------------------

/** The DB row shape (JSON columns still serialized). */
export interface ConnectorRow {
  id: string;
  type: string;
  name: string;
  ownerUserId: string | null;
  accountLabel: string | null;
  status: string;
  statusMessage: string | null;
  credentials: string | null;
  scopes: string;
  capabilities: string;
  connectedAt: Date | null;
  lastUsedAt: Date | null;
  lastTestedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function parseScopes(raw: string | null | undefined): string[] {
  return parseJsonArray(raw ?? "[]").filter((v): v is string => typeof v === "string");
}

/** What the API returns for a connector — never the credentials. */
export function toPublicConnector(row: ConnectorRow) {
  const type = getConnectorType(row.type);
  const scopes = parseScopes(row.scopes);
  const capabilities = type ? normalizeCapabilities(type, row.capabilities) : [];
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    accountLabel: row.accountLabel,
    status: isConnectorStatus(row.status) ? row.status : "error",
    statusMessage: row.statusMessage,
    scopes,
    capabilities,
    /** Capabilities switched on whose scopes weren't granted — a new sign-in fixes it. */
    capabilitiesNeedingConsent: type ? capabilitiesNeedingConsent(type, capabilities, scopes) : [],
    hasCredentials: Boolean(row.credentials),
    connectedAt: row.connectedAt,
    lastUsedAt: row.lastUsedAt,
    lastTestedAt: row.lastTestedAt,
    createdAt: row.createdAt,
  };
}

export type PublicConnector = ReturnType<typeof toPublicConnector>;

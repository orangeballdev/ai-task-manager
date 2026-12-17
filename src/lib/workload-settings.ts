// The DB half of workload plugins: reading/writing the enabled map, seeding starter teams,
// and loading what validateWorkloadTask()/explainWhyNotRunnable() need. Takes the Prisma
// client as a parameter so the app (src/lib/db.ts) and the worker (its own client) share it.
// The pure rules are in src/plugins/registry.ts, src/lib/workloads.ts and src/lib/capabilities.ts.
import { createHash } from "node:crypto";
import {
  ENABLE_PLUGINS_ENV,
  getWorkloadPlugin,
  resolveEnabledPlugins,
  WORKLOAD_PLUGINS,
  WORKLOAD_PLUGINS_SETTING,
  WORKLOAD_SEEDED_TEAMS_SETTING,
  WORKLOAD_STARTER_TEAM_STATE_SETTING,
} from "../plugins/registry";
import type { StarterTeam, WorkloadManifest } from "../plugins/types";
import type { HeartbeatLike } from "./capabilities";
import type { WorkloadTaskContext } from "./workloads";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Db = any;

export async function getEnabledPlugins(db: Db): Promise<Record<string, boolean>> {
  const row = await db.setting.findUnique({ where: { key: WORKLOAD_PLUGINS_SETTING } });
  return resolveEnabledPlugins(row?.value ?? null, process.env[ENABLE_PLUGINS_ENV]);
}

/** Context for validateWorkloadTask(): enabled map + storage connections. */
export async function loadWorkloadContext(db: Db, existingWorkload?: string | null): Promise<WorkloadTaskContext> {
  const [enabled, connections] = await Promise.all([
    getEnabledPlugins(db),
    db.storageConnection.findMany({ select: { id: true, isEnabled: true, writable: true } }),
  ]);
  return { enabled, storageConnections: connections, existingWorkload };
}

export async function listHeartbeats(db: Db): Promise<(HeartbeatLike & { components?: string | null })[]> {
  return db.workerHeartbeat.findMany({ orderBy: { lastSeenAt: "desc" } });
}

export interface SeedPlan {
  create: StarterTeam[];
  /** Keys to record as seeded (including ones skipped because the name is taken). */
  markSeeded: string[];
}

/**
 * Pure: which starter teams to create for a plugin. A team is seeded at most once (its key
 * is recorded), so one the user deleted or renamed is never re-created, and it's skipped
 * (but still recorded) when a team with that name already exists.
 */
export function planStarterTeamSeeding(
  plugin: Pick<WorkloadManifest, "starterTeams">,
  seededKeys: string[],
  existingTeamNames: string[],
): SeedPlan {
  const seeded = new Set(seededKeys);
  const names = new Set(existingTeamNames.map((n) => n.trim().toLowerCase()));
  const create: StarterTeam[] = [];
  const markSeeded: string[] = [];
  for (const team of plugin.starterTeams ?? []) {
    if (seeded.has(team.key)) continue;
    markSeeded.push(team.key);
    if (!names.has(team.name.trim().toLowerCase())) create.push(team);
  }
  return { create, markSeeded };
}

export function parseSeededKeys(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Per seeded starter team: its team id and, per manifest member name, the member id + hash of the instructions we shipped. */
export type StarterTeamState = Record<string, { teamId: string; members: Record<string, { memberId: string; hash: string }> }>;

export function hashInstructions(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function parseStarterTeamState(raw: string | null | undefined): StarterTeamState {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: StarterTeamState = {};
    for (const [key, entry] of Object.entries(v as Record<string, unknown>)) {
      const e = entry as { teamId?: unknown; members?: unknown };
      if (typeof e?.teamId !== "string" || !e.members || typeof e.members !== "object") continue;
      const members: StarterTeamState[string]["members"] = {};
      for (const [name, m] of Object.entries(e.members as Record<string, { memberId?: unknown; hash?: unknown }>)) {
        if (typeof m?.memberId === "string" && typeof m.hash === "string") members[name] = { memberId: m.memberId, hash: m.hash };
      }
      out[key] = { teamId: e.teamId, members };
    }
    return out;
  } catch {
    return {};
  }
}

interface DbTeamForSync {
  id: string;
  name: string;
  workload: string | null;
  members: { id: string; name: string; instructions: string }[];
}

export interface StarterTeamSyncPlan {
  updates: { memberId: string; instructions: string }[];
  state: StarterTeamState;
}

/**
 * Pure: which seeded starter-team members to bring up to date with the manifest. A member is
 * updated only when its current instructions hash to what we last shipped (so the user hasn't
 * touched them) and the manifest now ships something different. A member the user edited,
 * deleted or a team they deleted is left alone for good. Members are matched by the id we
 * recorded, so renaming a member in the UI doesn't stop updates.
 *
 * A team seeded before this state existed (key in `seededKeys`, no state entry) is adopted:
 * found by name + workload, each member matched by name, and only a member whose text equals
 * the current manifest's is recorded as unedited — anything else is assumed to be the user's.
 */
export function planStarterTeamSync(
  plugin: Pick<WorkloadManifest, "id" | "starterTeams">,
  seededKeys: string[],
  state: StarterTeamState,
  teams: DbTeamForSync[],
  hash: (text: string) => string = hashInstructions,
): StarterTeamSyncPlan {
  const next: StarterTeamState = { ...state };
  const updates: StarterTeamSyncPlan["updates"] = [];
  for (const starter of plugin.starterTeams ?? []) {
    let entry = next[starter.key];
    if (!entry) {
      if (!seededKeys.includes(starter.key)) continue;
      const team = teams.find((t) => t.workload === plugin.id && t.name.trim().toLowerCase() === starter.name.trim().toLowerCase());
      if (!team) continue;
      const members: StarterTeamState[string]["members"] = {};
      for (const m of starter.members) {
        const dbMember = team.members.find((x) => x.name === m.name);
        // An empty hash never matches, so a member that already differs is treated as edited.
        if (dbMember) members[m.name] = { memberId: dbMember.id, hash: dbMember.instructions === m.instructions ? hash(m.instructions) : "" };
      }
      next[starter.key] = { teamId: team.id, members };
      continue;
    }
    const team = teams.find((t) => t.id === entry!.teamId);
    if (!team) continue;
    entry = { ...entry, members: { ...entry.members } };
    for (const m of starter.members) {
      const rec = entry.members[m.name];
      if (!rec) continue;
      const dbMember = team.members.find((x) => x.id === rec.memberId);
      if (!dbMember || hash(dbMember.instructions) !== rec.hash) continue;
      const shipped = hash(m.instructions);
      if (shipped === rec.hash) continue;
      updates.push({ memberId: dbMember.id, instructions: m.instructions });
      entry.members[m.name] = { ...rec, hash: shipped };
    }
    next[starter.key] = entry;
  }
  return { updates, state: next };
}

async function saveSetting(db: Db, key: string, value: string): Promise<void> {
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/** Creates a plugin's starter teams if they haven't been seeded before, then refreshes unedited members of ones that were. Returns the names created. */
export async function seedStarterTeams(db: Db, pluginId: string): Promise<string[]> {
  const plugin = getWorkloadPlugin(pluginId);
  if (!plugin?.starterTeams?.length) return [];
  const [seededRow, stateRow, teams] = await Promise.all([
    db.setting.findUnique({ where: { key: WORKLOAD_SEEDED_TEAMS_SETTING } }),
    db.setting.findUnique({ where: { key: WORKLOAD_STARTER_TEAM_STATE_SETTING } }),
    db.team.findMany({ select: { id: true, name: true, workload: true, members: { select: { id: true, name: true, instructions: true } } } }),
  ]);
  let seededKeys = parseSeededKeys(seededRow?.value);
  const state = parseStarterTeamState(stateRow?.value);
  const plan = planStarterTeamSeeding(plugin, seededKeys, teams.map((t: { name: string }) => t.name));
  for (const team of plan.create) {
    const created = await db.team.create({
      data: {
        name: team.name,
        workload: plugin.id,
        members: {
          create: team.members.map((m, position) => ({
            name: m.name,
            instructions: m.instructions,
            position,
            requiresApproval: Boolean(m.requiresApproval),
            ...(m.effort && { effort: m.effort }),
            ...(m.modelTier && { modelTier: m.modelTier }),
          })),
        },
      },
      include: { members: { select: { id: true, name: true } } },
    });
    const members: StarterTeamState[string]["members"] = {};
    for (const m of team.members) {
      const row = created.members.find((x: { name: string }) => x.name === m.name);
      if (row) members[m.name] = { memberId: row.id, hash: hashInstructions(m.instructions) };
    }
    state[team.key] = { teamId: created.id, members };
  }
  if (plan.markSeeded.length > 0) {
    seededKeys = [...seededKeys, ...plan.markSeeded];
    await saveSetting(db, WORKLOAD_SEEDED_TEAMS_SETTING, JSON.stringify(seededKeys));
  }

  const sync = planStarterTeamSync(plugin, seededKeys, state, teams);
  for (const u of sync.updates) {
    await db.teamMember.update({ where: { id: u.memberId }, data: { instructions: u.instructions } });
  }
  const before = stateRow?.value ?? "{}";
  const after = JSON.stringify(sync.state);
  if (after !== before) await saveSetting(db, WORKLOAD_STARTER_TEAM_STATE_SETTING, after);
  return plan.create.map((t) => t.name);
}

/** Seeds starter teams for every enabled plugin and refreshes unedited members of seeded ones (worker startup — covers upgrades). */
export async function seedEnabledStarterTeams(db: Db): Promise<string[]> {
  const enabled = await getEnabledPlugins(db);
  const created: string[] = [];
  for (const p of WORKLOAD_PLUGINS) if (enabled[p.id]) created.push(...(await seedStarterTeams(db, p.id)));
  return created;
}

/**
 * Turns a plugin on or off (Settings → Plugins). Writes the whole resolved map so the
 * installer's env default stops applying once the user has made a choice. Enabling seeds
 * the plugin's starter teams. Existing tasks are never touched.
 */
export async function setPluginEnabled(db: Db, pluginId: string, enabled: boolean): Promise<{ ok: true; enabled: Record<string, boolean>; seededTeams: string[] } | { ok: false; message: string }> {
  const plugin = getWorkloadPlugin(pluginId);
  if (!plugin) return { ok: false, message: `Unknown workload plugin '${pluginId}'.` };
  if (plugin.core && !enabled) return { ok: false, message: `The ${plugin.label} workload is a core plugin and can't be disabled.` };
  const current = await getEnabledPlugins(db);
  const next = { ...current, [plugin.id]: enabled };
  const value = JSON.stringify(next);
  await db.setting.upsert({
    where: { key: WORKLOAD_PLUGINS_SETTING },
    create: { key: WORKLOAD_PLUGINS_SETTING, value },
    update: { value },
  });
  const seededTeams = enabled ? await seedStarterTeams(db, plugin.id) : [];
  return { ok: true, enabled: next, seededTeams };
}

// Agent-team management shared by the public /api/v1/teams routes and the MCP team
// tools (create_team, update_team, delete_team, add/update/remove/reorder_team_member).
// Both go through here so they validate, look up and fail the same way; the actual
// writes are the src/lib/teams.ts functions the Teams page's internal /api/teams
// routes use. Request parsing is pure (parse*Input, unit-tested); the rest does I/O.
import { prisma } from "./db";
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  deleteTeamMember,
  getTeam,
  listTeams,
  reorderTeamMembers,
  updateTeam,
  updateTeamMember,
  type TeamData,
  type TeamMemberData,
} from "./teams";
import { isKnownWorkload, WORKLOAD_PLUGINS } from "../plugins/registry";
import { EFFORT_LEVELS, SMART_CHOICE, normalizeEffortChoice, type TaskEffortChoice } from "./effort";
import { MODEL_TIERS, normalizeModelTier, type StageModelTier } from "./model-tiers";

export type TeamServiceErrorCode =
  | "invalid_request"
  | "team_not_found"
  | "member_not_found"
  | "team_in_use";

export type TeamServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; code: TeamServiceErrorCode; message: string };

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function fail(status: 400 | 404 | 409, code: TeamServiceErrorCode, message: string): TeamServiceResult<never> {
  return { ok: false, status, code, message };
}

/**
 * Task statuses that still need their team: the worker reads the team (or resumes the
 * pipeline) when such a task runs next. Deleting the team sets the tasks' teamId to
 * null, so they'd silently run as a single agent instead.
 */
export const TEAM_IN_USE_STATUSES = ["pending", "running", "paused", "throttled", "awaiting_approval"] as const;

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface PublicTeamMember {
  id: string;
  name: string;
  /** Full instructions, never truncated, so a client can edit and send them back. */
  instructions: string;
  /** Zero-based stage order. */
  position: number;
  requiresApproval: boolean;
  /** Effort override for this stage (a task effort level or "smart"); null = inherit the task's. */
  effort: TaskEffortChoice | null;
  /** Provider-agnostic model tier (fast / balanced / strong); null = inherit the task's model. */
  modelTier: StageModelTier | null;
}

export interface PublicTeam {
  id: string;
  name: string;
  isDefault: boolean;
  /** Workload plugin id the team is for; null = any workload. */
  workload: string | null;
  members: PublicTeamMember[];
  createdAt: string;
  updatedAt: string;
}

export function serializeTeamMember(m: TeamMemberData): PublicTeamMember {
  return {
    id: m.id,
    name: m.name,
    instructions: m.instructions,
    position: m.position,
    requiresApproval: m.requiresApproval,
    effort: normalizeEffortChoice(m.effort),
    modelTier: normalizeModelTier(m.modelTier),
  };
}

export function serializeTeam(t: TeamData): PublicTeam {
  return {
    id: t.id,
    name: t.name,
    isDefault: t.isDefault,
    workload: t.workload ?? null,
    members: [...t.members].sort((a, b) => a.position - b.position).map(serializeTeamMember),
    createdAt: new Date(t.createdAt).toISOString(),
    updatedAt: new Date(t.updatedAt).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Pure request parsing
// ---------------------------------------------------------------------------

export interface MemberInput {
  name: string;
  instructions: string;
  requiresApproval: boolean;
  effort: TaskEffortChoice | null;
  modelTier: StageModelTier | null;
}

export interface CreateTeamInput {
  name: string;
  isDefault: boolean;
  workload: string | null;
  members: MemberInput[];
}

export interface UpdateTeamInput {
  name?: string;
  isDefault?: boolean;
  workload?: string | null;
}

export interface UpdateMemberInput {
  name?: string;
  instructions?: string;
  requiresApproval?: boolean;
  /** null = back to "inherit from task". */
  effort?: TaskEffortChoice | null;
  modelTier?: StageModelTier | null;
}

const knownWorkloads = () => WORKLOAD_PLUGINS.map((p) => p.id).join(", ");

/** `undefined` = leave unchanged; `null`/`""` = any workload; else must be a known plugin id. */
function parseWorkload(v: unknown): Parsed<string | null | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null || v === "") return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false, message: "workload must be a string (or null for any workload)." };
  if (!isKnownWorkload(v.trim())) {
    return { ok: false, message: `Unknown workload '${v}'. Known workloads: ${knownWorkloads()}.` };
  }
  return { ok: true, value: v.trim() };
}

function parseName(v: unknown, field: string, required: boolean): Parsed<string | undefined> {
  if (v === undefined && !required) return { ok: true, value: undefined };
  if (typeof v !== "string" || !v.trim()) return { ok: false, message: `${field} is required and cannot be empty.` };
  return { ok: true, value: v.trim() };
}

function parseFlag(v: unknown, field: string): Parsed<boolean | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "boolean") return { ok: false, message: `${field} must be true or false.` };
  return { ok: true, value: v };
}

function parseInstructions(v: unknown, field: string): Parsed<string | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null) return { ok: true, value: "" };
  if (typeof v !== "string") return { ok: false, message: `${field} must be a string.` };
  return { ok: true, value: v.trim() };
}

export const STAGE_EFFORT_VALUES = [...EFFORT_LEVELS, SMART_CHOICE] as const;

/** `undefined` = leave unchanged; `null`/`""`/"inherit" = inherit the task's effort. */
export function parseStageEffort(v: unknown, field = "effort"): Parsed<TaskEffortChoice | null | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null || v === "" || v === "inherit") return { ok: true, value: null };
  const level = typeof v === "string" ? normalizeEffortChoice(v.trim().toLowerCase()) : null;
  if (!level) return { ok: false, message: `${field} must be one of ${STAGE_EFFORT_VALUES.join(", ")} (or null to inherit the task's effort).` };
  return { ok: true, value: level };
}

/** `undefined` = leave unchanged; `null`/`""`/"inherit" = inherit the task's model. Never a model id. */
export function parseStageModelTier(v: unknown, field = "modelTier"): Parsed<StageModelTier | null | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null || v === "" || v === "inherit") return { ok: true, value: null };
  const tier = typeof v === "string" ? normalizeModelTier(v.trim().toLowerCase()) : null;
  if (!tier) {
    return { ok: false, message: `${field} must be one of ${MODEL_TIERS.join(", ")} (or null to inherit the task's model). Teams never store a model id — each AI provider connection maps the tier to one of its models (Settings → AI).` };
  }
  return { ok: true, value: tier };
}

/** A new member's fields, as the Teams page's add-member form takes them. */
export function parseMemberInput(body: Record<string, unknown>, prefix = ""): Parsed<MemberInput> {
  const name = parseName(body.name, `${prefix}name`, true);
  if (!name.ok) return name;
  const instructions = parseInstructions(body.instructions, `${prefix}instructions`);
  if (!instructions.ok) return instructions;
  const requiresApproval = parseFlag(body.requiresApproval, `${prefix}requiresApproval`);
  if (!requiresApproval.ok) return requiresApproval;
  const effort = parseStageEffort(body.effort, `${prefix}effort`);
  if (!effort.ok) return effort;
  const modelTier = parseStageModelTier(body.modelTier, `${prefix}modelTier`);
  if (!modelTier.ok) return modelTier;
  return {
    ok: true,
    value: {
      name: name.value!,
      instructions: instructions.value ?? "",
      requiresApproval: requiresApproval.value ?? false,
      effort: effort.value ?? null,
      modelTier: modelTier.value ?? null,
    },
  };
}

export function parseCreateTeamInput(body: Record<string, unknown>): Parsed<CreateTeamInput> {
  const name = parseName(body.name, "name", true);
  if (!name.ok) return name;
  const workload = parseWorkload(body.workload);
  if (!workload.ok) return workload;
  const isDefault = parseFlag(body.isDefault, "isDefault");
  if (!isDefault.ok) return isDefault;
  const members: MemberInput[] = [];
  if (body.members !== undefined && body.members !== null) {
    if (!Array.isArray(body.members)) return { ok: false, message: "members must be an array of { name, instructions, requiresApproval, effort, modelTier }." };
    for (const [i, raw] of body.members.entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, message: `members[${i}] must be an object with a name.` };
      }
      const m = parseMemberInput(raw as Record<string, unknown>, `members[${i}].`);
      if (!m.ok) return m;
      members.push(m.value);
    }
  }
  return {
    ok: true,
    value: { name: name.value!, isDefault: isDefault.value ?? false, workload: workload.value ?? null, members },
  };
}

export function parseUpdateTeamInput(body: Record<string, unknown>): Parsed<UpdateTeamInput> {
  const name = parseName(body.name, "name", false);
  if (!name.ok) return name;
  const workload = parseWorkload(body.workload);
  if (!workload.ok) return workload;
  const isDefault = parseFlag(body.isDefault, "isDefault");
  if (!isDefault.ok) return isDefault;
  return { ok: true, value: { name: name.value, isDefault: isDefault.value, workload: workload.value } };
}

export function parseUpdateMemberInput(body: Record<string, unknown>): Parsed<UpdateMemberInput> {
  const name = parseName(body.name, "name", false);
  if (!name.ok) return name;
  const instructions = parseInstructions(body.instructions, "instructions");
  if (!instructions.ok) return instructions;
  const requiresApproval = parseFlag(body.requiresApproval, "requiresApproval");
  if (!requiresApproval.ok) return requiresApproval;
  const effort = parseStageEffort(body.effort);
  if (!effort.ok) return effort;
  const modelTier = parseStageModelTier(body.modelTier);
  if (!modelTier.ok) return modelTier;
  return {
    ok: true,
    value: {
      name: name.value,
      instructions: instructions.value,
      requiresApproval: requiresApproval.value,
      effort: effort.value,
      modelTier: modelTier.value,
    },
  };
}

/**
 * The new member order: `ids` must name every current member exactly once, so a
 * client can't drop or duplicate a stage by accident.
 */
export function parseReorderInput(ids: unknown, currentIds: string[]): Parsed<string[]> {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    return { ok: false, message: "ids must be an array of member ids in the new order." };
  }
  const list = ids as string[];
  if (new Set(list).size !== list.length) return { ok: false, message: "ids lists a member more than once." };
  const current = new Set(currentIds);
  const unknown = list.filter((id) => !current.has(id));
  if (unknown.length) return { ok: false, message: `Not members of this team: ${unknown.join(", ")}.` };
  const missing = currentIds.filter((id) => !list.includes(id));
  if (missing.length) return { ok: false, message: `ids must list every member of the team; missing: ${missing.join(", ")}.` };
  return { ok: true, value: list };
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export async function listPublicTeams(filter: { workload?: string | null } = {}): Promise<PublicTeam[]> {
  const teams = await listTeams();
  const w = filter.workload;
  return (w ? teams.filter((t) => !t.workload || t.workload === w) : teams).map(serializeTeam);
}

async function loadTeam(id: unknown): Promise<TeamServiceResult<TeamData>> {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "A team id is required.");
  const team = await getTeam(id.trim());
  if (!team) return fail(404, "team_not_found", `No team found with id '${id}'.`);
  return { ok: true, value: team };
}

async function reloaded(id: string): Promise<TeamServiceResult<PublicTeam>> {
  const team = await getTeam(id);
  if (!team) return fail(404, "team_not_found", `No team found with id '${id}'.`);
  return { ok: true, value: serializeTeam(team) };
}

export async function getPublicTeam(id: unknown): Promise<TeamServiceResult<PublicTeam>> {
  const team = await loadTeam(id);
  return team.ok ? { ok: true, value: serializeTeam(team.value) } : team;
}

/** Creates a team and, in order, its members — a whole pipeline in one call. */
export async function createTeamWithMembers(body: Record<string, unknown>): Promise<TeamServiceResult<PublicTeam>> {
  const input = parseCreateTeamInput(body);
  if (!input.ok) return fail(400, "invalid_request", input.message);
  const { name, isDefault, workload, members } = input.value;
  const team = await createTeam(name, isDefault, undefined, workload);
  // Sequential, not Promise.all: addTeamMember() appends after the current last
  // position, so the given order becomes the stage order.
  for (const m of members) await addTeamMember(team.id, m);
  return reloaded(team.id);
}

export async function updateTeamSettings(id: unknown, body: Record<string, unknown>): Promise<TeamServiceResult<PublicTeam>> {
  const input = parseUpdateTeamInput(body);
  if (!input.ok) return fail(400, "invalid_request", input.message);
  const team = await loadTeam(id);
  if (!team.ok) return team;
  return { ok: true, value: serializeTeam(await updateTeam(team.value.id, input.value)) };
}

export interface TeamUsage {
  count: number;
  /** Up to 10 of the tasks, for the error message / response. */
  tasks: { id: string; title: string; status: string }[];
}

export async function activeTasksUsingTeam(teamId: string): Promise<TeamUsage> {
  const where = { teamId, status: { in: [...TEAM_IN_USE_STATUSES] } };
  const [count, tasks] = await Promise.all([
    prisma.task.count({ where }),
    prisma.task.findMany({ where, select: { id: true, title: true, status: true }, orderBy: { createdAt: "asc" }, take: 10 }),
  ]);
  return { count, tasks };
}

/**
 * Deletes a team. Like the Teams page's confirmation (which warns that assigned
 * tasks fall back to a single agent), but stricter: while any pending, running,
 * paused or awaiting-approval task uses the team, it refuses with `team_in_use`
 * unless `force` is set.
 */
export async function deleteTeamChecked(
  id: unknown,
  opts: { force?: boolean } = {},
): Promise<TeamServiceResult<{ team: PublicTeam; affectedTasks: TeamUsage }>> {
  const team = await loadTeam(id);
  if (!team.ok) return team;
  const usage = await activeTasksUsingTeam(team.value.id);
  if (usage.count > 0 && !opts.force) {
    const listed = usage.tasks.map((t) => `${t.id} "${t.title}" (${t.status})`).join(", ");
    return fail(
      409,
      "team_in_use",
      `Team "${team.value.name}" is used by ${usage.count} task(s) that haven't finished: ${listed}` +
        `${usage.count > usage.tasks.length ? ", …" : ""}. If it's deleted they'll run as a single agent instead of ` +
        `the team pipeline. Move them to another team (or wait for them to finish) first, or delete with force: true.`,
    );
  }
  await deleteTeam(team.value.id);
  return { ok: true, value: { team: serializeTeam(team.value), affectedTasks: usage } };
}

export async function addMember(teamId: unknown, body: Record<string, unknown>): Promise<TeamServiceResult<{ member: PublicTeamMember; team: PublicTeam }>> {
  const input = parseMemberInput(body);
  if (!input.ok) return fail(400, "invalid_request", input.message);
  const team = await loadTeam(teamId);
  if (!team.ok) return team;
  const member = await addTeamMember(team.value.id, input.value);
  const updated = await reloaded(team.value.id);
  if (!updated.ok) return updated;
  return { ok: true, value: { member: serializeTeamMember(member), team: updated.value } };
}

async function loadMember(teamId: unknown, memberId: unknown): Promise<TeamServiceResult<{ team: TeamData; member: TeamMemberData }>> {
  const team = await loadTeam(teamId);
  if (!team.ok) return team;
  if (typeof memberId !== "string" || !memberId.trim()) return fail(400, "invalid_request", "A member id is required.");
  const member = team.value.members.find((m) => m.id === memberId.trim());
  if (!member) return fail(404, "member_not_found", `Team "${team.value.name}" has no member with id '${memberId}'.`);
  return { ok: true, value: { team: team.value, member } };
}

export async function updateMember(
  teamId: unknown,
  memberId: unknown,
  body: Record<string, unknown>,
): Promise<TeamServiceResult<{ member: PublicTeamMember; team: PublicTeam }>> {
  const input = parseUpdateMemberInput(body);
  if (!input.ok) return fail(400, "invalid_request", input.message);
  const found = await loadMember(teamId, memberId);
  if (!found.ok) return found;
  const member = await updateTeamMember(found.value.member.id, input.value);
  const updated = await reloaded(found.value.team.id);
  if (!updated.ok) return updated;
  return { ok: true, value: { member: serializeTeamMember(member), team: updated.value } };
}

export async function removeMember(teamId: unknown, memberId: unknown): Promise<TeamServiceResult<{ member: PublicTeamMember; team: PublicTeam }>> {
  const found = await loadMember(teamId, memberId);
  if (!found.ok) return found;
  await deleteTeamMember(found.value.member.id);
  // Close the gap so positions stay 0..n-1, like a drag-and-drop reorder would.
  const rest = found.value.team.members.filter((m) => m.id !== found.value.member.id).map((m) => m.id);
  await reorderTeamMembers(found.value.team.id, rest);
  const updated = await reloaded(found.value.team.id);
  if (!updated.ok) return updated;
  return { ok: true, value: { member: serializeTeamMember(found.value.member), team: updated.value } };
}

export async function reorderMembers(teamId: unknown, ids: unknown): Promise<TeamServiceResult<PublicTeam>> {
  const team = await loadTeam(teamId);
  if (!team.ok) return team;
  const order = parseReorderInput(ids, team.value.members.map((m) => m.id));
  if (!order.ok) return fail(400, "invalid_request", order.message);
  await reorderTeamMembers(team.value.id, order.value);
  return reloaded(team.value.id);
}

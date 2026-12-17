// MCP tools for agent teams (the Teams page): list/read teams, and create, edit and
// delete them and their ordered members. They go through src/lib/team-service.ts —
// the same functions behind /api/v1/teams — whose writes are the src/lib/teams.ts
// functions the Teams page uses, so validation and ordering match the UI.
import { McpToolError, truncate, type McpToolDefinition } from "./protocol";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { MODEL_TIERS } from "@/lib/model-tiers";
import {
  addMember,
  createTeamWithMembers,
  deleteTeamChecked,
  getPublicTeam,
  listPublicTeams,
  removeMember,
  reorderMembers,
  updateMember,
  updateTeamSettings,
  STAGE_EFFORT_VALUES,
  type TeamServiceResult,
} from "@/lib/team-service";

// Generic over the context so tools.ts can register them with its McpToolContext.
type Tool = McpToolDefinition<unknown>;

const HINTS: Partial<Record<string, string>> = {
  team_not_found: "Use list_teams to find team ids.",
  member_not_found: "Use get_team to see the team's member ids.",
};

function unwrap<T>(result: TeamServiceResult<T>): T {
  if (!result.ok) {
    const hint = HINTS[result.code];
    throw new McpToolError(hint ? `${result.message} ${hint}` : result.message);
  }
  return result.value;
}

const WORKLOAD_IDS = WORKLOAD_PLUGINS.map((p) => p.id);
const WORKLOAD_HELP = `Workload plugin the team is for (${WORKLOAD_IDS.join(", ")}): a tagged team only runs tasks of that workload and is only offered for them. Omit for any workload.`;

const TEAM_ID = { type: "string", description: "Team id (see list_teams)." };
const MEMBER_ID = { type: "string", description: "Member id (see get_team)." };
const NAME_PROP = { type: "string", description: "Stage/role name, e.g. Planner, Editor, Reviewer." };
const INSTRUCTIONS_PROP = {
  type: "string",
  description: "What this stage does — added to its prompt alongside the previous stage's output.",
};
const APPROVAL_PROP = {
  type: "boolean",
  description: "Pause the pipeline after this stage until a human approves its output (approve_team_stage). Default false.",
};

const EFFORT_PROP = {
  type: "string",
  enum: [...STAGE_EFFORT_VALUES, ""],
  description:
    "Effort for this stage only — the same levels as a task's effort (low, medium, high, xhigh, max, or smart = the " +
    "Smart Model & Effort Picker sizes it for this stage's role). Omit (or \"\" on update) = inherit the task's effort. A provider " +
    "that can't take the level runs at the closest one it supports (logged).",
};
const MODEL_TIER_PROP = {
  type: "string",
  enum: [...MODEL_TIERS, ""],
  description:
    "Model capability for this stage: fast (mechanical work — scripts, transcription, formatting), balanced or strong " +
    "(planning, design, hard debugging). Provider-agnostic: never a model id. The AI provider connection running the " +
    "task maps the tier to one of its models (Settings → AI); a model pinned on the task wins over it. Omit (or \"\" on " +
    "update) = inherit the task's model.",
};

const listTeamsTool: Tool = {
  name: "list_teams",
  title: "List agent teams",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Agent teams (ordered pipelines like Planner → Coder → Tester) that a task can be assigned to via teamId. A team " +
    "tagged with a workload (e.g. video) only runs tasks of that workload; untagged teams run any. Members come with " +
    "their ids, and effort / modelTier when a stage overrides the task's (absent = inherits); instructions are " +
    "shortened here — use get_team for one team's full instructions before editing them.",
  inputSchema: {
    type: "object",
    properties: {
      workload: { type: "string", enum: WORKLOAD_IDS, description: "Only teams that can run this workload (tagged with it, or untagged)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const workload = typeof args.workload === "string" && args.workload ? args.workload : undefined;
    const teams = await listPublicTeams({ workload });
    return {
      teams: teams.map((t) => ({
        id: t.id,
        name: t.name,
        isDefault: t.isDefault,
        workload: t.workload,
        members: t.members.map((m) => ({
          id: m.id, name: m.name, position: m.position, instructions: truncate(m.instructions, 500),
          ...(m.requiresApproval && { requiresApproval: true }),
          ...(m.effort && { effort: m.effort }),
          ...(m.modelTier && { modelTier: m.modelTier }),
        })),
      })),
    };
  },
};

const getTeamTool: Tool = {
  name: "get_team",
  title: "Get an agent team",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One team with its members in stage order: each member's id, name, full (untruncated) instructions, position, " +
    "requiresApproval, effort and modelTier (null = inherits the task's effort / model). Use it before " +
    "update_team_member or reorder_team_members.",
  inputSchema: { type: "object", properties: { id: TEAM_ID }, required: ["id"], additionalProperties: false },
  async handler(args) {
    return { team: unwrap(await getPublicTeam(args.id)) };
  },
};

const createTeamTool: Tool = {
  name: "create_team",
  title: "Create an agent team",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Creates an agent team, optionally with its whole pipeline: members run in the order given, each one getting the " +
    "previous stage's output. Assign it to tasks with create_task/update_task teamId. isDefault makes it the team " +
    "new tasks use by default (only one team can be default). Each member can set its own effort and a provider-agnostic " +
    "modelTier (fast / balanced / strong), e.g. a fast tier for a mechanical prep stage; unset = inherit the task's.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Team name, e.g. \"Video edit pipeline\"." },
      workload: { type: "string", enum: WORKLOAD_IDS, description: WORKLOAD_HELP },
      isDefault: { type: "boolean", description: "Make this the default team for new tasks (unsets the current default)." },
      members: {
        type: "array",
        description: "Pipeline stages, in run order.",
        items: {
          type: "object",
          properties: { name: NAME_PROP, instructions: INSTRUCTIONS_PROP, requiresApproval: APPROVAL_PROP, effort: EFFORT_PROP, modelTier: MODEL_TIER_PROP },
          required: ["name"],
          additionalProperties: false,
        },
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
  async handler(args) {
    return { created: true, team: unwrap(await createTeamWithMembers(args)) };
  },
};

const updateTeamTool: Tool = {
  name: "update_team",
  title: "Update an agent team",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Renames a team, changes its workload or sets/unsets it as the default. Fields left out are unchanged. Edit its " +
    "members with add_team_member, update_team_member, remove_team_member and reorder_team_members.",
  inputSchema: {
    type: "object",
    properties: {
      id: TEAM_ID,
      name: { type: "string", description: "New name." },
      workload: { type: ["string", "null"], description: `${WORKLOAD_HELP.replace(" Omit for any workload.", "")} null or "" = any workload.` },
      isDefault: { type: "boolean", description: "true makes it the default team (unsets the previous one); false unsets it." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const { id, ...rest } = args;
    return { updated: true, team: unwrap(await updateTeamSettings(id, rest)) };
  },
};

const deleteTeamTool: Tool = {
  name: "delete_team",
  title: "Delete an agent team",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description:
    "Deletes a team and its members. Tasks assigned to it fall back to running as a single agent, so while any " +
    "pending, running, paused or awaiting-approval task uses it this refuses and lists them; move them to another team " +
    "first, or pass force: true to delete anyway. Confirm with the user first — it can't be undone.",
  inputSchema: {
    type: "object",
    properties: {
      id: TEAM_ID,
      force: { type: "boolean", description: "Delete even though unfinished tasks use the team (they'll run as a single agent)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const { team, affectedTasks } = unwrap(await deleteTeamChecked(args.id, { force: args.force === true }));
    return {
      deleted: true,
      id: team.id,
      name: team.name,
      ...(affectedTasks.count > 0 && {
        affectedTasks: affectedTasks.tasks,
        note: `${affectedTasks.count} unfinished task(s) used this team and will now run as a single agent.`,
      }),
    };
  },
};

const addTeamMemberTool: Tool = {
  name: "add_team_member",
  title: "Add a team member",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Adds a stage to the end of a team's pipeline. Use reorder_team_members to move it. effort / modelTier override " +
    "the task's effort / model for this stage only (omit to inherit).",
  inputSchema: {
    type: "object",
    properties: { teamId: TEAM_ID, name: NAME_PROP, instructions: INSTRUCTIONS_PROP, requiresApproval: APPROVAL_PROP, effort: EFFORT_PROP, modelTier: MODEL_TIER_PROP },
    required: ["teamId", "name"],
    additionalProperties: false,
  },
  async handler(args) {
    const { teamId, ...rest } = args;
    return { added: true, ...unwrap(await addMember(teamId, rest)) };
  },
};

const updateTeamMemberTool: Tool = {
  name: "update_team_member",
  title: "Update a team member",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Changes a stage's name, instructions (replaced whole — read them with get_team first), requiresApproval, effort " +
    "and/or modelTier. Fields left out are unchanged; effort/modelTier \"\" = back to inheriting the task's.",
  inputSchema: {
    type: "object",
    properties: {
      teamId: TEAM_ID,
      memberId: MEMBER_ID,
      name: NAME_PROP,
      instructions: INSTRUCTIONS_PROP,
      requiresApproval: APPROVAL_PROP,
      effort: EFFORT_PROP,
      modelTier: MODEL_TIER_PROP,
    },
    required: ["teamId", "memberId"],
    additionalProperties: false,
  },
  async handler(args) {
    const { teamId, memberId, ...rest } = args;
    return { updated: true, ...unwrap(await updateMember(teamId, memberId, rest)) };
  },
};

const removeTeamMemberTool: Tool = {
  name: "remove_team_member",
  title: "Remove a team member",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description: "Removes a stage from a team's pipeline; the stages after it move up one.",
  inputSchema: {
    type: "object",
    properties: { teamId: TEAM_ID, memberId: MEMBER_ID },
    required: ["teamId", "memberId"],
    additionalProperties: false,
  },
  async handler(args) {
    const { member, team } = unwrap(await removeMember(args.teamId, args.memberId));
    return { removed: true, member: { id: member.id, name: member.name }, team };
  },
};

const reorderTeamMembersTool: Tool = {
  name: "reorder_team_members",
  title: "Reorder team members",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description: "Sets a team's stage order. memberIds must list every member of the team exactly once, first stage first.",
  inputSchema: {
    type: "object",
    properties: {
      teamId: TEAM_ID,
      memberIds: { type: "array", items: { type: "string" }, description: "All member ids, in the new run order." },
    },
    required: ["teamId", "memberIds"],
    additionalProperties: false,
  },
  async handler(args) {
    return { reordered: true, team: unwrap(await reorderMembers(args.teamId, args.memberIds)) };
  },
};

export const TEAM_TOOLS: Tool[] = [
  listTeamsTool,
  getTeamTool,
  createTeamTool,
  updateTeamTool,
  deleteTeamTool,
  addTeamMemberTool,
  updateTeamMemberTool,
  removeTeamMemberTool,
  reorderTeamMembersTool,
];

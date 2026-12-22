// "An agent never approves its own requests." Task runs (and agent cycles) connect to this app's
// own MCP server with a per-run token (src/lib/mcp/run-tokens.ts); /api/mcp passes the token's
// task id on as ctx.callerTaskId. Every tool that decides something waiting for a human —
// decide_inbox_item, approve_team_stage, decide_tool_request, review_task and
// decide_approval_request — calls assertNotSelfApproval with what the decision is about, and is
// refused when the caller is that task, a subtask of it or the task that started it, or is owned
// by (or is a cycle of) the agent that produced it. Calls with no callerTaskId (the assistant chat,
// a personal MCP token, OAuth clients) are the user and pass. Rule: selfApprovalRefusal in
// src/lib/agents.ts.
import { McpToolError } from "./protocol";
import { prisma } from "@/lib/db";
import { selfApprovalRefusal, taskApprovalRefusal, type ApprovalSubject } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";
import { canonicalJson, parsePayload } from "@/lib/approval-rules";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** The subject of a decision: a task (walked up to its parents for owners) and/or the producing agent. */
export async function approvalSubject(input: { taskId?: string | null; agentId?: string | null }, db: Db = prisma): Promise<ApprovalSubject> {
  const agentIds = new Set<string>();
  if (input.agentId) agentIds.add(input.agentId);
  let taskChain: string[] = [];
  if (input.taskId) {
    const t = await agentRunCaller(input.taskId, db);
    taskChain = t?.taskChain ?? [input.taskId];
    for (const id of [...(t?.ownerAgentIds ?? []), ...(t?.cycleAgentIds ?? [])]) agentIds.add(id);
  }
  return { taskId: input.taskId ?? null, taskChain, agentIds: [...agentIds] };
}

/** Throws a clear McpToolError when the calling run would be deciding its own request. */
export async function assertNotSelfApproval(
  ctx: unknown,
  subject: { taskId?: string | null; agentId?: string | null } | (() => Promise<{ taskId?: string | null; agentId?: string | null }>),
  tool: string,
  db: Db = prisma,
): Promise<void> {
  const callerTaskId = ((ctx ?? {}) as { callerTaskId?: string | null }).callerTaskId;
  if (!callerTaskId) return;
  const caller = await agentRunCaller(callerTaskId, db);
  const resolved = typeof subject === "function" ? await subject() : subject;
  const refusal = selfApprovalRefusal(caller, await approvalSubject(resolved, db), tool);
  if (refusal) throw new McpToolError(refusal);
}

/** How long after the relay used an approval up the approved call may still arrive here. */
const APPROVED_CALL_WINDOW_MS = 2 * 60_000;

/** Whether the user approved exactly this call of this task and the MCP relay has just let it through. */
async function userApprovedCall(taskId: string, tool: string, args: Record<string, unknown>, db: Db): Promise<boolean> {
  const rows: { payload: string }[] = await db.approvalRequest.findMany({
    where: { taskId, action: "external_tool", status: "approved", consumedAt: { gte: new Date(Date.now() - APPROVED_CALL_WINDOW_MS) } },
    select: { payload: true },
  });
  const wanted = canonicalJson(args);
  return rows.some((r) => {
    const p = parsePayload<{ tool?: unknown; args?: unknown }>(r.payload);
    return p.tool === tool && canonicalJson(p.args ?? {}) === wanted;
  });
}

/**
 * Throws when the calling run belongs to an agent that must ask before creating tasks
 * (Agent.requireTaskApproval), unless the user approved exactly this call (the relay's
 * external_tool request, see mcpToolGate()). A planning run is always refused.
 */
export async function assertMayCreateTasks(ctx: unknown, tool: string, args: Record<string, unknown>, db: Db = prisma): Promise<void> {
  const callerTaskId = ((ctx ?? {}) as { callerTaskId?: string | null }).callerTaskId;
  if (!callerTaskId) return;
  const caller = await agentRunCaller(callerTaskId, db);
  const agentIds = [...new Set([...(caller?.ownerAgentIds ?? []), ...(caller?.cycleAgentIds ?? [])])];
  if (!caller || agentIds.length === 0) return;
  const asks = await db.agent.count({ where: { id: { in: agentIds }, requireTaskApproval: true } });
  if (asks === 0) return;
  if (!caller.isCycleRun && (await userApprovedCall(callerTaskId, tool, args, db))) return;
  throw new McpToolError(taskApprovalRefusal(caller, tool));
}

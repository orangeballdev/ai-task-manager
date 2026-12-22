import { confirm } from "@/components/ui/confirm-dialog";
import type { AlwaysAllowTarget } from "@/lib/approval-rules";

/** Asks before "Always allow this tool" removes the check for a tool (task page and Inbox). */
export function confirmAlwaysAllow(target: AlwaysAllowTarget, agentName?: string | null): Promise<boolean> {
  const who = target.scope === "agent" ? agentName ?? "this agent" : "every task, with or without an agent,";
  return confirm({
    title: "Always allow this tool?",
    description: `This approves the call and lets ${who} use ${target.tool} from now on without asking, whatever it sends. You can undo it under Settings → Rules & Permissions.`,
    confirmLabel: "Always allow",
  });
}

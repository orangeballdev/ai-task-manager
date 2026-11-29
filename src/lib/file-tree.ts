// The two top-level folders the Files browser shows at its root. Both are virtual — no File
// row stands behind them:
//  - "Task outputs" lists every task's output folder (File rows with a taskId and no parent),
//    which used to sit at the root next to the user's own files.
//  - "Agent tools" isn't backed by File rows at all: it shows the plugin downloads and the
//    packages approved from agents' tool requests, which live in the worker's tools dir
//    (GET /api/agent-tools), with what they're for and a Remove button.
// Nothing can be moved, uploaded or created *into* either; the user's own top-level files and
// folders stay at the root beside them.
export const TASK_OUTPUTS_FOLDER_ID = "task-outputs";
export const AGENT_TOOLS_FOLDER_ID = "agent-tools";

export const VIRTUAL_FOLDERS = [
  { id: AGENT_TOOLS_FOLDER_ID, name: "Agent tools" },
  { id: TASK_OUTPUTS_FOLDER_ID, name: "Task outputs" },
] as const;

export function isVirtualFolderId(id: string | null | undefined): boolean {
  return id === TASK_OUTPUTS_FOLDER_ID || id === AGENT_TOOLS_FOLDER_ID;
}

export const VIRTUAL_FOLDER_REFUSAL = "Files can't be added to Task outputs or Agent tools. Pick another folder.";

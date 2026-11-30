// The "Also delete its output files" checkbox the task delete dialogs show (confirmWithOption()).
// Off by default: deleting a task keeps its outputs in Files → Task outputs, where they can be
// cleaned up later. Its hint looks up how much would go (POST /api/tasks/output-summary).
import type { ConfirmCheckboxOption } from "@/components/ui/confirm-dialog";
import { formatBytes } from "@/lib/storage";

/** "3 files, 120 MB". */
export function describeOutputSize(files: number, bytes: number): string {
  return `${files} file${files === 1 ? "" : "s"}, ${formatBytes(bytes)}`;
}

export function deleteOutputsOption(target: { ids: string[] } | { status: string }, taskCount: number): ConfirmCheckboxOption {
  const one = taskCount === 1;
  const hint = fetch("/api/tasks/output-summary", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(target),
  })
    .then((res) => (res.ok ? (res.json() as Promise<{ files: number; bytes: number; keptProtected: number }>) : null))
    .then((s) => {
      if (!s) return "Otherwise they stay in Files → Task outputs.";
      if (s.files === 0 && s.keptProtected === 0) return `${one ? "This task has" : "These tasks have"} no output files.`;
      const parts: string[] = [];
      if (s.files > 0) parts.push(`${describeOutputSize(s.files, s.bytes)}.`);
      if (s.keptProtected > 0) parts.push(`${s.keptProtected} protected file${s.keptProtected === 1 ? " is" : "s are"} kept.`);
      parts.push("Otherwise they stay in Files → Task outputs.");
      return parts.join(" ");
    });
  return { label: one ? "Also delete its output files" : "Also delete their output files", hint, defaultChecked: false };
}

// The "Also delete its output files" checkbox the task delete dialogs show (confirmWithOption()).
// Off by default: deleting a task keeps its outputs in Files → Task outputs, where they can be
// cleaned up later. Its hint looks up how much would go (POST /api/tasks/output-summary).
// When the lookup says there's nothing the box could delete, no checkbox is shown at all.
import type { ConfirmCheckboxOption } from "@/components/ui/confirm-dialog";
import { formatBytes } from "@/lib/storage";

export interface OutputSummary {
  files: number;
  bytes: number;
  keptProtected: number;
}

/** How long a delete dialog waits for the summary before opening with the checkbox anyway. */
const SUMMARY_WAIT_MS = 1500;

/** "3 files, 120 MB". */
export function describeOutputSize(files: number, bytes: number): string {
  return `${files} file${files === 1 ? "" : "s"}, ${formatBytes(bytes)}`;
}

/** Whether the checkbox would delete anything (protected files are always kept). */
export function hasDeletableOutputs(summary: OutputSummary): boolean {
  return summary.files > 0;
}

/** The hint under the checkbox; null summary = the lookup failed. */
export function outputSummaryHint(summary: OutputSummary | null): string {
  if (!summary) return "Otherwise they stay in Files → Task outputs.";
  const parts: string[] = [];
  if (summary.files > 0) parts.push(`${describeOutputSize(summary.files, summary.bytes)}.`);
  if (summary.keptProtected > 0) parts.push(`${summary.keptProtected} protected file${summary.keptProtected === 1 ? " is" : "s are"} kept.`);
  parts.push("Otherwise they stay in Files → Task outputs.");
  return parts.join(" ");
}

/**
 * The checkbox for a delete dialog, or undefined when the tasks have no output files it could
 * delete (the dialog then shows no checkbox). Waits briefly for the lookup; if it's slow, the
 * checkbox is shown with the hint filling in once the lookup answers.
 */
export async function deleteOutputsOption(
  target: { ids: string[] } | { status: string },
  taskCount: number,
): Promise<ConfirmCheckboxOption | undefined> {
  const one = taskCount === 1;
  const summary: Promise<OutputSummary | null> = fetch("/api/tasks/output-summary", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(target),
  })
    .then((res) => (res.ok ? (res.json() as Promise<OutputSummary>) : null))
    .catch(() => null);

  const TIMED_OUT = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([
    summary,
    new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), SUMMARY_WAIT_MS); }),
  ]);
  clearTimeout(timer);

  if (early !== TIMED_OUT && early && !hasDeletableOutputs(early)) return undefined;
  const hint = early === TIMED_OUT ? summary.then(outputSummaryHint) : outputSummaryHint(early);
  return { label: one ? "Also delete its output files" : "Also delete their output files", hint, defaultChecked: false };
}

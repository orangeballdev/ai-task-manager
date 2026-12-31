import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { serializeTask } from "@/lib/api-v1";
import { startTask } from "@/lib/task-actions";

// Public API — start a task. Meant for tasks created with `autoStart: false` (which sit
// with isEnabled=false until explicitly started) but works on any non-running task: it
// re-queues it as "pending", enabled, and eligible for pick-up on the worker's next poll
// (every 5s), clearing anything that was holding it back (a schedule, a retry backoff).
// On a recurring template it works like "Run now": one new run is created and queued, and
// `data` is that run, with `recurringRun` naming the schedule it belongs to.
// The body is optional: `{ "immediate": true }` starts it ahead of the queue and past the
// concurrency limits, for that one run (src/lib/immediate-start.ts).
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  // Callers have always been able to send no body, or anything at all, so only `immediate` is checked.
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const immediate = body?.immediate ?? false;
  if (typeof immediate !== "boolean") return apiError(400, "'immediate' must be true or false.", "invalid_request");

  const result = await startTask(id, { immediate });
  if (!result.ok) return apiError(result.status, result.message, result.code);

  const { task, template } = result.value;
  if (template) {
    return NextResponse.json(
      { data: serializeTask(task), recurringRun: { templateId: template.id, templateTitle: template.title } },
      { status: 201 },
    );
  }
  return NextResponse.json({ data: serializeTask(task) });
}

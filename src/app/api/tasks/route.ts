import { resolveConnectorsForNewTask } from "@/lib/connectors/defaults-runtime";
import { grantSecretsToTask } from "@/lib/vault/store";
import { NextRequest, NextResponse } from "next/server";
import { deleteTaskRows } from "@/lib/task-delete-store";
import { prisma } from "@/lib/db";
import { releaseTaskResourcesInBackground, resourcesOfTasks } from "@/lib/task-cleanup-store";
import { getProvider } from "@/lib/smart-provider";
import { serializeToolAccess } from "@/lib/agent-tools";
import { resolveTaskWorkload, workloadColumns } from "@/lib/task-actions";
import { getEnabledPlugins, listHeartbeats } from "@/lib/workload-settings";
import { explainWhyNotRunnable } from "@/lib/capabilities";
import { normalizeOutputType } from "@/lib/output-type";
import { normalizeMaxRuns } from "@/lib/max-runs";
import { resolveRepoBranches, resolveRepoDefaults } from "@/lib/repos";
import { applyRepoTaskDefaults } from "@/lib/repo-task-defaults";
import { existingTeamId } from "@/lib/teams";
import { createTaskFromInput } from "@/lib/task-actions";
import { getCurrentSession } from "@/lib/auth/session";
import { reviewSearchClauses } from "@/lib/review-only";
import { loadRecurringSchedules } from "@/lib/recurring-schedules-store";

type TaskWithProvider = { aiProvider?: { isEnabled?: boolean } | null; [key: string]: unknown };

/**
 * Which provider to *show* for a task. A pinned connection that's since been disabled won't be
 * the one that runs it — the worker falls through to smart pick → default → any enabled
 * provider — so listing it would make a switched-off connection look like it's still in use.
 * Fall back to the resolved provider exactly as we do for a task with nothing pinned.
 */
function displayProvider(task: TaskWithProvider, resolved: unknown) {
  const pinned = task.aiProvider;
  if (pinned && pinned.isEnabled !== false) return pinned;
  return resolved ?? null;
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const type = searchParams.get("type");
  const q = searchParams.get("q")?.trim();

  if (q) {
    const tasks = await prisma.task.findMany({
      where: {
        OR: [
          { title: { contains: q } },
          { description: { contains: q } },
          { context: { contains: q } },
          // Commit SHAs and PR URLs (review metadata and agent PRs/commits).
          ...reviewSearchClauses(q),
        ],
      },
      include: { repos: true },
      orderBy: { updatedAt: "desc" },
      take: 20,
    });
    return NextResponse.json(tasks);
  }

  // The scheduled tasks page's poll: templates with their project, latest run and the server's zone.
  if (type === "recurring-schedules") {
    return NextResponse.json(await loadRecurringSchedules());
  }

  if (type === "recurring-templates") {
    const [tasks, defaultProvider] = await Promise.all([
      prisma.task.findMany({
        where: { isRecurringTemplate: true },
        include: { repos: true, aiProvider: { select: { name: true, type: true, model: true, isEnabled: true } } },
        orderBy: [{ isEnabled: "desc" }, { createdAt: "desc" }],
      }),
      getProvider().then((r) => r.provider),
    ]);
    return NextResponse.json(tasks.map((t: TaskWithProvider) => ({ ...t, aiProvider: displayProvider(t, defaultProvider) })));
  }

  const [tasks, defaultProvider, enabledPlugins, heartbeats] = await Promise.all([
    prisma.task.findMany({
      where: { isRecurringTemplate: false },
      include: {
        repos: true,
        logs: { orderBy: { createdAt: "desc" }, take: 1 },
        dependsOn: { select: { id: true, title: true, status: true } },
        aiProvider: { select: { name: true, type: true, model: true, isEnabled: true } },
        team: { select: { id: true, name: true } },
        // Top-level file entries only (a task's output files live inside a single
        // wrapper folder, so this is normally just that one folder). Without this,
        // the Kanban board's "View files" link loses the file id on every poll
        // refresh — since this route backs that polling — and falls back to the
        // generic /files listing instead of the output folder.
        files: { where: { parentId: null }, select: { id: true, isFolder: true }, orderBy: { createdAt: "asc" } },
      },
      orderBy: { updatedAt: "desc" },
    }),
    getProvider().then((r) => r.provider),
    getEnabledPlugins(prisma),
    listHeartbeats(prisma),
  ]);

  const now = new Date();
  const result = tasks.map((t: TaskWithProvider) => ({
    ...t,
    aiProvider: displayProvider(t, defaultProvider),
    // Why a queued task isn't being picked up for workload reasons ("Workload disabled",
    // "Waiting for a worker with ffmpeg") — shown on the board card.
    waitingReason: explainWhyNotRunnable(
      t as unknown as { status: string; workload?: string | null; reviewOnly?: boolean },
      { enabled: enabledPlugins, heartbeats, now },
    ),
  }));

  return NextResponse.json(result);
}

export async function DELETE() {
  const resources = await resourcesOfTasks(prisma, { isRecurringTemplate: false });
  const ids: string[] = (await prisma.task.findMany({ where: { isRecurringTemplate: false }, select: { id: true } })).map((t: { id: string }) => t.id);
  await deleteTaskRows(prisma, ids);
  releaseTaskResourcesInBackground(prisma, resources);
  return NextResponse.json({ ok: true });
}

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { title, description, context, repos = [], scheduledFor, cronExpression, maxRuns, isRecurringTemplate = false, pushToMain, targetBranch, createPR, isEnabled = true, tokenBudget, costBudget, attachments, attachmentsFolder, contextFiles, aiProviderId, useSmartProvider, model, dependsOnTaskId, teamId, labels, systemPrompt, createValidationTask, allowSubtasks, outputType, priority, effort, toolAccess, connectors, workload, workloadOptions, storageInputs, storageOutput, sourceTaskId, secrets } = body;

  if (!description) {
    return NextResponse.json({ error: "description is required" }, { status: 400 });
  }
  // The signed-in account owns the task: its SSH keys clone and push the repos.
  const createdByUserId = (await getCurrentSession())?.user.id ?? null;

  // Review-only ticket: straight into In Review, never run (src/lib/review-only.ts).
  // Shares createTaskFromInput() with the public API and MCP so validation matches.
  if (body.reviewOnly) {
    const result = await createTaskFromInput({
      title, description, context, labels, priority,
      notes: typeof body.notes === "string" ? body.notes : undefined,
      reviewOnly: true,
      reviewMetadata: body.reviewMetadata,
      createdByUserId,
    });
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json(result.value, { status: 201 });
  }
  if (body.reviewMetadata !== undefined && body.reviewMetadata !== null) {
    return NextResponse.json({ error: "reviewMetadata only applies to review-only tasks (reviewOnly: true)." }, { status: 400 });
  }
  // Title is required in the DB but can be auto-derived from description
  const resolvedTitle = title || description.slice(0, 80);

  const maxPos = await prisma.task.aggregate({ _max: { position: true } });
  const position = (maxPos._max.position ?? -1) + 1;

  // Workload plugin (coding / general / design / video …): an omitted workload falls back
  // to the repos' default, then to what outputType + repos imply, so existing clients
  // keep today's behaviour. Disabled plugins are refused; everything is validated
  // against the plugin by the same resolveTaskWorkload() the API/MCP/integrations use.
  const repoUrls = (repos as { url?: string }[]).map((r) => r?.url).filter(Boolean);
  const wl = await resolveTaskWorkload({
    workload,
    outputType: outputType === undefined || outputType === null || outputType === "" ? undefined : normalizeOutputType(outputType),
    workloadOptions,
    storageInputs,
    storageOutput,
    repoCount: repoUrls.length,
    repoDefaultWorkload: (await resolveRepoDefaults(repoUrls)).defaultWorkload,
    teamId: typeof teamId === "string" ? teamId : null,
  });
  if (!wl.ok) {
    const classic = /Git repositor/.test(wl.message) && (workload === undefined || workload === "coding");
    return NextResponse.json(
      { error: classic ? "At least one Git repository is required for \"Commit to repository\" tasks" : wl.message },
      { status: 400 },
    );
  }

  // A repo saved on the Repositories page can carry defaults for the settings
  // the new-task form groups under "Advanced Options" (priority, effort,
  // budgets, provider, model, labels, follow-up validation task).
  //
  // A default only applies to a field the caller left out entirely
  // (`undefined`). An explicit value — including `null` / `""` / `[]`, which
  // the new-task form sends for options the user deliberately cleared — always
  // wins. That keeps headless creation paths (API calls, webhooks, inbound
  // email, Slack) inheriting the repo's defaults without ever overriding a
  // choice someone actually made. Same resolver as createTaskFromInput()
  // (POST /api/v1/tasks, MCP create_task) — see src/lib/repo-task-defaults.ts.
  const repoDefaults = await resolveRepoDefaults((repos as { url?: string }[]).map((r) => r?.url));
  const d = applyRepoTaskDefaults(
    { priority, effort, model, labels, tokenBudget, costBudget, createValidationTask, allowSubtasks,
      pushToMain, createPR, targetBranch, aiProviderId, useSmartProvider, teamId },
    repoDefaults,
  );
  // A team deleted since it was saved as the repo default is dropped rather than failing the insert.
  const resolvedTeamId = d.teamFromDefault ? await existingTeamId(d.teamId) : d.teamId;
  // A repo the caller didn't give a branch is cloned at its saved default branch.
  const resolvedRepos = await resolveRepoBranches(repos as { alias: string; url: string; branch?: string }[]);
  // Connectors: the form always sends its choice; headless callers that omit it get the
  // workload's default (src/lib/connectors/defaults-runtime.ts); saved repos have none.
  const conn = await resolveConnectorsForNewTask(connectors, wl.value.workload);
  if (!conn.ok) return NextResponse.json({ error: conn.message }, { status: 400 });
  // Vault secrets granted to this task, by name (docs/design/secrets-vault.md). Values are
  // never part of the task; the worker injects them as env vars at run time.
  if (secrets !== undefined && (!Array.isArray(secrets) || secrets.some((n: unknown) => typeof n !== "string"))) {
    return NextResponse.json({ error: "secrets must be an array of vault secret names" }, { status: 400 });
  }
  const secretNames = (secrets as string[] | undefined)?.map((n) => n.trim()).filter(Boolean) ?? [];
  if (secretNames.length > 0) {
    const found = await prisma.vaultSecret.findMany({ where: { name: { in: secretNames } }, select: { name: true } });
    const missing = secretNames.filter((n) => !found.some((f: { name: string }) => f.name === n));
    if (missing.length > 0) return NextResponse.json({ error: `Unknown vault secret(s): ${missing.join(", ")}` }, { status: 400 });
  }

  const task = await prisma.task.create({
    data: {
      createdByUserId,
      title: resolvedTitle,
      description,
      context: context ?? null,
      position,
      priority: d.priority,
      effort: d.effort,
      // Per-task tool grants/denials (e.g. {"github-cli": true}). Anything left out
      // follows Settings → Agent Tools at run time — see src/lib/agent-tools.ts.
      toolAccess: serializeToolAccess(toolAccess),
      connectors: conn.value,
      scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
      cronExpression: isRecurringTemplate ? (cronExpression ?? null) : null,
      // Only meaningful for recurring templates; null == unlimited runs.
      maxRuns: isRecurringTemplate ? normalizeMaxRuns(maxRuns) : null,
      pushToMain: d.pushToMain,
      targetBranch: d.targetBranch,
      createPR: d.createPR,
      isRecurringTemplate,
      isEnabled: Boolean(isEnabled),
      tokenBudget: d.tokenBudget,
      costBudget: d.costBudget,
      attachments: attachments ? JSON.stringify(attachments) : null,
      attachmentsFolder: attachmentsFolder
        ? String(attachmentsFolder).trim().replace(/^\/+|\/+$/g, "") || null
        : null,
      contextFiles: Array.isArray(contextFiles) && contextFiles.length > 0
        ? JSON.stringify(
            (contextFiles as { repoAlias?: string; path?: string }[])
              .map((f) => ({
                repoAlias: String(f.repoAlias ?? "").trim(),
                path: String(f.path ?? "").trim().replace(/^\/+|\/+$/g, ""),
              }))
              .filter((f) => f.path)
          )
        : null,
      labels: d.labels,
      aiProviderId: d.aiProviderId,
      useSmartProvider: d.useSmartProvider,
      model: d.model,
      dependsOnTaskId: dependsOnTaskId || null,
      teamId: resolvedTeamId,
      systemPrompt: systemPrompt?.trim() || null,
      createValidationTask: d.createValidationTask,
      // Lets the agent queue its own subtasks via .subtasks.json — see src/lib/subtasks.ts.
      allowSubtasks: d.allowSubtasks,
      ...workloadColumns(wl.value),
      // "Implement this design" hand-off: the worker copies that task's files into design/.
      sourceTaskId: typeof sourceTaskId === "string" && sourceTaskId ? sourceTaskId : null,
      repos: {
        create: resolvedRepos.map((r) => ({ alias: r.alias, url: r.url, branch: r.branch })),
      },
    },
    include: { repos: true, team: { select: { id: true, name: true } } },
  });
  if (secretNames.length > 0) await grantSecretsToTask(task.id, secretNames, { userId: createdByUserId ?? null, via: "Task form" });

  return NextResponse.json(task, { status: 201 });
}

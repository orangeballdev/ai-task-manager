// Files → Agent tools, served as ordinary file entries. Nothing here is a File row: plugin
// downloads and approved agent packages/files live in the workers' tools dir (desired state in
// Settings, progress on worker heartbeats) and reference files/folders (AgentToolFile, uploaded by
// the user or saved by agents) in the Agent tools folder. This module
// shapes them like the rows /api/files returns, under ids from agentToolEntryId(), so the Files
// browser lists, opens, plays, downloads and removes them through the same endpoints as every
// other file — no separate API.
import fsp from "fs/promises";
import path from "path";
import type { NextRequest, NextResponse } from "next/server";
import { listHeartbeats } from "@/lib/workload-settings";
import { liveHeartbeats } from "@/lib/capabilities";
import {
  allComponents,
  applyComponentRequest,
  componentView,
  parseDesiredComponents,
  PLUGIN_COMPONENTS_SETTING,
} from "@/lib/plugin-components";
import { AGENT_PACKAGES_SETTING, packageViews, parseDesiredPackages } from "@/lib/agent-packages";
import {
  agentToolFilePath,
  deleteAgentToolFile,
  listAgentToolFiles,
  listItemFolder,
  resolveInsideItem,
  updateAgentToolFile,
  type AgentToolFileResult,
} from "@/lib/agent-tool-files-store";
import { parseAgentToolWorkloads, type AgentToolFileLike } from "@/lib/agent-tool-files";
import { agentFileDiskPath } from "@/lib/tools-dir";
import { contentTypeFor } from "@/lib/storage";
import { serveDiskFile } from "@/lib/file-download";
import {
  AGENT_TOOLS_FOLDER_ID,
  AGENT_TOOL_FILE_LOCKED,
  AGENT_TOOL_READ_ONLY,
  agentToolEntryId,
  parseAgentToolEntryId,
  type AgentToolInfo,
} from "@/lib/file-tree";
import { recordAgentToolFileAccess } from "@/lib/file-access";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

/** Shaped like an /api/files row, plus `agentTool`. */
export interface AgentToolEntry {
  id: string;
  name: string;
  isFolder: boolean;
  mimeType: string | null;
  size: number | null;
  /** Binary files carry no inline content, like uploads. */
  content: null;
  taskId: string | null;
  task: { id: string; title: string } | null;
  taskOutput: false;
  /** AGENT_TOOLS_FOLDER_ID, or the id of the folder item/subfolder it's in. */
  parentId: string;
  protected: false;
  createdAt: string;
  updatedAt: string;
  /** Reference files only: last opened by a user or used by an agent (src/lib/file-access.ts). */
  lastAccessedAt: string | null;
  lastAccessedBy: string | null;
  agentTool: AgentToolInfo;
}

const COMPONENT_KIND_LABELS: Record<string, string> = {
  ffmpeg: "Command-line tool",
  whisper: "Speech-to-text model",
  tts: "Text-to-speech model",
  hyperframes: "Motion graphics renderer",
};
const PACKAGE_KIND_LABELS = { pip: "Python package", npm: "npm package", file: "File" } as const;

function iso(d: Date | string | null | undefined): string {
  if (!d) return "";
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function fileKindLabel(name: string): string {
  const mime = contentTypeFor(name);
  const ext = name.includes(".") ? name.split(".").pop()!.toUpperCase() : "";
  if (mime.startsWith("audio/")) return "Audio";
  if (mime.startsWith("video/")) return "Video";
  if (mime.startsWith("image/")) return "Image";
  return ext ? `${ext} file` : "File";
}

type ReferenceRow = AgentToolFileLike & {
  createdAt?: Date; updatedAt?: Date; lastAccessedAt?: Date | null; lastAccessedBy?: string | null;
};

/** A reference file or folder (AgentToolFile) as a top-level Agent tools entry. */
function referenceEntry(f: ReferenceRow, taskById: Map<string, { id: string; title: string }>): AgentToolEntry {
  const task = f.sourceTaskId ? taskById.get(f.sourceTaskId) ?? null : null;
  const count = f.fileCount ?? 1;
  return {
    isFolder: !!f.isFolder,
    content: null,
    taskOutput: false,
    parentId: AGENT_TOOLS_FOLDER_ID,
    protected: false,
    id: agentToolEntryId("file", f.id),
    name: f.name,
    mimeType: f.isFolder ? null : contentTypeFor(f.name),
    size: f.size,
    taskId: task?.id ?? null,
    task,
    createdAt: iso(f.createdAt),
    updatedAt: iso(f.updatedAt ?? f.createdAt),
    lastAccessedAt: f.lastAccessedAt ? iso(f.lastAccessedAt) : null,
    lastAccessedBy: f.lastAccessedBy ?? null,
    agentTool: {
      kind: "file",
      subtype: f.isFolder ? "folder" : null,
      kindLabel: f.isFolder ? `Folder · ${count} file${count === 1 ? "" : "s"}` : fileKindLabel(f.name),
      status: "installed",
      detail: null,
      description: [
        f.sourceTaskId ? `Saved by ${task ? `task "${task.title}"` : "an agent"}` : "Uploaded by you",
        f.description || null,
      ].filter(Boolean).join("\n"),
      path: agentToolFilePath(f),
      openable: !f.isFolder,
      removable: true,
      editable: true,
      meta: { description: f.description, workloads: parseAgentToolWorkloads(f.workloads), savedByTask: !!f.sourceTaskId },
      manage: task ? { href: `/tasks/${task.id}`, label: "Open the task that saved it" } : null,
    },
  };
}

/** Something inside a folder item: browsable/openable, read-only. */
function nestedEntry(item: AgentToolFileLike, rel: string[], child: { isFolder: boolean; size: number | null; mtime: Date }, parentId: string): AgentToolEntry {
  const name = rel[rel.length - 1];
  const p = resolveInsideItem(item, rel);
  return {
    isFolder: child.isFolder,
    content: null,
    taskOutput: false,
    parentId,
    protected: false,
    id: agentToolEntryId("file", item.id, rel),
    name,
    mimeType: child.isFolder ? null : contentTypeFor(name),
    size: child.size,
    taskId: null,
    task: null,
    createdAt: iso(child.mtime),
    updatedAt: iso(child.mtime),
    lastAccessedAt: null,
    lastAccessedBy: null,
    agentTool: {
      kind: "file",
      subtype: child.isFolder ? "folder" : null,
      kindLabel: child.isFolder ? "Folder" : fileKindLabel(name),
      status: "installed",
      detail: null,
      description: `Part of ${item.name}${item.description ? `\n${item.description}` : ""}`,
      path: p,
      openable: !child.isFolder,
      removable: false,
      editable: false,
      meta: null,
      manage: null,
    },
  };
}

/**
 * The contents of a folder item (or a subfolder of one), plus breadcrumbs from Agent tools down.
 * Null when `id` isn't a folder inside Agent tools.
 */
export async function listAgentToolFolder(
  prisma: PrismaLike,
  id: string,
): Promise<{ entries: AgentToolEntry[]; breadcrumbs: { id: string; name: string }[] } | null> {
  const ref = parseAgentToolEntryId(id);
  if (!ref || ref.kind !== "file") return null;
  const item: AgentToolFileLike | null = await prisma.agentToolFile.findUnique({ where: { id: ref.id } });
  if (!item || !item.isFolder) return null;
  const abs = resolveInsideItem(item, ref.rel);
  const children = abs ? await listItemFolder(abs) : null;
  if (!children) return null;
  const breadcrumbs = [
    { id: AGENT_TOOLS_FOLDER_ID, name: "Agent tools" },
    { id: agentToolEntryId("file", item.id), name: item.name },
    ...ref.rel.map((seg, i) => ({ id: agentToolEntryId("file", item.id, ref.rel.slice(0, i + 1)), name: seg })),
  ];
  const entries = children.map((c) => nestedEntry(item, [...ref.rel, c.name], c, id));
  return { entries, breadcrumbs };
}

/** Every Agent tools item, as file entries (plugin downloads first, then packages, then reference files and folders). */
export async function listAgentToolEntries(prisma: PrismaLike, now: Date = new Date()): Promise<AgentToolEntry[]> {
  const [heartbeats, componentsRow, packagesRow, references] = await Promise.all([
    listHeartbeats(prisma),
    prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }),
    prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } }),
    listAgentToolFiles(prisma),
  ]);
  const desiredComponents = parseDesiredComponents(componentsRow?.value);
  const desiredPackages = parseDesiredPackages(packagesRow?.value);
  const reported = liveHeartbeats(heartbeats, now).map((hb: { components?: string | null }) => {
    try { return JSON.parse(hb.components ?? "{}") as Record<string, { state: string }>; } catch { return {}; }
  });
  const packages = packageViews(desiredPackages, reported);

  const taskIds = [...new Set([
    ...packages.map((p) => p.taskId),
    ...references.map((f: { sourceTaskId?: string | null }) => f.sourceTaskId),
  ].filter((id): id is string => !!id))];
  const tasks: { id: string; title: string }[] = taskIds.length
    ? await prisma.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true } })
    : [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  const base = {
    isFolder: false as const,
    content: null,
    taskOutput: false as const,
    parentId: AGENT_TOOLS_FOLDER_ID,
    protected: false as const,
    lastAccessedAt: null,
    lastAccessedBy: null,
  };

  const components: AgentToolEntry[] = allComponents()
    .map(({ pluginLabel, component }) => ({ pluginLabel, view: componentView(component, desiredComponents, heartbeats, now) }))
    .filter(({ view }) => view.wanted || !["not-installed", "unsupported"].includes(view.status))
    .map(({ pluginLabel, view }): AgentToolEntry => {
      const requestedAt = iso(desiredComponents[view.id]?.requestedAt);
      return {
        ...base,
        id: agentToolEntryId("component", view.id),
        name: view.installedOption ? `${view.label} (${view.installedOption})` : view.label,
        mimeType: null,
        size: view.sizeBytes,
        taskId: null,
        task: null,
        createdAt: requestedAt,
        updatedAt: requestedAt,
        agentTool: {
          kind: "component",
          subtype: view.id,
          kindLabel: COMPONENT_KIND_LABELS[view.id] ?? "Plugin download",
          status: view.status,
          detail: view.detail,
          description: [
            `${view.label} · ${pluginLabel} download`,
            view.purpose,
            view.status === "system" ? "Installed on the worker itself" : null,
          ].filter(Boolean).join("\n"),
          path: null,
          openable: false,
          removable: view.status !== "system" && view.status !== "removing",
          manage: { href: "/settings/plugins", label: "Manage in Settings → Plugins" },
        },
      };
    });

  const packageEntries: AgentToolEntry[] = packages.map((p): AgentToolEntry => {
    const isFile = p.kind === "file";
    const requestedAt = iso(desiredPackages[p.id]?.requestedAt);
    const task = p.taskId ? taskById.get(p.taskId) ?? null : null;
    return {
      ...base,
      id: agentToolEntryId("package", p.id),
      name: isFile ? p.name : p.spec || p.name,
      mimeType: isFile ? contentTypeFor(p.name) : null,
      size: p.sizeBytes,
      taskId: task?.id ?? null,
      task,
      createdAt: requestedAt,
      updatedAt: requestedAt,
      agentTool: {
        kind: "package",
        subtype: p.kind,
        kindLabel: isFile ? fileKindLabel(p.name) : PACKAGE_KIND_LABELS[p.kind],
        status: p.status,
        detail: p.detail,
        description: [
          `${PACKAGE_KIND_LABELS[p.kind]}${isFile && p.spec ? ` · ${p.spec}` : ""}`,
          p.reason,
          task ? `Asked for by: ${task.title}` : null,
        ].filter(Boolean).join("\n"),
        path: isFile ? agentFileDiskPath(p.name) : null,
        // Only a downloaded file is something to open; pip/npm packages aren't single files.
        openable: isFile && p.status === "installed",
        removable: p.status !== "removing",
        manage: task ? { href: `/tasks/${task.id}`, label: "Open the task that asked for it" } : null,
      },
    };
  });

  const referenceEntries: AgentToolEntry[] = references.map((f) => referenceEntry(f as ReferenceRow, taskById));

  return [...components, ...packageEntries, ...referenceEntries];
}

/** One Agent tools entry by its file id, or null. */
export async function findAgentToolEntry(prisma: PrismaLike, id: string): Promise<AgentToolEntry | null> {
  const ref = parseAgentToolEntryId(id);
  if (!ref) return null;
  if (ref.kind === "file" && ref.rel.length) {
    const item: AgentToolFileLike | null = await prisma.agentToolFile.findUnique({ where: { id: ref.id } });
    const abs = item?.isFolder ? resolveInsideItem(item, ref.rel) : null;
    const st = abs ? await fsp.stat(abs).catch(() => null) : null;
    if (!item || !st) return null;
    const parentId = agentToolEntryId("file", item.id, ref.rel.slice(0, -1));
    return nestedEntry(item, ref.rel, { isFolder: st.isDirectory(), size: st.isDirectory() ? null : st.size, mtime: st.mtime }, parentId);
  }
  // Normalised, so an old `agent-tools:library:<id>` link finds the reference file.
  const canonical = agentToolEntryId(ref.kind, ref.id);
  const entries = await listAgentToolEntries(prisma);
  return entries.find((e) => e.id === canonical) ?? null;
}

/** Where an Agent tools file's bytes are, or null when it isn't a single file. */
export async function agentToolDiskFile(prisma: PrismaLike, id: string): Promise<{ name: string; path: string } | null> {
  const ref = parseAgentToolEntryId(id);
  if (!ref) return null;
  if (ref.kind === "file") {
    const file: AgentToolFileLike | null = await prisma.agentToolFile.findUnique({ where: { id: ref.id } });
    if (!file) return null;
    if (!ref.rel.length) return file.isFolder ? null : { name: file.name, path: agentToolFilePath(file) };
    const abs = file.isFolder ? resolveInsideItem(file, ref.rel) : null;
    const st = abs ? await fsp.stat(abs).catch(() => null) : null;
    return abs && st?.isFile() ? { name: ref.rel[ref.rel.length - 1], path: abs } : null;
  }
  if (ref.kind === "package") {
    const row = await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } });
    const pkg = parseDesiredPackages(row?.value)[ref.id];
    // The name was validated as a plain file name on request; basename() is belt and braces.
    if (!pkg || pkg.kind !== "file" || path.basename(pkg.name) !== pkg.name) return null;
    return { name: pkg.name, path: agentFileDiskPath(pkg.name) };
  }
  return null;
}

/** GET /api/files/[id]/download for an Agent tools file (Range support, `inline` for players). */
export async function serveAgentToolFile(
  req: NextRequest,
  prisma: PrismaLike,
  id: string,
  opts: { inline?: boolean },
): Promise<NextResponse | null> {
  const file = await agentToolDiskFile(prisma, id);
  if (!file) return null;
  const ref = parseAgentToolEntryId(id);
  if (ref?.kind === "file") void recordAgentToolFileAccess(prisma, [ref.id], "user");
  return serveDiskFile(req, file.path, { name: file.name, mimeType: contentTypeFor(file.name), inline: opts.inline });
}

export type RemoveResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Removes an Agent tools item: deletes a reference file or folder, or stops wanting a package/plugin
 * download (each worker then deletes it on its next poll — a later task can ask again).
 */
export async function removeAgentToolEntry(prisma: PrismaLike, id: string): Promise<RemoveResult> {
  const ref = parseAgentToolEntryId(id);
  if (!ref) return { ok: false, status: 404, error: "Not found" };
  if (ref.kind === "file") {
    if (ref.rel.length) return { ok: false, status: 400, error: AGENT_TOOL_FILE_LOCKED };
    return (await deleteAgentToolFile(prisma, ref.id)) ? { ok: true } : { ok: false, status: 404, error: "Not found." };
  }
  if (ref.kind === "package") {
    const row = await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } });
    const desired = parseDesiredPackages(row?.value);
    if (!desired[ref.id]) return { ok: true };
    delete desired[ref.id];
    const value = JSON.stringify(desired);
    await prisma.setting.upsert({ where: { key: AGENT_PACKAGES_SETTING }, create: { key: AGENT_PACKAGES_SETTING, value }, update: { value } });
    return { ok: true };
  }
  const row = await prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } });
  const result = applyComponentRequest(parseDesiredComponents(row?.value), { componentId: ref.id, action: "remove" }, new Date());
  if (!result.ok) return { ok: false, status: 404, error: result.error };
  const value = JSON.stringify(result.desired);
  await prisma.setting.upsert({ where: { key: PLUGIN_COMPONENTS_SETTING }, create: { key: PLUGIN_COMPONENTS_SETTING, value }, update: { value } });
  return { ok: true };
}

/**
 * PATCH /api/files/[id] for an Agent tools entry: a reference file or folder's name,
 * description and workloads can be edited; plugin downloads, approved packages and anything
 * inside a folder item can't.
 */
export async function editAgentToolEntry(
  prisma: PrismaLike,
  id: string,
  body: Record<string, unknown>,
): Promise<AgentToolFileResult<AgentToolEntry>> {
  const ref = parseAgentToolEntryId(id);
  if (!ref) return { ok: false, status: 404, error: "Not found" };
  if (ref.kind !== "file") return { ok: false, status: 400, error: AGENT_TOOL_READ_ONLY };
  if (ref.rel.length) return { ok: false, status: 400, error: AGENT_TOOL_FILE_LOCKED };
  if (body.parentId !== undefined || body.protected !== undefined || body.content !== undefined) {
    return { ok: false, status: 400, error: "Agent tools items can't be moved, protected or edited as text. Change the name, description or workloads." };
  }
  const r = await updateAgentToolFile(prisma, ref.id, { name: body.name, description: body.description, workloads: body.workloads });
  if (!r.ok) return r;
  const entry = await findAgentToolEntry(prisma, agentToolEntryId("file", ref.id));
  return entry ? { ok: true, value: entry } : { ok: false, status: 404, error: "Not found" };
}

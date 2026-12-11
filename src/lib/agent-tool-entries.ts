// Files → Agent tools, served as ordinary file entries. Nothing here is a File row: plugin
// downloads and approved agent packages/files live in the workers' tools dir (desired state in
// Settings, progress on worker heartbeats) and Library files in the library folder. This module
// shapes them like the rows /api/files returns, under ids from agentToolEntryId(), so the Files
// browser lists, opens, plays, downloads and removes them through the same endpoints as every
// other file — no separate API.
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
import { deleteLibraryFile, libraryFilePath, listLibraryFiles } from "@/lib/library-store";
import { agentFileDiskPath } from "@/lib/tools-dir";
import { contentTypeFor } from "@/lib/storage";
import { serveDiskFile } from "@/lib/file-download";
import {
  AGENT_TOOLS_FOLDER_ID,
  agentToolEntryId,
  parseAgentToolEntryId,
  type AgentToolInfo,
} from "@/lib/file-tree";
import { recordLibraryFileAccess } from "@/lib/file-access";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

/** Shaped like an /api/files row, plus `agentTool`. */
export interface AgentToolEntry {
  id: string;
  name: string;
  isFolder: false;
  mimeType: string | null;
  size: number | null;
  /** Binary files carry no inline content, like uploads. */
  content: null;
  taskId: string | null;
  task: { id: string; title: string } | null;
  taskOutput: false;
  /** Always AGENT_TOOLS_FOLDER_ID. */
  parentId: string;
  protected: false;
  createdAt: string;
  updatedAt: string;
  /** Library files only: last opened by a user or used by an agent (src/lib/file-access.ts). */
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

/** Every Agent tools item, as file entries (plugin downloads first, then packages, then the Library). */
export async function listAgentToolEntries(prisma: PrismaLike, now: Date = new Date()): Promise<AgentToolEntry[]> {
  const [heartbeats, componentsRow, packagesRow, library] = await Promise.all([
    listHeartbeats(prisma),
    prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }),
    prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } }),
    listLibraryFiles(prisma),
  ]);
  const desiredComponents = parseDesiredComponents(componentsRow?.value);
  const desiredPackages = parseDesiredPackages(packagesRow?.value);
  const reported = liveHeartbeats(heartbeats, now).map((hb: { components?: string | null }) => {
    try { return JSON.parse(hb.components ?? "{}") as Record<string, { state: string }>; } catch { return {}; }
  });
  const packages = packageViews(desiredPackages, reported);

  const taskIds = [...new Set([
    ...packages.map((p) => p.taskId),
    ...library.map((f: { sourceTaskId?: string | null }) => f.sourceTaskId),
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

  const libraryEntries: AgentToolEntry[] = library.map((f: {
    id: string; name: string; description: string; size: number; sourceTaskId?: string | null; createdAt?: Date; updatedAt?: Date;
    lastAccessedAt?: Date | null; lastAccessedBy?: string | null;
  }): AgentToolEntry => {
    const task = f.sourceTaskId ? taskById.get(f.sourceTaskId) ?? null : null;
    return {
      ...base,
      id: agentToolEntryId("library", f.id),
      name: f.name,
      mimeType: contentTypeFor(f.name),
      size: f.size,
      taskId: task?.id ?? null,
      task,
      createdAt: iso(f.createdAt),
      updatedAt: iso(f.updatedAt ?? f.createdAt),
      lastAccessedAt: f.lastAccessedAt ? iso(f.lastAccessedAt) : null,
      lastAccessedBy: f.lastAccessedBy ?? null,
      agentTool: {
        kind: "library",
        subtype: null,
        kindLabel: `Library · ${fileKindLabel(f.name)}`,
        status: "installed",
        detail: null,
        description: [
          f.sourceTaskId ? `Library file · saved by ${task ? `task "${task.title}"` : "an agent"}` : "Library file",
          f.description || null,
        ].filter(Boolean).join("\n"),
        path: libraryFilePath(f),
        openable: true,
        removable: true,
        manage: { href: "/files?folder=agent-tools&library=1", label: "Edit in Library" },
      },
    };
  });

  return [...components, ...packageEntries, ...libraryEntries];
}

/** One Agent tools entry by its file id, or null. */
export async function findAgentToolEntry(prisma: PrismaLike, id: string): Promise<AgentToolEntry | null> {
  if (!parseAgentToolEntryId(id)) return null;
  const entries = await listAgentToolEntries(prisma);
  return entries.find((e) => e.id === id) ?? null;
}

/** Where an Agent tools file's bytes are, or null when it isn't a single file. */
export async function agentToolDiskFile(prisma: PrismaLike, id: string): Promise<{ name: string; path: string } | null> {
  const ref = parseAgentToolEntryId(id);
  if (!ref) return null;
  if (ref.kind === "library") {
    const file = await prisma.libraryFile.findUnique({ where: { id: ref.id } });
    return file ? { name: file.name, path: libraryFilePath(file) } : null;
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
  if (ref?.kind === "library") void recordLibraryFileAccess(prisma, [ref.id], "user");
  return serveDiskFile(req, file.path, { name: file.name, mimeType: contentTypeFor(file.name), inline: opts.inline });
}

export type RemoveResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Removes an Agent tools item: deletes a Library file, or stops wanting a package/plugin
 * download (each worker then deletes it on its next poll — a later task can ask again).
 */
export async function removeAgentToolEntry(prisma: PrismaLike, id: string): Promise<RemoveResult> {
  const ref = parseAgentToolEntryId(id);
  if (!ref) return { ok: false, status: 404, error: "Not found" };
  if (ref.kind === "library") {
    return (await deleteLibraryFile(prisma, ref.id)) ? { ok: true } : { ok: false, status: 404, error: "Library file not found." };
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

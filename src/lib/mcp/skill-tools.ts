// MCP tools for the Skills Library (/skills): list/read skills, and create/edit/delete
// manual ones. They go through src/lib/skills-store.ts — the same functions behind
// /api/skills — so the read-only rule for Git-sourced skills and the unique-name rule
// apply exactly as in the UI. Watched repositories aren't exposed: adding one is a
// settings-like change made once in the UI.
import fs from "fs/promises";
import { McpToolError, argString, truncate, type McpToolDefinition } from "./protocol";
import { SKILL_FILE_DOWNLOAD_PREFIX, SKILL_FILE_MAX_BYTES, SKILL_FILES_MAX_COUNT, publicSkillFile } from "@/lib/skill-files";
import { skillFileDiskPath } from "@/lib/skill-files-disk";
import { addSkillFile, findSkillFile, removeSkillFile } from "@/lib/skill-files-store";
import { curlDownloadCommand, downloadFileName } from "@/lib/download-links";
import { localDownloadUrl, looksBinary } from "@/lib/download-links-runtime";
import { formatBytes } from "@/lib/storage";
import { SKILL_SOURCES, parseSkillListFilter, publicSkill } from "@/lib/skills";
import { createSkill, deleteSkill, findSkill, listSkills, updateSkill, type SkillResult } from "@/lib/skills-store";

function unwrap<T>(result: SkillResult<T>): T {
  if (!result.ok) throw new McpToolError(result.error);
  return result.value;
}

const ID_ARG = { type: "string", description: "Skill id or exact name (see list_skills)." };

// Generic over the context so tools.ts can register them with its McpToolContext.
type Tool = McpToolDefinition<unknown>;

const listSkillsTool: Tool = {
  name: "list_skills",
  title: "List skills",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Skills in the Skills Library: reusable instructions for agents, written by hand (source manual) or synced from a " +
    "watched Git repository (source git, read-only). Returns name, description and source; use get_skill for the full content.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Case-insensitive search over name, description and content." },
      source: { type: "string", enum: [...SKILL_SOURCES], description: "Only manual or only Git-synced skills." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const filter = parseSkillListFilter(args.query, args.source);
    if (!filter.ok) throw new McpToolError(filter.error);
    const skills = await listSkills(filter.value);
    return {
      count: skills.length,
      skills: skills.map((s) => {
        const p = publicSkill(s);
        return {
          id: p.id,
          name: p.name,
          description: truncate(p.description, 300),
          source: p.source,
          readOnly: p.readOnly,
          ...(p.files.length > 0 && { fileCount: p.files.length }),
          ...(p.source === "git" && { repoUrl: p.repoUrl, repoPath: p.repoPath, commitSha: p.commitSha }),
          updatedAt: p.updatedAt,
        };
      }),
    };
  },
};

const getSkillTool: Tool = {
  name: "get_skill",
  title: "Get a skill",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One skill with its full content (instructions), by id or name. Git-sourced skills include the repo, file path and commit. " +
    "files lists what's attached to it (reference pictures, templates, scripts); read or download one with get_skill_file.",
  inputSchema: { type: "object", properties: { id: ID_ARG }, required: ["id"], additionalProperties: false },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const skill = await findSkill(id);
    if (!skill) throw new McpToolError(`No skill with id or name "${id}".`);
    return publicSkill(skill);
  },
};

const createSkillTool: Tool = {
  name: "create_skill",
  title: "Create a skill",
  access: "write",
  description: "Adds a manual skill to the Skills Library. Names are unique across the library; a taken name is an error.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Unique name, e.g. pdf-forms." },
      description: { type: "string", description: "One or two sentences: what it does and when to use it." },
      content: { type: "string", description: "The instructions (markdown)." },
    },
    required: ["name"],
    additionalProperties: false,
  },
  async handler(args) {
    return { created: true, skill: publicSkill(unwrap(await createSkill(args))) };
  },
};

const updateSkillTool: Tool = {
  name: "update_skill",
  title: "Update a skill",
  access: "write",
  annotations: { idempotentHint: true },
  description:
    "Edits a manual skill's name, description and/or content (fields left out are unchanged). " +
    "Git-sourced skills are read-only — change their SKILL.md in the repository instead.",
  inputSchema: {
    type: "object",
    properties: {
      id: ID_ARG,
      name: { type: "string", description: "New unique name." },
      description: { type: "string" },
      content: { type: "string", description: "Replaces the whole content." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const { id: _id, ...fields } = args;
    void _id;
    return { updated: true, skill: publicSkill(unwrap(await updateSkill(id, fields))) };
  },
};

const deleteSkillTool: Tool = {
  name: "delete_skill",
  title: "Delete a skill",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description: "Deletes a manual skill. Git-sourced skills are read-only — they go away when their file is deleted from the repository.",
  inputSchema: { type: "object", properties: { id: ID_ARG }, required: ["id"], additionalProperties: false },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    return { deleted: true, ...unwrap(await deleteSkill(id)) };
  },
};

/** Largest text attachment get_skill_file returns inline. */
const INLINE_TEXT_MAX_BYTES = 100_000;

const getSkillFileTool: Tool = {
  name: "get_skill_file",
  title: "Get a file attached to a skill",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One file attached to a skill (see get_skill's files). A small text file comes back as content; every file also gets " +
    "a one-hour download URL and a ready-to-run curl command, which is how to fetch pictures and other binary files.",
  inputSchema: {
    type: "object",
    properties: { id: ID_ARG, path: { type: "string", description: "The file's path as get_skill lists it, e.g. images/example.png." } },
    required: ["id", "path"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const id = argString(args, "id", { required: true });
    const path = argString(args, "path", { required: true });
    const skill = await findSkill(id);
    if (!skill) throw new McpToolError(`No skill with id or name "${id}".`);
    const file = findSkillFile(skill, path);
    if (!file) throw new McpToolError(`"${skill.name}" has no attached file "${path}".`);
    const { url, expiresAt } = await localDownloadUrl((ctx as { origin: string }).origin, {
      kind: "file",
      fileId: `${SKILL_FILE_DOWNLOAD_PREFIX}${file.id}`,
    });
    const bytes = file.size <= INLINE_TEXT_MAX_BYTES ? await fs.readFile(skillFileDiskPath(file)).catch(() => null) : null;
    return {
      skill: skill.name,
      ...publicSkillFile(file),
      ...(bytes && !looksBinary(bytes) && { content: bytes.toString("utf8") }),
      url,
      expiresAt,
      curl: curlDownloadCommand(url, downloadFileName(file.path)),
    };
  },
};

const addSkillFileTool: Tool = {
  name: "add_skill_file",
  title: "Attach a file to a skill",
  access: "write",
  description:
    "Attaches a file of any type to a manual skill (a reference picture, template, script, PDF, …). Agents get it in the " +
    "skill's folder, next to its SKILL.md, so the instructions can refer to it by relative path. For a text file pass text. " +
    "For anything else call create_upload, run its script, then pass the upload's id as uploadId. A file already at that " +
    `path is replaced. Up to ${formatBytes(SKILL_FILE_MAX_BYTES)} a file and ${SKILL_FILES_MAX_COUNT} files a skill. ` +
    "Git-sourced skills take the files in their repository folder instead.",
  inputSchema: {
    type: "object",
    properties: {
      id: ID_ARG,
      path: { type: "string", description: "Where it goes in the skill's folder, e.g. images/example.png. Default: the upload's file name." },
      uploadId: { type: "string", description: "Id of a finished upload from create_upload." },
      text: { type: "string", description: "The content of a text file, instead of uploadId (then path is required)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    const { file, replaced } = unwrap(await addSkillFile(id, { uploadId: args.uploadId, text: args.text, path: args.path }));
    return { added: true, replaced, file: publicSkillFile(file) };
  },
};

const removeSkillFileTool: Tool = {
  name: "remove_skill_file",
  title: "Remove a file from a skill",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description: "Permanently deletes one file attached to a manual skill.",
  inputSchema: {
    type: "object",
    properties: { id: ID_ARG, path: { type: "string", description: "The file's path as get_skill lists it." } },
    required: ["id", "path"],
    additionalProperties: false,
  },
  async handler(args) {
    const id = argString(args, "id", { required: true });
    return { removed: true, ...unwrap(await removeSkillFile(id, argString(args, "path", { required: true }))) };
  },
};

export const SKILL_TOOLS: Tool[] = [
  listSkillsTool, getSkillTool, createSkillTool, updateSkillTool, deleteSkillTool, getSkillFileTool, addSkillFileTool, removeSkillFileTool,
];

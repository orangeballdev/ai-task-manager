// The workload plugin contract.
//
// A workload ("coding", "design", "video", …) is a plugin: a self-contained folder under
// src/plugins/<id>/ whose `manifest.ts` exports a WorkloadManifest, registered in
// src/plugins/registry.ts. Plugins ship in this repo and are compiled in — there is
// deliberately no runtime loading of third-party code (npm install from the UI, dynamic
// import() of user paths), because the host runs agents with access to secrets.
//
// The manifest is *pure data + pure functions* so the app, the worker, the MCP server and
// unit tests can all import it. Anything that does I/O lives in the plugin's `runtime.ts`
// (worker hooks, imported only through src/plugins/runtime.ts) and React lives in its
// `form.tsx` (imported only through src/plugins/forms.tsx). Keeping those three apart is
// what would let an out-of-tree plugin package be added later: it would export the same
// three entry points and be appended to the registries.

/** A worker capability: a tool the worker probes for at startup (see src/lib/capabilities.ts). */
export type CapabilityId = string;

/** How a worker checks for a capability. Run as `command ...args`; exit code 0 = present. */
export interface CapabilityProbe {
  id: CapabilityId;
  /** Human label, e.g. "FFmpeg". */
  label: string;
  command: string;
  args: string[];
  /**
   * Install hints shown in Settings → Plugins for bare-metal workers: `apt`/`brew`/`brewCask`
   * package names are merged into one command per package manager; `commands` are run as
   * given (a step of their own); `note` is a short caveat shown under them.
   */
  install: { apt?: string; brew?: string; brewCask?: string; commands?: string[]; note?: string };
}

/** A choice a component offers at download time (e.g. which Whisper model). */
export interface PluginComponentOption {
  key: string;
  label: string;
  choices: { value: string; label: string; sizeNote?: string }[];
  default: string;
  help?: string;
}

/**
 * A downloadable part of a plugin's toolchain (FFmpeg, speech-to-text, motion graphics…).
 * Settings → Plugins lists them with a Download button; the worker fetches them into the
 * tools folder on the data volume (src/worker/components.ts), so there is one worker image
 * and users only download what the work they do needs. The installer itself lives in the
 * plugin's runtime (worker-only), keyed by `id`.
 */
export interface PluginComponent {
  /** Unique across all plugins; also the folder name under the tools dir. */
  id: string;
  label: string;
  /** What it's for, in user terms. Shown in Settings and to the agent when it's missing. */
  purpose: string;
  /** Rough download size, e.g. "~80 MB". */
  sizeNote: string;
  /** The plugin can't run any task without it (its capabilities are in `requires`). */
  required: boolean;
  /** Pre-selected by "Download recommended". */
  recommended: boolean;
  /** Capabilities it provides once installed (the probes that detect them). */
  provides: CapabilityId[];
  option?: PluginComponentOption;
  /** How the agent should use it, shown in its prompt only when it's installed. */
  agentUsage: string;
}

/** Delivery dimension, see src/lib/output-type.ts. */
export type WorkloadOutputType = "repository" | "file" | "design" | "video" | "result";

/** How a workload treats Git repositories. */
export type RepoMode =
  /** At least one repo; the agent commits and pushes (git mode applies). */
  | "required"
  /** Optional, cloned read-only as reference; never committed. */
  | "context"
  /** Not offered at all. */
  | "hidden";

/** Sections of the new-task form a workload can show. */
export type FormSection =
  | "outputType"
  | "repos"
  | "gitMode"
  | "attachments"
  | "contextFiles"
  | "storageInput"
  | "storageOutput"
  | "workloadFields"
  /** The plugin's `fields`, shown inside Task Details under the description instead of their own card. */
  | "detailsFields"
  | "team"
  | "subtasks"
  | "toolAccess"
  /** Connected accounts (the Connectors & Vault page) the agent may use. */
  | "connectors"
  | "validationTask";

/** One plugin-specific form field (stored in Task.workloadOptions). */
export type WorkloadField =
  | {
      key: string;
      label: string;
      type: "select";
      options: { value: string; label: string }[];
      default?: string;
      help?: string;
    }
  | {
      key: string;
      label: string;
      type: "multiselect";
      options: { value: string; label: string }[];
      default?: string[];
      /** At least one value must be picked. */
      required?: boolean;
      help?: string;
    }
  | { key: string; label: string; type: "number"; min: number; max: number; default?: number; help?: string }
  | { key: string; label: string; type: "text" | "textarea"; maxLength?: number; placeholder?: string; help?: string };

export type WorkloadOptions = Record<string, string | number | string[]>;

/** Everything a prompt section may depend on. */
export interface WorkloadPromptInput {
  outputType: string;
  hasRepos: boolean;
  options: WorkloadOptions;
}

/** A starter team a plugin offers; seeded the first time the plugin is enabled. */
export interface StarterTeam {
  /** Stable key recorded in the `workload_seeded_teams` Setting so it's never seeded twice. */
  key: string;
  /**
   * Members' instructions can be improved in later releases: on upgrade, a seeded team's
   * member is updated only while its instructions are still the ones we last shipped, so
   * a user's edits are never overwritten. Members are matched by `name` (keep it stable);
   * adding or removing members here doesn't change already-seeded teams.
   */
  name: string;
  /**
   * `effort` / `modelTier` (src/lib/model-tiers.ts) are the stage's own effort and
   * provider-agnostic model tier, seeded with the team; omit to inherit the task's.
   */
  members: { name: string; instructions: string; requiresApproval?: boolean; effort?: string; modelTier?: "fast" | "balanced" | "strong" }[];
}

export interface WorkloadManifest {
  id: string;
  label: string;
  /** lucide-react icon name, resolved by the client (keeps this file free of React). */
  icon: string;
  description: string;
  version: string;
  /** Core plugins are always on and can't be disabled. */
  core: boolean;
  /** Initial state for optional plugins when the `workload_plugins` Setting doesn't mention them. */
  defaultEnabled: boolean;
  /** Worker capabilities a task of this workload needs (provided by its `required` components). */
  requires: CapabilityId[];
  /** Probes for the capabilities this plugin introduces. */
  probes?: CapabilityProbe[];
  /** Downloadable toolchain parts, see PluginComponent. */
  components?: PluginComponent[];
  /** Placeholder text for the description field. */
  descriptionPlaceholder: string;
  outputTypes: WorkloadOutputType[];
  defaultOutputType: WorkloadOutputType;
  /** Repo handling. A function because coding's depends on the output type. */
  repoMode: (outputType: string) => RepoMode;
  /** Form sections shown for this workload (besides title/description/context/schedule). */
  sections: FormSection[];
  /** Plugin-specific fields (rendered by the plugin's form section, stored in workloadOptions). */
  fields: WorkloadField[];
  /**
   * The system prompt for this workload. Replaces the old outputType branches in
   * prompt-builder.ts. A task's own `systemPrompt` still wins.
   */
  systemPrompt: (input: WorkloadPromptInput) => string;
  /** Extra user-prompt section (e.g. "### Design brief"), or "" for none. */
  promptSection?: (input: WorkloadPromptInput) => string;
  /** Starter teams seeded on first enable (never by a migration). */
  starterTeams?: StarterTeam[];
  /** /docs topic slugs that are only listed while the plugin is enabled. */
  docsTopics?: string[];
  /** Whether a remote storage output is allowed/expected. */
  storage?: { inputs: boolean; output: boolean };
}

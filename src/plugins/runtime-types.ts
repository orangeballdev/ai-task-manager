// Worker-side plugin hooks (I/O allowed). Only the worker imports these, through
// src/plugins/runtime.ts — never the app or the client bundle.

export interface WorkloadRunContext {
  taskId: string;
  workspacePath: string;
  task: {
    id: string;
    title: string;
    workload: string;
    outputType: string;
    attachments?: string | null;
    storageInputs?: string | null;
    teamId?: string | null;
  };
  /** Files staged into workspace/input/ from storage (relative paths). */
  stagedInputs: { path: string; size: number }[];
  log: (message: string, level?: "info" | "system" | "error") => Promise<void>;
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  prisma: any;
}

export type BeforeRunResult = { ok: true } | { ok: false; error: string };

export interface WorkloadRuntime {
  /** Validate inputs / prepare the workspace before the agent runs. A failure fails the task. */
  beforeRun?: (ctx: WorkloadRunContext) => Promise<BeforeRunResult>;
  /** After a successful agent run, before outputs are saved/uploaded (e.g. read output/manifest.json). */
  afterRun?: (ctx: WorkloadRunContext) => Promise<void>;
}

/** What a component's installer recorded in `<dir>/.installed.json`. */
export interface InstalledComponent {
  version?: string;
  /** The selected option (e.g. the default Whisper model). */
  option?: string;
  /** Every option downloaded so far (e.g. all Whisper models on disk). */
  options?: string[];
  installedAt: string;
  sizeBytes?: number;
}

export interface ComponentInstallContext {
  /** `<tools dir>/<component id>`. Emptied before a fresh install, kept when only the option changes. */
  dir: string;
  option?: string;
  /** The task manager's own folder (for scripts it ships, e.g. scripts/media/ctm-transcribe). */
  appDir: string;
  /** What the previous install recorded, when only the option is changing. */
  previous: InstalledComponent | null;
  /** Reports a progress step (shown in Settings → Plugins). */
  step: (message: string) => void;
}

/** What an installed component adds to the worker's (and therefore every agent's) environment. */
export interface ComponentEnvironment {
  path?: string[];
  pythonPath?: string[];
  env?: Record<string, string>;
}

/**
 * Downloads a PluginComponent into the tools dir. Runs in the worker as the worker's own user
 * (no root), so everything lands in `dir`. Plugins register these in src/plugins/runtime.ts.
 */
export interface ComponentInstaller {
  /** Null when it can be installed here; otherwise why not and what to do instead. */
  unsupportedReason?: (platform: string, arch: string) => string | null;
  install: (ctx: ComponentInstallContext) => Promise<Omit<InstalledComponent, "installedAt" | "sizeBytes">>;
  environment: (dir: string, installed: InstalledComponent) => ComponentEnvironment;
  /** Re-run at every worker start, e.g. to refresh a wrapper script after an upgrade. */
  refresh?: (dir: string, appDir: string, installed: InstalledComponent) => void;
  /** An extra line for the agent's "Installed tools" section (e.g. which models are downloaded). */
  promptDetail?: (dir: string, installed: InstalledComponent) => string | undefined;
}

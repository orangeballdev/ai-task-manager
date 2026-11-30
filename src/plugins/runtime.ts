// Worker-only registry of plugin hooks (beforeRun/afterRun) and component installers.
// Plugins without I/O hooks (coding, general, design) simply aren't listed.
import type { ComponentInstaller, WorkloadRuntime } from "./runtime-types";
import { videoRuntime } from "./video/runtime";
import { VIDEO_INSTALLERS } from "./video/install";

export type { WorkloadRunContext, WorkloadRuntime, ComponentInstaller } from "./runtime-types";

const RUNTIMES: Record<string, WorkloadRuntime> = {
  video: videoRuntime,
};

/** Installer per PluginComponent id (src/plugins/types.ts). */
export const COMPONENT_INSTALLERS: Record<string, ComponentInstaller> = {
  ...VIDEO_INSTALLERS,
};

export function getWorkloadRuntime(id: string | null | undefined): WorkloadRuntime {
  return (id && RUNTIMES[id]) || {};
}

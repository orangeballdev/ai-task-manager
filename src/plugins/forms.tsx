"use client";

// Client-side registry mapping a workload plugin id to its "workloadFields" form
// section component. Mirrors src/plugins/registry.ts (the pure manifest registry)
// and src/plugins/runtime.ts (the worker-hook registry): this is the third leg,
// imported only by client form components (TaskFormContent) so the manifest files
// stay free of React and the worker never bundles it.
//
// Plugins with no `workloadFields` section (coding, general, video — whose one field
// sits in Task Details) have no entry here —
// the renderer that looks one up (WorkloadFieldsSection's caller) just renders
// nothing when getWorkloadForm() returns undefined.
import type { ComponentType } from "react";
import type { WorkloadOptions } from "./types";
import { DesignFields } from "./design/form";

export interface WorkloadFormProps {
  values: WorkloadOptions;
  onChange: (values: WorkloadOptions) => void;
}

const WORKLOAD_FORMS: Record<string, ComponentType<WorkloadFormProps>> = {
  design: DesignFields,
};

export function getWorkloadForm(id: string): ComponentType<WorkloadFormProps> | undefined {
  return WORKLOAD_FORMS[id];
}

"use client";

// Design workload's "workloadFields" form section — rendered by the client forms
// registry (src/plugins/forms.tsx) when the manifest's `sections` includes
// "workloadFields". Just the generic field renderer with the plugin's own fields;
// see src/plugins/design/manifest.ts for the field list and src/plugins/design/prompts.ts
// for how they turn into the "### Design brief" prompt section.
import { WorkloadFieldsSection, type WorkloadFieldsSectionProps } from "@/components/WorkloadFieldsSection";
import { designManifest } from "./manifest";

export function DesignFields({ values, onChange }: Omit<WorkloadFieldsSectionProps, "fields">) {
  return (
    <div className="flex flex-col gap-1">
      <WorkloadFieldsSection fields={designManifest.fields} values={values} onChange={onChange} />
    </div>
  );
}

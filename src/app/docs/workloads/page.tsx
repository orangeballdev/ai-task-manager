import Link from "next/link";
import { Prose, ProseList, ProseTable } from "@/components/docs/Prose";
import { WORKLOADS_DOC as d } from "@/lib/docs-content/workloads";

export const metadata = { title: "Workload plugins — Docs" };

// All text comes from src/lib/docs-content/workloads.ts, which also feeds the MCP get_docs
// tool — edit it there, not here.

export default function WorkloadsDocsPage() {
  return (
    <div className="flex flex-col gap-14 pb-24">
      <section id="overview" className="scroll-mt-6 flex flex-col gap-4">
        <h1 className="text-3xl font-bold">{d.title}</h1>
        <Prose text={d.intro} className="text-muted-foreground max-w-2xl" />
        <p className="text-sm text-muted-foreground">
          Manage plugins in{" "}
          <Link href="/settings/plugins" className="text-primary hover:underline">Settings → Plugins</Link>.
        </p>
      </section>

      <section id="plugins" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Built-in workloads</h2>
        <Prose text={d.pluginsIntro} />
        <ProseTable head={d.pluginsHead} rows={d.plugins} />
        <Prose text={d.pluginsOutro} />
      </section>

      <section id="enabling" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Turning on an optional plugin</h2>
        <Prose text={d.enablingIntro} />
        <ProseTable head={d.enablingHead} rows={d.enabling} />
        <Prose text={d.enablingInstaller} />
        <Prose text={d.enablingNote} />
      </section>

      <section id="reference-files" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Reference files for agents</h2>
        <Prose text={d.referenceFilesIntro} />
        <ProseList items={d.referenceFilesHow} />
      </section>

      <section id="capabilities" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Worker capabilities &amp; readiness</h2>
        <Prose text={d.capabilitiesIntro} />
        <ProseTable head={d.capabilitiesHead} rows={d.capabilitiesStates} />
        <Prose text={d.capabilitiesOutro} />
      </section>

      <section id="teams" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Teams per workload</h2>
        <Prose text={d.teamsIntro} />
        <Prose text={d.teamsNote} className="text-xs text-muted-foreground" />
      </section>

      <section id="troubleshooting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Troubleshooting</h2>
        <ProseList items={d.troubleshooting} />
      </section>
    </div>
  );
}

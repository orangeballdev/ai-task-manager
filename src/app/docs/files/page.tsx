import Link from "next/link";
import { Prose, ProseList, ProseTable } from "@/components/docs/Prose";
import { FILES_DOC as d } from "@/lib/docs-content/files";

export const metadata = { title: "Files — Docs" };

// All text comes from src/lib/docs-content/files.ts, which also feeds the MCP get_docs
// tool — edit it there, not here.

export default function FilesDocsPage() {
  return (
    <div className="flex flex-col gap-14 pb-24">
      <section id="overview" className="scroll-mt-6 flex flex-col gap-4">
        <h1 className="text-3xl font-bold">{d.title}</h1>
        <Prose text={d.intro} className="text-muted-foreground max-w-2xl" />
        <p className="text-sm text-muted-foreground">
          Open{" "}
          <Link href="/files" className="text-primary hover:underline">Files</Link>.
        </p>
      </section>

      <section id="layout" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">What&apos;s in Files</h2>
        <Prose text={d.layoutIntro} />
        <ProseTable head={d.layoutHead} rows={d.layout} />
        <Prose text={d.layoutNote} />
      </section>

      <section id="outputs" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Task outputs and versions</h2>
        <Prose text={d.outputsIntro} />
        <ProseList items={d.outputsPoints} />
      </section>

      <section id="managing" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Selecting, moving and searching</h2>
        <Prose text={d.managingIntro} />
        <ProseList items={d.managing} />
      </section>

      <section id="viewing" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Viewing files</h2>
        <Prose text={d.viewingIntro} />
        <ProseList items={d.viewing} />
        <Prose text={d.viewingMcp} />
      </section>

      <section id="cleanup" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Cleaning up</h2>
        <Prose text={d.cleanupIntro} />
        <ProseTable head={d.cleanupHead} rows={d.cleanup} />
        <Prose text={d.cleanupProtect} />
        <Prose text={d.cleanupTools} />
      </section>

      <section id="troubleshooting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Troubleshooting</h2>
        <ProseList items={d.troubleshooting} />
      </section>
    </div>
  );
}

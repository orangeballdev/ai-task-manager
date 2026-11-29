import Link from "next/link";
import { Prose, ProseList, ProseTable } from "@/components/docs/Prose";
import { STORAGE_DOC as d } from "@/lib/docs-content/storage";

export const metadata = { title: "Storage connections — Docs" };

// All text comes from src/lib/docs-content/storage.ts, which also feeds the MCP get_docs
// tool — edit it there, not here.

export default function StorageDocsPage() {
  return (
    <div className="flex flex-col gap-14 pb-24">
      <section id="overview" className="scroll-mt-6 flex flex-col gap-4">
        <h1 className="text-3xl font-bold">{d.title}</h1>
        <Prose text={d.intro} className="text-muted-foreground max-w-2xl" />
        <p className="text-sm text-muted-foreground">
          Manage connections in{" "}
          <Link href="/settings/storage" className="text-primary hover:underline">Settings → Storage</Link>.
        </p>
      </section>

      <section id="connecting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Connecting a bucket</h2>
        <Prose text={d.connectingIntro} />
        <ProseList items={d.connectingSteps} />
        <Prose text={d.connectingTest} />
        <Prose text={d.connectingDisable} />
      </section>

      <section id="using" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Using storage on a task</h2>
        <Prose text={d.usingIntro} />
        <Prose text={d.usingStaging} />
        <Prose text={d.usingOutput} />
        <Prose text={d.usingResume} />
      </section>

      <section id="prefixes" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Prefixes and placeholders</h2>
        <Prose text={d.prefixesIntro} />
        <ProseTable head={d.prefixesHead} rows={d.prefixes} />
        <Prose text={d.prefixesDefault} />
      </section>

      <section id="security" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Security</h2>
        <Prose text={d.securityIntro} />
        <ProseList items={d.securityPoints} />
      </section>

      <section id="troubleshooting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Troubleshooting</h2>
        <ProseList items={d.troubleshooting} />
      </section>
    </div>
  );
}

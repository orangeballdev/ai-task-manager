import Link from "next/link";
import { notFound } from "next/navigation";
import { CodeBlock } from "@/components/docs/CodeBlock";
import { Prose, ProseList, ProseTable } from "@/components/docs/Prose";
import { VIDEO_WORKFLOW_DOC as d } from "@/lib/docs-content/video-workflow";
import { prisma } from "@/lib/db";
import { getEnabledPlugins } from "@/lib/workload-settings";

export const metadata = { title: "Video workflow — Docs" };
export const dynamic = "force-dynamic";

// All text comes from src/lib/docs-content/video-workflow.ts, which also feeds the MCP
// get_docs tool — edit it there, not here. Only shown while the Video plugin is enabled.

export default async function VideoWorkflowDocsPage() {
  const enabled = await getEnabledPlugins(prisma);
  if (!enabled.video) notFound();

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

      <section id="enabling" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Turning it on</h2>
        <Prose text={d.enablingIntro} />
      </section>

      <section id="creating" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Creating a video task</h2>
        <Prose text={d.creatingIntro} />
        <ProseList items={d.creatingSteps} />
        <Prose text={d.creatingNote} />
      </section>

      <section id="manifest" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">The deliverables manifest</h2>
        <Prose text={d.manifestIntro} />
        <CodeBlock code={d.manifestExample} />
        <ProseTable head={d.manifestFieldsHead} rows={d.manifestFields} />
      </section>

      <section id="review" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Reviewing deliverables</h2>
        <Prose text={d.reviewIntro} />
        <Prose text={d.reviewApprove} />
        <Prose text={d.reviewChanges} />
      </section>

      <section id="team" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">The starter team</h2>
        <Prose text={d.teamIntro} />
        <Prose text={d.teamNote} className="text-xs text-muted-foreground" />
      </section>
    </div>
  );
}

import Link from "next/link";
import { notFound } from "next/navigation";
import { Prose, ProseList } from "@/components/docs/Prose";
import { DESIGN_WORKFLOW_DOC as d } from "@/lib/docs-content/design-workflow";
import { prisma } from "@/lib/db";
import { getEnabledPlugins } from "@/lib/workload-settings";

export const metadata = { title: "Design workflow — Docs" };
export const dynamic = "force-dynamic";

// All text comes from src/lib/docs-content/design-workflow.ts, which also feeds the MCP
// get_docs tool — edit it there, not here. Only shown while the Design plugin is enabled.

export default async function DesignWorkflowDocsPage() {
  const enabled = await getEnabledPlugins(prisma);
  if (!enabled.design) notFound();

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

      <section id="creating" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Creating a design task</h2>
        <Prose text={d.creatingIntro} />
        <ProseList items={d.creatingSteps} />
        <Prose text={d.creatingOutput} />
      </section>

      <section id="review" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Reviewing the mockups</h2>
        <Prose text={d.reviewIntro} />
        <Prose text={d.reviewTeam} />
      </section>

      <section id="implement" className="scroll-mt-6 flex flex-col gap-4">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Implement this design</h2>
        <Prose text={d.implementIntro} />
        <ProseList items={d.implementContents} />
        <Prose text={d.implementNote} />
      </section>

      <section id="team" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">The starter team</h2>
        <Prose text={d.teamIntro} />
        <Prose text={d.teamNote} className="text-xs text-muted-foreground" />
      </section>
    </div>
  );
}

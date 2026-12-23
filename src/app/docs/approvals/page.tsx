import Link from "next/link";
import { Prose, ProseList, ProseTable } from "@/components/docs/Prose";
import { APPROVALS_DOC as d } from "@/lib/docs-content/approvals";

export const metadata = { title: "Approval rules — Docs" };

// All text comes from src/lib/docs-content/approvals.ts, which also feeds the MCP get_docs
// tool — edit it there, not here.

export default function ApprovalsDocsPage() {
  return (
    <div className="flex flex-col gap-14 pb-24">
      <section id="overview" className="scroll-mt-6 flex flex-col gap-4">
        <h1 className="text-3xl font-bold">{d.title}</h1>
        <Prose text={d.intro} className="text-muted-foreground" />
        <p className="text-sm text-muted-foreground">
          Manage global rules in{" "}
          <Link href="/settings/approvals" className="text-primary hover:underline">Settings → Rules &amp; Permissions</Link>.
        </p>
      </section>

      <section id="actions" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">What rules cover</h2>
        <Prose text={d.actionsIntro} />
        <ProseTable head={d.actionsHead} rows={d.actionsRows} />
      </section>

      <section id="scopes" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Where rules live</h2>
        <Prose text={d.scopesIntro} />
        <ProseList items={d.scopes} />
        <Prose text={d.precedence} />
      </section>

      <section id="deciding" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Deciding</h2>
        <Prose text={d.decidingIntro} />
        <ProseList items={d.deciding} />
        <Prose text={d.decidingAfter} />
      </section>

      <section id="agent" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">What the agent sees</h2>
        <Prose text={d.agentIntro} />
        <Prose text={d.agentNote} />
        <Prose text={d.chatNote} />
      </section>

      <section id="flagged" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Flagged runs</h2>
        <Prose text={d.flaggedIntro} />
        <ProseList items={d.flagged} />
        <Prose text={d.flaggedAfter} />
      </section>

      <section id="audit" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">Audit log</h2>
        <Prose text={d.auditIntro} />
      </section>

      <section id="api" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className="text-2xl font-semibold border-b border-border pb-3">API and MCP</h2>
        <Prose text={d.apiIntro} />
        <ProseTable head={d.apiHead} rows={d.apiRows} />
      </section>
    </div>
  );
}

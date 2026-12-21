"use client";
// Settings → Rules & Permissions: the global approval rules (src/lib/approval-rules.ts) and the
// log of every request they raised and how it was decided. Repository and agent rules are on the
// Rules & Permissions tabs of the Repositories page and each agent's page.
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ApprovalRulesPanel } from "@/components/approvals/ApprovalRulesPanel";
import { ApprovalDecisionsLog } from "@/components/approvals/ApprovalDecisionsLog";

export default function ApprovalsSettingsPage() {
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle id="global-approval-rules">Global approval rules</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <ApprovalRulesPanel scope="global" />
          <p className="text-xs text-muted-foreground">
            Rules for one repository live on its <Link href="/repositories" className="underline">Repositories</Link> panel, and rules
            for one agent on its page (<Link href="/agents" className="underline">Agents</Link>) — both under Rules &amp; Permissions.
            When a rule stops a task, it waits as <em>Needs you</em> with an item in your Inbox saying what will happen and why. Approve
            and it carries on; reject and it goes back to the agent with your reason. The same rules and decisions are available over
            the REST API and MCP (<Link href="/docs/approvals" className="underline">guide</Link>).
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle id="approval-decisions">Approval decisions</CardTitle>
        </CardHeader>
        <CardContent>
          <ApprovalDecisionsLog title="Every request and decision" limit={200} />
        </CardContent>
      </Card>
    </>
  );
}

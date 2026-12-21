import Link from "next/link";
import { Prose, ProseList, ProseTable } from "@/components/docs/Prose";
import { CodeBlock } from "@/components/docs/CodeBlock";
import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";
import { CONNECTORS_DOC as d, VAULT_DOC_TITLE } from "@/lib/docs-content/connectors";

export const metadata = { title: CONNECTORS_ENABLED ? "Connectors — Docs" : "Vault — Docs" };

// All text comes from src/lib/docs-content/connectors.ts, which also feeds the MCP get_docs
// tool — edit it there, not here.

const H2 = "text-2xl font-semibold border-b border-border pb-3";

function VaultDocs() {
  return (
    <div className="flex flex-col gap-14 pb-24">
      <section id="overview" className="scroll-mt-6 flex flex-col gap-4">
        <h1 className="text-3xl font-bold">{VAULT_DOC_TITLE}</h1>
        <Prose text={d.vaultIntro} className="text-muted-foreground max-w-2xl" />
        <p className="text-sm text-muted-foreground">
          Manage secrets in{" "}
          <Link href="/settings/connectors" className="text-primary hover:underline">Settings → Vault</Link>.
        </p>
      </section>
      <section id="vault" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>How it works</h2>
        <ProseList items={d.vaultPoints} />
      </section>
      <section id="troubleshooting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Troubleshooting</h2>
        <ProseList items={d.troubleshooting.slice(0, 1)} />
      </section>
    </div>
  );
}

export default function ConnectorsDocsPage() {
  if (!CONNECTORS_ENABLED) return <VaultDocs />;
  return (
    <div className="flex flex-col gap-14 pb-24">
      <section id="overview" className="scroll-mt-6 flex flex-col gap-4">
        <h1 className="text-3xl font-bold">{d.title}</h1>
        <Prose text={d.intro} className="text-muted-foreground max-w-2xl" />
        <p className="text-sm text-muted-foreground">
          Manage them in{" "}
          <Link href="/settings/connectors" className="text-primary hover:underline">Settings → Connectors</Link>.
        </p>
      </section>

      <section id="setup" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Setting up the OAuth apps</h2>
        <Prose text={d.setupIntro} />
        <ProseTable head={d.envHead} rows={d.envRows} />
        <Prose text={d.redirect} />
        <Prose text="**Google** (Calendar, Gmail, Drive):" />
        <ProseList items={d.googleSteps} />
        <Prose text="**Notion**:" />
        <ProseList items={d.notionSteps} />
      </section>

      <section id="connecting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Connecting an account</h2>
        <Prose text={d.connectingIntro} />
        <ProseList items={d.connectingPoints} />
        <Prose text={d.connectingOwner} />
      </section>

      <section id="write" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Write access</h2>
        <Prose text={d.writeIntro} />
        <ProseTable head={d.writeHead} rows={d.writeRows} />
      </section>

      <section id="using" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Using connectors on a task</h2>
        <Prose text={d.usingIntro} />
        <ProseList items={d.usingPoints} />
        <Prose text={d.usingProviders} />
      </section>

      <section id="tools" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Tools</h2>
        <Prose text={d.toolsIntro} />
        <ProseTable head={d.toolsHead} rows={d.toolsRows} />
        <Prose text={d.limits} />
      </section>

      <section id="example" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Example: a weekly report</h2>
        <Prose text={d.exampleIntro} />
        <CodeBlock code={d.exampleCode} />
        <Prose text={d.exampleNote} />
      </section>

      <section id="security" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Security and audit</h2>
        <Prose text={d.securityIntro} />
        <ProseList items={d.securityPoints} />
      </section>

      <section id="vault" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Vault: secrets for services without a connector</h2>
        <Prose text={d.vaultIntro} />
        <ProseList items={d.vaultPoints} />
      </section>

      <section id="troubleshooting" className="scroll-mt-6 flex flex-col gap-3">
        <h2 className={H2}>Troubleshooting</h2>
        <ProseList items={d.troubleshooting} />
      </section>
    </div>
  );
}

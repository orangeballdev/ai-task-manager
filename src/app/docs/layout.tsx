import { DocsSidebar } from "@/components/docs/DocsSidebar";
import { DocsSearch } from "@/components/docs/DocsSearch";
import { docsSearchIndex } from "@/lib/docs-content";
import { MCP_PROMPTS, MCP_TOOLS } from "@/lib/mcp/tools";
import { docsNavFor } from "@/lib/docs-nav";
import { prisma } from "@/lib/db";
import { getEnabledPlugins } from "@/lib/workload-settings";

// Which plugin docs are listed depends on Settings → Plugins, so this can't be static.
export const dynamic = "force-dynamic";

// The search index is the same markdown the MCP get_docs tool serves, built once per render on
// the server and searched client-side. The origin only appears in URLs inside code samples.
const SEARCH_ORIGIN = "https://your-app.example.com";

export default async function DocsLayout({ children }: { children: React.ReactNode }) {
  // Docs for a disabled workload plugin (video/design workflow) are hidden from the
  // sidebar and the search box, like everywhere else the plugin would show up.
  const enabled = await getEnabledPlugins(prisma);
  const searchIndex = docsSearchIndex(SEARCH_ORIGIN, { tools: MCP_TOOLS, prompts: MCP_PROMPTS }, enabled);

  return (
    <div className="max-w-7xl mx-auto flex flex-col md:flex-row gap-8">
      <aside className="md:w-56 shrink-0 md:sticky md:top-6 md:self-start flex flex-col gap-4">
        <DocsSearch index={searchIndex} />
        <DocsSidebar nav={docsNavFor(enabled)} />
      </aside>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

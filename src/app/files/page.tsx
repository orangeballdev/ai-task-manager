import { FolderBrowser } from "@/components/FolderBrowser";
import { FolderOpen } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function FilesPage({ searchParams }: { searchParams: Promise<{ folder?: string; library?: string }> }) {
  const { folder, library } = await searchParams;
  return (
    <div className="max-w-7xl mx-auto">
      <div className="mb-6 flex items-center gap-3">
        <FolderOpen className="size-6 text-amber-400 shrink-0" />
        <div>
          <h1 className="text-2xl font-bold leading-tight">Files</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Your uploads, every task&apos;s output under Task outputs, and the tools downloaded for agents under Agent tools.
          </p>
        </div>
      </div>
      <FolderBrowser initialFolderId={folder ?? null} initialShowLibrary={library === "1"} />
    </div>
  );
}

import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { FileBrowser } from "@/components/FileBrowser";
import { BackLink } from "@/components/BackLink";

export const dynamic = "force-dynamic";

export default async function TaskFilesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ path?: string | string[]; file?: string | string[] }>;
}) {
  const { id } = await params;
  const { path: rawPath, file: rawFile } = await searchParams;
  // Directory to open first (e.g. "output" from a team approval card); the API refuses anything outside the workspace.
  const initialPath = typeof rawPath === "string" ? rawPath.replace(/^\/+|\/+$/g, "") : "";
  // A file to open directly (`?file=output/video.mp4`), e.g. from an approval card's file list.
  const initialFile = typeof rawFile === "string" && rawFile.replace(/^\/+/, "") ? rawFile.replace(/^\/+/, "") : undefined;

  const task = await prisma.task.findUnique({
    where: { id },
    select: { id: true, title: true, isRecurringTemplate: true },
  });

  if (!task || task.isRecurringTemplate) notFound();

  return (
    <div className="w-full">
      <div className="mb-6">
        <BackLink href={`/tasks/${id}`} label={`← ${task.title}`} />
      </div>
      <FileBrowser taskId={id} taskTitle={task.title} initialPath={initialPath} initialFile={initialFile} />
    </div>
  );
}

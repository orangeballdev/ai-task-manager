import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { resolveHomePage } from "@/lib/tasks-home";

export const dynamic = "force-dynamic";

export default async function RootPage() {
  const rows = await prisma.setting.findMany({ where: { key: { in: ["home_page", "task_board_enabled"] } } });
  const settings = new Map<string, string>(rows.map((r: { key: string; value: string }) => [r.key, r.value]));
  redirect(resolveHomePage(settings.get("home_page"), settings.get("task_board_enabled") !== "false"));
}

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { AGENT_PACKAGES_SETTING, parseDesiredPackages } from "@/lib/agent-packages";

// DELETE /api/agent-tools/packages/[id] — stop wanting an approved package/file; each worker
// uninstalls it on its next poll. A later task that needs it can ask for it again.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } });
  const desired = parseDesiredPackages(row?.value);
  if (!desired[id]) return NextResponse.json({ ok: true, alreadyRemoved: true });
  delete desired[id];
  const value = JSON.stringify(desired);
  await prisma.setting.upsert({ where: { key: AGENT_PACKAGES_SETTING }, create: { key: AGENT_PACKAGES_SETTING, value }, update: { value } });
  return NextResponse.json({ ok: true });
}

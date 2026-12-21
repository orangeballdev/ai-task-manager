import { NextResponse } from "next/server";
import { dismissRepoRuleConversionNotice, ensureRepoSettingsRemoved, getRepoRuleConversionNotice } from "@/lib/repo-settings-removal-runtime";

// The one-time notice on Settings → Rules & Permissions saying how the old repository-scoped
// approval rules were converted (src/lib/repo-settings-removal-runtime.ts).
// GET → { notice: { convertedAt, lines } | null }; DELETE dismisses it.
export async function GET() {
  await ensureRepoSettingsRemoved().catch(() => {});
  return NextResponse.json({ notice: await getRepoRuleConversionNotice() });
}

export async function DELETE() {
  await dismissRepoRuleConversionNotice();
  return NextResponse.json({ ok: true });
}

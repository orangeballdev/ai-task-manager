import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { findFreeableClones, removeClones, sizeOfClones } from "@/lib/workspace-cleanup-store";

// Finished tasks' repository clones (Settings → Data → Disk space).
// GET: what can be freed right now. POST: free it.
export async function GET() {
  const { freeable, kept } = await findFreeableClones(prisma, null);
  return NextResponse.json({ clones: freeable.length, bytes: await sizeOfClones(freeable), kept });
}

export async function POST() {
  const { freeable, kept } = await findFreeableClones(prisma, null);
  return NextResponse.json({ removed: await removeClones(prisma, freeable), kept });
}

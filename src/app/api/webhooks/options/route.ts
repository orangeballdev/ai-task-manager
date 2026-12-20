import { NextResponse } from "next/server";
import { webhookActionOptions } from "@/lib/webhook-service";

// The Webhooks page's guardrail choices for assistant mode: every write tool the assistant
// has, the default allowlist and which ones are destructive.
export async function GET() {
  return NextResponse.json(webhookActionOptions());
}

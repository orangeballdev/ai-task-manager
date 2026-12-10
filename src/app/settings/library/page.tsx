import { redirect } from "next/navigation";

// The Library was merged into Files → Agent tools; keep old links working.
export default function LibrarySettingsRedirect() {
  redirect("/files?folder=agent-tools");
}

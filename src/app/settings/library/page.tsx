import { redirect } from "next/navigation";

// The Library is managed from Files → Agent tools now; keep old links working.
export default function LibrarySettingsRedirect() {
  redirect("/files?folder=agent-tools&library=1");
}

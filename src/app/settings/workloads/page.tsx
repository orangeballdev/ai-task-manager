import { redirect } from "next/navigation";

// Old address of Settings → Plugins; kept so bookmarks and older docs links still work.
export default function WorkloadsSettingsRedirect() {
  redirect("/settings/plugins");
}

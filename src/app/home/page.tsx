// The old Home page (prompt + Recent) is gone: the home page is the assistant chat. Kept as a
// redirect for bookmarks and a saved home_page of "/home".
import { redirect } from "next/navigation";

export default function OldHomePage() {
  redirect("/");
}

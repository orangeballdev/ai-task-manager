import type { Metadata } from "next";
import { NotFoundState } from "@/components/NotFoundState";

// Any unknown route (and any notFound() without a closer boundary). Rendered inside the
// root layout, so the header and navigation stay visible.
export const metadata: Metadata = { title: "Page not found · AI Task Manager" };

export default function NotFound() {
  return <NotFoundState kind="page" />;
}

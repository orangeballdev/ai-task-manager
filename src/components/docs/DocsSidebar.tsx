"use client";
// Docs navigation: a sidebar on wide screens, one grouped <select> on phones (like SettingsNav),
// so the page itself is at the top instead of under the whole list of links.
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { DOCS_NAV, type DocsNavSection } from "@/lib/docs-nav";

const hrefOf = (item: { href: string; anchor?: string }) => (item.anchor ? `${item.href}#${item.anchor}` : item.href);

export function DocsSidebar({ nav = DOCS_NAV }: { nav?: DocsNavSection[] }) {
  const pathname = usePathname();
  const router = useRouter();
  const items = nav.flatMap((section) => section.items);
  const current = items.find((i) => i.href === pathname && !i.anchor) ?? items.find((i) => i.href === pathname);

  return (
    <>
      <div className="md:hidden">
        <label htmlFor="docs-page" className="sr-only">Docs page</label>
        <select
          id="docs-page"
          value={current ? hrefOf(current) : ""}
          onChange={(e) => router.push(e.target.value)}
          className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm"
        >
          {!current && <option value="">Choose a page…</option>}
          {nav.map((section) => (
            <optgroup key={section.title} label={section.title}>
              {section.items.map((item) => (
                <option key={hrefOf(item)} value={hrefOf(item)}>{item.title}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      <nav aria-label="Docs" className="hidden md:flex flex-col gap-6 text-sm">
        {nav.map((section) => (
          <div key={section.title} className="flex flex-col gap-1">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground px-2 mb-1">
              {section.title}
            </span>
            {section.items.map((item) => {
              const href = hrefOf(item);
              const active = pathname === item.href;
              return (
                <Link
                  key={href}
                  href={href}
                  className={`px-2 py-1.5 rounded-md transition-colors ${
                    active ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                  }`}
                >
                  {item.title}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
    </>
  );
}

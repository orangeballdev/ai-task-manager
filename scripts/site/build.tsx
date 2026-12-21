/* eslint-disable @next/next/no-img-element -- static HTML generator, not a Next.js page */
// Builds the public website (marketing page + docs) into site/dist as plain static HTML,
// ready for GitHub Pages (.github/workflows/pages.yml) or any static host.
//
//   npm run site:build      # writes site/dist
//   npm run site:preview    # builds, then serves it locally
//
// Sources:
//   site/content/docs/*.md        hand-written guides (front matter: title, description)
//   src/lib/docs-content/*        the in-app /docs reference pages (REST API, API proxy, MCP),
//                                 rendered here too so the two never drift apart
//   CHANGELOG.md                  customer-facing changes → changelog/ ("What's new", paginated:
//                                 changelog/page/N/), the
//                                 homepage's latest entries, changelog.xml (Atom) and changelog.md
//   site/public/                  copied as-is (styles, screenshots from `npm run demo:screenshots`);
//                                 each screenshot also gets a lossless .webp copy
//
// Alongside the HTML it writes sitemap.xml, robots.txt, llms.txt / llms-full.txt and a
// markdown copy of every docs page (docs/<slug>.md) for LLM tools; see seo.ts.
//
// Every link is written relative to the page, so the site works under a project path
// (orangeballdev.github.io/ai-task-manager/) as well as at a domain root. In markdown,
// write site links as root paths (`/docs/teams`, `/screenshots/board.png`); they're rewritten.
import { build as esbuild } from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Home, INSTALL_SNIPPET } from "./home";
import { Picture, prepareImages } from "./images";
import { Layout } from "./layout";
import { absoluteUrl, changelogFeed, docJsonLd, llmsTxt, robotsTxt, sitemapXml } from "./seo";
import { GITHUB_URL, IMAGE, PRODUCT_NAME, SITE_ANALYTICS, SITE_DESCRIPTION } from "./site-config";
import { PUBLIC_SITE_URL } from "../../src/lib/public-site";
import {
  changelogEntryPath,
  changelogPagePath,
  changelogPlainText,
  formatChangelogDate,
  paginateChangelog,
  parseChangelog,
  type ChangelogEntry,
} from "../../src/lib/changelog";

const ROOT = path.resolve(__dirname, "../..");
const SITE = path.join(ROOT, "site");
const DIST = path.join(SITE, "dist");
/** The address the generated reference docs use in examples: a default local install. */
const EXAMPLE_ORIGIN = "http://localhost:3000";

interface DocPage {
  slug: string; // "" for the docs index
  title: string;
  description: string;
  markdown: string;
  group: "Guides" | "Reference";
}

// ---------- docs sources ----------

function readGuide(file: string): { title: string; description: string; body: string } {
  const raw = fs.readFileSync(path.join(SITE, "content/docs", file), "utf8");
  const m = raw.match(/^---\n([\s\S]*?)\n---\n/);
  const meta: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { title: meta.title ?? file, description: meta.description ?? "", body: m ? raw.slice(m[0].length) : raw };
}

/** Rewrites a reference topic's deployment-specific bits for a public page. */
function publicReference(markdown: string): string {
  return (
    markdown
      // Links to other docs pages → this site's pages.
      .replace(new RegExp(`\\]\\(${EXAMPLE_ORIGIN}/docs/?([^)\\s]*)\\)`, "g"), (_m, rest: string) => `](/docs/${rest || ""})`)
      // Links into the app (Settings → API, …) have nowhere to go on a public site: keep the label.
      .replace(new RegExp(`\\[([^\\]]+)\\]\\(${EXAMPLE_ORIGIN}/[^)\\s]*\\)`, "g"), "**$1**")
      .replace(/The URLs already point at this deployment\./g, `Swap \`${EXAMPLE_ORIGIN}\` for your own deployment's address.`)
  );
}

async function referencePages(): Promise<DocPage[]> {
  // tools.ts pulls in the Prisma client, which opens DATABASE_URL on import. Point it at a
  // throwaway file: the docs need the tool definitions, not the data.
  process.env.DATABASE_URL = `file:${path.join(fs.mkdtempSync(path.join(os.tmpdir(), "site-build-")), "unused.db")}`;
  const { DOCS_TOPICS, renderDocsTopic } = await import("../../src/lib/docs-content/index");
  const { MCP_TOOLS, MCP_PROMPTS } = await import("../../src/lib/mcp/tools");
  const titles: Record<string, string> = { "llm-gateway": "API proxy reference", api: "REST API", mcp: "MCP server" };
  // Workload/storage topics read as how-to guides rather than API reference, so the site lists
  // them with the hand-written guides (the in-app /docs shows the same text).
  const guideTopics = new Set(["workloads", "storage", "connectors", "approvals", "files", "design-workflow", "video-workflow"]);
  return DOCS_TOPICS.map((t) => {
    const r = renderDocsTopic(t.id, EXAMPLE_ORIGIN, { tools: MCP_TOOLS, prompts: MCP_PROMPTS })!;
    const group = guideTopics.has(t.id) ? ("Guides" as const) : ("Reference" as const);
    return { slug: t.id, title: titles[t.id] ?? t.title, description: t.summary, markdown: publicReference(r.markdown), group };
  });
}

// ---------- rendering helpers ----------

/** "../" repeated for a page written at `outPath` (relative to dist). */
function prefixFor(outPath: string): string {
  return "../".repeat(outPath.split("/").length - 1);
}

/** Root-relative site link → page-relative link. Leaves external links and anchors alone. */
function relLink(href: string, prefix: string): string {
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  const [p, hash] = href.split("#");
  const clean = p.replace(/^\/+/, "");
  const isFile = /\.[a-z0-9]+$/i.test(clean);
  const target = clean === "" ? "./" : isFile || clean.endsWith("/") ? clean : `${clean}/`;
  const out = target === "./" ? prefix || "./" : prefix + target;
  return hash !== undefined ? `${out}#${hash}` : out;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "props" in node) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

function MarkdownBody({ markdown, prefix }: { markdown: string; prefix: string }) {
  const heading = (Tag: "h2" | "h3") =>
    function H({ children }: { children?: ReactNode }) {
      const id = slugify(textOf(children));
      return (
        <Tag id={id}>
          <a className="anchor" href={`#${id}`} aria-hidden="true">#</a>
          {children}
        </Tag>
      );
    };
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        h2: heading("h2"),
        h3: heading("h3"),
        a: ({ href, children }) => {
          const external = href?.startsWith("http");
          return (
            <a href={relLink(href ?? "", prefix)} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
              {children}
            </a>
          );
        },
        img: ({ src, alt }) => {
          const raw = String(src ?? "");
          const url = relLink(raw, prefix);
          return (
            <a className="shot" href={url} target="_blank" rel="noopener noreferrer">
              {raw.startsWith("/") ? <Picture rootPath={raw} prefix={prefix} alt={alt ?? ""} /> : <img src={url} alt={alt ?? ""} loading="lazy" />}
            </a>
          );
        },
        table: ({ children }) => (
          <div className="table-wrap">
            <table>{children}</table>
          </div>
        ),
      }}
    >
      {markdown}
    </Markdown>
  );
}

function DocsPageView({ page, pages, prefix }: { page: DocPage; pages: DocPage[]; prefix: string }) {
  const toc = [...page.markdown.matchAll(/^## (.+)$/gm)].map((m) => ({ text: m[1].replace(/`/g, ""), id: slugify(m[1]) }));
  const groups = ["Guides", "Reference"] as const;
  return (
    <div className="docs">
      <button className="docs-toggle" type="button">Menu</button>
      <aside className="docs-nav">
        {groups.map((g) => (
          <div key={g}>
            <p className="docs-nav-group">{g}</p>
            {pages
              .filter((p) => p.group === g)
              .map((p) => (
                <a key={p.slug} href={relLink(`/docs/${p.slug}`, prefix)} className={p.slug === page.slug ? "current" : undefined}>
                  {p.title}
                </a>
              ))}
          </div>
        ))}
      </aside>
      <main className="docs-main prose">
        <MarkdownBody markdown={page.markdown} prefix={prefix} />
      </main>
      {toc.length > 1 && (
        <aside className="docs-toc">
          <p className="docs-nav-group">On this page</p>
          {toc.map((h) => (
            <a key={h.id} href={`#${h.id}`}>{h.text}</a>
          ))}
        </aside>
      )}
    </div>
  );
}

function ChangelogPager({ page, pageCount, prefix }: { page: number; pageCount: number; prefix: string }) {
  if (pageCount <= 1) return null;
  const href = (n: number) => `${prefix}${changelogPagePath(n)}`;
  return (
    <nav className="changelog-pager" aria-label="What's new pages">
      {page > 1 ? (
        <a className="changelog-pager-step" href={href(page - 1)} rel="prev">← Newer</a>
      ) : (
        <span className="changelog-pager-step" aria-hidden="true">← Newer</span>
      )}
      <span className="changelog-pager-pages">
        {Array.from({ length: pageCount }, (_, i) => i + 1).map((n) =>
          n === page ? (
            <span key={n} className="current" aria-current="page">{n}</span>
          ) : (
            <a key={n} href={href(n)} aria-label={`Page ${n}`}>{n}</a>
          ),
        )}
      </span>
      {page < pageCount ? (
        <a className="changelog-pager-step" href={href(page + 1)} rel="next">Older →</a>
      ) : (
        <span className="changelog-pager-step" aria-hidden="true">Older →</span>
      )}
    </nav>
  );
}

/**
 * Entry links are written as `changelog/#<id>` (homepage, feed, older bookmarks), but entries
 * move to later pages as new ones are added. If the hash names an entry that isn't on this
 * page, jump to the page that has it.
 */
function changelogHashRedirect(paths: Record<string, string>, prefix: string): string {
  return `(function(){var p=${JSON.stringify(paths).replace(/</g, "\\u003c")};var id=decodeURIComponent(location.hash.slice(1));if(id&&p[id]&&!document.getElementById(id))location.replace(${JSON.stringify(prefix)}+p[id]+location.hash);})();`;
}

function ChangelogPageView({
  entries,
  page,
  pageCount,
  entryPaths,
  prefix,
}: {
  entries: ChangelogEntry[];
  page: number;
  pageCount: number;
  /** Entry id → root-relative path of the page holding it. */
  entryPaths: Record<string, string>;
  prefix: string;
}) {
  return (
    <main className="changelog prose">
      <h1>What&apos;s new{page > 1 && <span className="changelog-page-label"> · Page {page} of {pageCount}</span>}</h1>
      <p className="changelog-lede">
        New features and improvements in {PRODUCT_NAME}, newest first. Update with <code>docker compose pull &amp;&amp; docker compose up -d --remove-orphans</code>, or
        follow along in a feed reader with <a href={`${prefix}changelog.xml`}>changelog.xml</a>.
      </p>
      {entries.map((e) => (
        <article key={e.id} id={e.id} className="changelog-entry">
          <a className="changelog-date" href={`#${e.id}`}>
            <time dateTime={e.date}>{formatChangelogDate(e.date)}</time>
          </a>
          <div className="changelog-body">
            <h2>{e.title}</h2>
            <MarkdownBody markdown={e.body} prefix={prefix} />
          </div>
        </article>
      ))}
      <ChangelogPager page={page} pageCount={pageCount} prefix={prefix} />
      {pageCount > 1 && <script dangerouslySetInnerHTML={{ __html: changelogHashRedirect(entryPaths, prefix) }} />}
    </main>
  );
}

/** CHANGELOG.md as markdown for LLM tools: the entries only, without the file's authoring notes. */
function changelogMarkdown(entries: ChangelogEntry[]): string {
  return [`# ${PRODUCT_NAME}: what's new`, ...entries.map((e) => `## ${e.date} · ${e.title}\n\n${e.body}`)].join("\n\n");
}

// ---------- build ----------

/**
 * Bundles the ObiStack analytics SDK into analytics/analytics.js. An ES-module build with
 * code splitting, so the session-replay recorder (~220 KB, a dynamic import in the SDK)
 * stays a separate chunk fetched only when recording starts. Returns false when analytics is off.
 */
async function buildAnalytics(): Promise<boolean> {
  if (!SITE_ANALYTICS.key) return false;
  await esbuild({
    entryPoints: [path.join(__dirname, "analytics-entry.ts")],
    outdir: path.join(DIST, "analytics"),
    entryNames: "analytics",
    chunkNames: "chunk-[hash]",
    bundle: true,
    splitting: true,
    minify: true,
    format: "esm",
    target: "es2020",
    define: { __SITE_ANALYTICS__: JSON.stringify(SITE_ANALYTICS) },
    logLevel: "warning",
  });
  return true;
}

/** Where a docs page lives, relative to the site root: its HTML URL and its markdown copy. */
function docPaths(slug: string): { rootPath: string; mdPath: string } {
  return slug ? { rootPath: `docs/${slug}/`, mdPath: `docs/${slug}.md` } : { rootPath: "docs/", mdPath: "docs/index.md" };
}

/** Markdown for the .md copies and llms-full.txt: root-relative site links → absolute URLs. */
function absoluteMarkdown(markdown: string): string {
  return markdown.replace(/\]\((\/[^)\s]*)\)/g, (_m, href: string) => {
    const rel = relLink(href, "");
    return `](${absoluteUrl(rel === "./" ? "" : rel)})`;
  });
}

/**
 * The docker-compose.yml the installer downloads: the repo's own compose file (which
 * already runs the published image) without its `build:` (an install has no source to
 * build). Derived rather than kept as a second copy, so the two can't drift; fails
 * loudly if the source changes shape.
 */
function releaseCompose(): string {
  const src = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8");
  const imageLine = `    image: ${IMAGE}:\${AI_TASK_MANAGER_TAG:-latest}`;
  const count = (re: RegExp) => (src.match(re) ?? []).length;
  const lines = src.split("\n");
  const plainImages = lines.filter((line) => line === imageLine).length;
  if (
    plainImages < 2 ||
    count(/^ {4}image: /gm) !== plainImages ||
    count(/^ {4}build: \.$/gm) !== 1
  ) {
    throw new Error("docker-compose.yml no longer matches what releaseCompose() expects; update it in scripts/site/build.tsx");
  }
  const body = src
    .replace(/^(#.*\n)+/, "")
    // The image is multi-arch (amd64 + arm64, see images.yml), so Docker picks the host's platform.
    .replace(/^ {4}build: \.\n/gm, "");
  return [
    `# ${PRODUCT_NAME}: run the published image with Docker Compose.`,
    `#`,
    `#   docker compose up -d          # then open http://localhost:3000`,
    `#`,
    `# Or let the installer do it: curl -fsSL ${PUBLIC_SITE_URL}/install.sh | sh`,
    `# Generated from ${GITHUB_URL}/blob/main/docker-compose.yml by scripts/site/build.tsx.`,
    `# Env: AI_TASK_MANAGER_PORT (default 3000), AI_TASK_MANAGER_TAG (default latest),`,
    `# AI_TASK_MANAGER_PLUGINS (default none; e.g. video to start with the optional`,
    `# video-editing plugin on — download its tools in Settings -> Plugins).`,
    body,
  ].join("\n");
}

function installScript(): string {
  return fs
    .readFileSync(path.join(SITE, "install.sh"), "utf8")
    .replace(/__SITE_URL__/g, PUBLIC_SITE_URL)
    .replace(/__REPO_URL__/g, `${GITHUB_URL}.git`);
}

function write(outPath: string, element: ReactNode) {
  const file = path.join(DIST, outPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "<!doctype html>" + renderToStaticMarkup(element as React.ReactElement));
}

function copyDir(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

async function main() {
  fs.rmSync(DIST, { recursive: true, force: true });
  copyDir(path.join(SITE, "public"), DIST);
  fs.copyFileSync(path.join(ROOT, "src/app/icon.svg"), path.join(DIST, "icon.svg"));
  fs.writeFileSync(path.join(DIST, ".nojekyll"), "");
  fs.writeFileSync(path.join(DIST, "docker-compose.yml"), releaseCompose());
  fs.writeFileSync(path.join(DIST, "install.sh"), installScript(), { mode: 0o755 });
  await prepareImages(DIST);
  const analytics = await buildAnalytics();

  const guide = (file: string, slug: string): DocPage => {
    const g = readGuide(file);
    return { slug, title: g.title, description: g.description, markdown: g.body, group: "Guides" };
  };
  const pages: DocPage[] = [
    guide("getting-started.md", ""),
    guide("connections.md", "connections"),
    guide("teams.md", "teams"),
    guide("slack.md", "slack"),
    guide("webhooks.md", "webhooks"),
    guide("api-proxy.md", "api-proxy"),
    ...(await referencePages()),
  ];

  const changelog = parseChangelog(fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"));

  // Fail the build on a link to a docs page or screenshot that doesn't exist.
  const slugs = new Set(pages.map((p) => p.slug));
  const checkLinks = (where: string, markdown: string) => {
    for (const m of markdown.matchAll(/\]\((\/[^)\s#]*)/g)) {
      const target = m[1];
      const ok = target.startsWith("/docs")
        ? slugs.has(target.replace(/^\/docs\/?/, "").replace(/\/$/, ""))
        : target.replace(/\/$/, "") === "/changelog" || fs.existsSync(path.join(DIST, target));
      if (!ok) throw new Error(`Broken link in ${where}: ${target}`);
    }
  };
  for (const p of pages) checkLinks(`docs/${p.slug || "index"}`, p.markdown);
  for (const e of changelog) checkLinks(`CHANGELOG.md (${e.date} · ${e.title})`, e.body);

  const whatsNew = changelog.map((e) => ({ id: e.id, date: e.date, title: e.title, summary: changelogPlainText(e.summary) }));
  write("index.html", <Home prefix="" analytics={analytics} whatsNew={whatsNew} />);

  const changelogPages = paginateChangelog(changelog);
  {
    const entryPaths = Object.fromEntries(changelog.map((e) => [e.id, changelogEntryPath(changelog, e.id).split("#")[0]]));
    changelogPages.forEach((entries, i) => {
      const page = i + 1;
      const rootPath = changelogPagePath(page);
      const out = `${rootPath}index.html`;
      const prefix = prefixFor(out);
      const pageSuffix = page > 1 ? ` · Page ${page}` : "";
      const description = `New features and improvements in ${PRODUCT_NAME}, newest first${page > 1 ? ` (page ${page} of ${changelogPages.length})` : ""}.`;
      write(
        out,
        <Layout
          title={`What's new${pageSuffix} · ${PRODUCT_NAME}`}
          description={description}
          prefix={prefix}
          path={rootPath}
          active="changelog"
          jsonLd={[]}
          markdownPath="changelog.md"
          analytics={analytics}
        >
          <ChangelogPageView entries={entries} page={page} pageCount={changelogPages.length} entryPaths={entryPaths} prefix={prefix} />
        </Layout>,
      );
    });
    fs.writeFileSync(path.join(DIST, "changelog.md"), absoluteMarkdown(changelogMarkdown(changelog)).trim() + "\n");
    fs.writeFileSync(
      path.join(DIST, "changelog.xml"),
      // Stable `changelog/#id` links (Atom ids must not change as entries move to later pages);
      // the page redirects to the entry's current page.
      changelogFeed(whatsNew.map((e) => ({ ...e, rootPath: `changelog/#${e.id}` }))),
    );
  }
  for (const page of pages) {
    const { rootPath, mdPath } = docPaths(page.slug);
    const out = `${rootPath}index.html`;
    const prefix = prefixFor(out);
    const description = page.description || SITE_DESCRIPTION;
    write(
      out,
      <Layout
        title={`${page.title} · ${PRODUCT_NAME}`}
        description={description}
        prefix={prefix}
        path={rootPath}
        active="docs"
        jsonLd={docJsonLd({ title: page.title, description, rootPath })}
        markdownPath={mdPath}
        analytics={analytics}
      >
        <DocsPageView page={page} pages={pages} prefix={prefix} />
      </Layout>,
    );
    fs.writeFileSync(path.join(DIST, mdPath), absoluteMarkdown(page.markdown).trim() + "\n");
  }

  // For search engines and LLM tools.
  fs.writeFileSync(path.join(DIST, "sitemap.xml"), sitemapXml(["", ...changelogPages.map((_, i) => changelogPagePath(i + 1)), ...pages.map((p) => docPaths(p.slug).rootPath)]));
  fs.writeFileSync(path.join(DIST, "robots.txt"), robotsTxt());
  fs.writeFileSync(
    path.join(DIST, "llms.txt"),
    llmsTxt(
      pages.map((p) => ({ title: p.title, description: p.description, mdPath: docPaths(p.slug).mdPath, group: p.group })),
      INSTALL_SNIPPET,
    ),
  );
  fs.writeFileSync(
    path.join(DIST, "llms-full.txt"),
    [
      `# ${PRODUCT_NAME}\n\n> ${SITE_DESCRIPTION}\n\nSource: ${GITHUB_URL}`,
      ...pages.map((p) => `<!-- ${absoluteUrl(docPaths(p.slug).rootPath)} -->\n\n${absoluteMarkdown(p.markdown).trim()}`),
    ].join("\n\n---\n\n") + "\n",
  );
  console.log(`Built ${pages.length + 2} pages into ${path.relative(ROOT, DIST)}/`);
  process.exit(0); // the Prisma client imported for the MCP tool list keeps the loop alive
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

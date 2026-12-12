import React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Components } from "react-markdown";
import { markdownTableComponents } from "@/components/markdown-tables";

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

/** Pulls the `language-xxx` class react-markdown puts on a fenced block's <code>. */
function codeLanguage(children: React.ReactNode): string {
  const child = React.Children.toArray(children)[0];
  if (!React.isValidElement<{ className?: string }>(child)) return "";
  const match = /language-([\w+#.-]+)/.exec(child.props.className ?? "");
  return match ? match[1] : "";
}

const components: Components = {
  h1: ({ children }) => (
    <h1 className="text-2xl font-bold mt-6 mb-3 first:mt-0 text-foreground leading-tight border-b border-border pb-2">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-xl font-semibold mt-5 mb-2 first:mt-0 text-foreground leading-tight">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="text-lg font-semibold mt-4 mb-2 first:mt-0 text-foreground leading-tight">{children}</h3>
  ),
  h4: ({ children }) => <h4 className="text-base font-semibold mt-3 mb-1.5 text-foreground">{children}</h4>,
  h5: ({ children }) => <h5 className="text-sm font-semibold mt-3 mb-1.5 text-foreground">{children}</h5>,
  h6: ({ children }) => <h6 className="text-sm font-semibold mt-3 mb-1.5 text-muted-foreground">{children}</h6>,
  // pre-line keeps single newlines as line breaks, matching how task outputs are written.
  p: ({ children }) => <p className="text-card-foreground leading-7 mb-4 last:mb-0 whitespace-pre-line">{children}</p>,
  ul: ({ children, className }) => (
    <ul className={`mb-4 space-y-1.5 ${className?.includes("contains-task-list") ? "list-none pl-1" : "list-disc pl-6"} marker:text-muted-foreground [&_ul]:mb-0 [&_ul]:mt-1.5 [&_ol]:mb-0 [&_ol]:mt-1.5`}>
      {children}
    </ul>
  ),
  ol: ({ children, start }) => (
    <ol
      start={start}
      className="mb-4 space-y-1.5 pl-6 list-decimal marker:text-muted-foreground marker:font-mono marker:text-sm [&_ul]:mb-0 [&_ul]:mt-1.5 [&_ol]:mb-0 [&_ol]:mt-1.5"
    >
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="text-card-foreground leading-7 [&>p]:mb-2">{children}</li>,
  input: ({ checked, type }) =>
    type === "checkbox" ? (
      <input type="checkbox" checked={!!checked} disabled readOnly className="mr-2 align-middle accent-primary" />
    ) : null,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="text-muted-foreground">{children}</del>,
  code: ({ children, className }) => {
    if (/language-/.test(className ?? "")) return <code className={className}>{children}</code>;
    return (
      <code className="bg-muted/60 text-foreground font-mono text-[0.85em] px-1 py-0.5 rounded border border-border/50">
        {children}
      </code>
    );
  },
  pre: ({ children }) => {
    const lang = codeLanguage(children);
    return (
      <div className="mb-4">
        {lang && (
          <div className="text-xs text-muted-foreground bg-muted/60 px-3 py-1 rounded-t-md border border-border border-b-0 font-mono">
            {lang}
          </div>
        )}
        <pre
          className={`bg-muted/40 border border-border ${lang ? "rounded-b-md rounded-tr-md" : "rounded-md"} p-3 overflow-x-auto text-sm font-mono text-foreground leading-relaxed`}
        >
          {children}
        </pre>
      </div>
    );
  },
  blockquote: ({ children }) => (
    <blockquote className="border-l-4 border-primary/40 pl-4 mb-4 text-muted-foreground italic [&_p]:text-muted-foreground [&_p]:mb-2">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="mb-4 mt-2 border-border" />,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline hover:opacity-80 transition-opacity"
    >
      {children}
    </a>
  ),
  img: ({ src, alt }) =>
    // eslint-disable-next-line @next/next/no-img-element
    typeof src === "string" ? <img src={src} alt={alt ?? ""} className="max-w-full h-auto rounded-md my-2" /> : null,
  ...markdownTableComponents,
};

/**
 * Document-style markdown renderer used by the file viewer (and slideshows).
 * Built on react-markdown + remark-gfm, so GitHub-flavoured markdown —
 * tables, task lists, strikethrough, autolinks — renders properly.
 * Raw HTML in the source is not rendered.
 */
export function MarkdownRenderer({ content, className = "" }: MarkdownRendererProps) {
  return (
    <div className={`prose-like break-words ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}

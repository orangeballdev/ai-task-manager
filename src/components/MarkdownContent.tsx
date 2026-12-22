"use client";

import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Components } from "react-markdown";
import { markdownTableComponents } from "@/components/markdown-tables";

interface MarkdownContentProps {
  content: string;
  className?: string;
  /** Rewrites link and image URLs before they're sanitized (e.g. a skill's relative paths to its attachments). */
  resolveUrl?: (url: string) => string;
}

const components: Components = {
  h1: ({ children }) => <h1 className="text-xl font-bold mt-4 mb-2 first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="text-lg font-semibold mt-3 mb-1.5 first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="text-base font-semibold mt-3 mb-1 first:mt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="text-sm font-semibold mt-2 mb-1 first:mt-0">{children}</h4>,
  p: ({ children }) => <p className="mb-2 last:mb-0 leading-relaxed">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 mb-2 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 mb-2 space-y-0.5">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  // Inline code gets the pill styling; inside a fenced block (with or without a language
  // tag) the <pre> resets it so the block reads as one monospaced, horizontally scrolling box.
  code: ({ children, className }) => (
    <code className={`bg-muted/60 text-sm font-mono px-1.5 py-0.5 rounded ${className ?? ""}`.trim()}>{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="bg-muted/60 rounded-md px-3 py-2 mb-2 overflow-x-auto whitespace-pre text-sm font-mono [&>code]:bg-transparent [&>code]:p-0 [&>code]:rounded-none">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-muted-foreground/30 pl-3 italic text-muted-foreground mb-2">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="border-border my-3" />,
  a: ({ href, children, ...props }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline underline-offset-2 hover:text-primary/80"
      {...props}
    >
      {children}
    </a>
  ),
  ...markdownTableComponents,
};

export function MarkdownContent({ content, className, resolveUrl }: MarkdownContentProps) {
  return (
    <div className={`text-sm text-card-foreground break-words ${className ?? ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={resolveUrl ? (url) => defaultUrlTransform(resolveUrl(url)) : undefined}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

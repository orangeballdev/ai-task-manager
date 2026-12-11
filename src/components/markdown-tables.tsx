import type { Components } from "react-markdown";

/**
 * Shared styling for GFM tables, used by both MarkdownRenderer (file viewer)
 * and MarkdownContent (task results, chat, skills, …). Wide tables scroll
 * horizontally inside their own frame instead of stretching the page.
 */
export const markdownTableComponents: Components = {
  table: ({ children }) => (
    <div className="mb-4 max-w-full overflow-x-auto rounded-md border border-border">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/50">{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => (
    <tr className="border-b border-border last:border-b-0 even:bg-muted/20">{children}</tr>
  ),
  th: ({ children, style }) => (
    <th
      style={style}
      className="border-b border-border px-3 py-2 text-left align-bottom font-semibold text-foreground whitespace-nowrap"
    >
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="px-3 py-2 align-top text-card-foreground">
      {children}
    </td>
  ),
};

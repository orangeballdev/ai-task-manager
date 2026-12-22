import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * The shared layout for a list of cards: one column on narrow screens, two
 * from `lg` up (the breakpoint where the sidebar leaves room for two cards
 * side by side). Use it for every page that lists its items as cards so they
 * all line up the same way.
 *
 * - `align="stretch"` (default): cards in a row get the same height.
 * - `align="start"`: cards keep their own height and are top-aligned. Use it
 *   for cards that expand in place, so opening one doesn't stretch its
 *   neighbour.
 *
 * Grid items get `min-w-0`, so long names and URLs inside a card can truncate
 * or wrap instead of widening the column.
 */
function CardGrid({
  className,
  align = "stretch",
  ...props
}: React.ComponentProps<"div"> & { align?: "stretch" | "start" }) {
  return (
    <div
      data-slot="card-grid"
      data-align={align}
      className={cn(
        "grid grid-cols-1 gap-3 lg:grid-cols-2 *:min-w-0",
        align === "start" ? "items-start" : "items-stretch",
        className
      )}
      {...props}
    />
  )
}

export { CardGrid }

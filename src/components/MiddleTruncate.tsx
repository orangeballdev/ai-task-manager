"use client";

// A file/folder name that, like Finder, drops characters from the *middle* when it doesn't
// fit — "Screen Recording 2026…11.42.07.mov" — so the start and the extension stay visible.
// `lines` > 1 lets the name wrap first (icon view) and only shortens the last line's worth.
// Measures with a canvas in the element's own font and re-fits on resize; before that (and
// on the server) it falls back to plain CSS truncation. Logic: src/lib/middle-truncate.ts.
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { middleTruncate } from "@/lib/middle-truncate";

let canvas: HTMLCanvasElement | null = null;

function measurerFor(style: CSSStyleDeclaration): ((text: string) => number) | null {
  canvas ??= document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const spacing = parseFloat(style.letterSpacing) || 0;
  const cache = new Map<string, number>();
  return (text: string) => {
    let w = cache.get(text);
    if (w === undefined) {
      w = ctx.measureText(text).width + spacing * Array.from(text).length;
      cache.set(text, w);
    }
    return w;
  };
}

export function MiddleTruncate({
  text,
  lines = 1,
  className,
  title,
}: {
  text: string;
  /** How many lines the name may wrap onto before it's shortened. */
  lines?: number;
  className?: string;
  /** Tooltip; defaults to the full name whenever it's been shortened. */
  title?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(text);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0;
    const fit = () => {
      const style = getComputedStyle(el);
      const width = el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      if (width <= 0) return;
      const measure = measurerFor(style);
      if (!measure) return;
      // A pixel of slack so rounding never pushes the browser onto an extra line.
      setShown(middleTruncate(text, width - 1, lines, measure));
    };
    // eslint-disable-next-line react-hooks/set-state-in-effect -- measuring the DOM is the point
    fit();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    ro.observe(el);
    // Web fonts can arrive after the first measurement.
    void document.fonts?.ready.then(fit);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [text, lines]);

  return (
    <span
      ref={ref}
      title={title ?? (shown !== text ? text : undefined)}
      className={cn(
        "block min-w-0 max-w-full overflow-hidden",
        lines === 1 ? "whitespace-nowrap text-ellipsis" : "whitespace-normal",
        className,
      )}
      style={
        lines === 1
          ? undefined
          : {
              overflowWrap: "anywhere",
              display: "-webkit-box",
              WebkitBoxOrient: "vertical",
              WebkitLineClamp: lines,
            }
      }
    >
      {shown}
    </span>
  );
}

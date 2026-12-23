import { useEffect, useRef, type RefObject } from "react";

/**
 * How far a scrolling tab strip must move sideways to show its active tab in full, with a bit of
 * the neighbouring tab as a hint that there's more. 0 when it's already visible.
 */
export function tabScrollDelta(
  strip: { left: number; right: number },
  tab: { left: number; right: number },
  peek = 32,
): number {
  if (tab.left < strip.left) return tab.left - strip.left - peek;
  if (tab.right > strip.right) return tab.right - strip.right + peek;
  return 0;
}

/**
 * Put the returned ref on a horizontally scrolling tab strip: whenever `active` changes (a tap, a
 * deep link, a hash) the active tab is scrolled into view. Only the strip moves, never the page.
 */
export function useActiveTabInView<T extends HTMLElement>(active: string): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    const strip = ref.current;
    const tab = strip?.querySelector('[aria-selected="true"], [aria-current="page"]');
    if (!strip || !tab) return;
    const delta = tabScrollDelta(strip.getBoundingClientRect(), tab.getBoundingClientRect());
    if (delta) strip.scrollLeft += delta;
  }, [active]);
  return ref;
}

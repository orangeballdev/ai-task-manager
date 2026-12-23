"use client";
// The box of a menu opened at a point: a right-click, or a "⋯" button on touch screens. It keeps
// itself on screen (moved in from the edges, scrolling when it's taller than the screen) and
// closes on a press outside it or Escape. For a menu with its own trigger, use ui/dropdown-menu.
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { BodyPortal } from "@/components/ui/body-portal";
import { clampToViewport } from "@/lib/clamp-to-viewport";

export function PointMenu({ x, y, onClose, children }: { x: number; y: number; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });

  // Every render, not only when the point changes: the items inside can change its size.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const at = clampToViewport(
      { x, y },
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    el.style.left = `${at.x}px`;
    el.style.top = `${at.y}px`;
  });

  useEffect(() => {
    // pointerdown, not click: iOS sends no click for a tap on plain content.
    const onPress = (e: PointerEvent) => {
      const t = e.target as Element | null;
      // The button that opened the menu closes it itself.
      if (ref.current?.contains(t) || t?.closest("[data-point-menu-trigger][aria-expanded=true]")) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeRef.current(); };
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <BodyPortal>
      <div
        ref={ref}
        className="fixed left-0 top-0 z-50 max-h-[calc(100dvh-1rem)] min-w-36 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-card py-1 text-sm shadow-lg [&>a]:touch:min-h-11 [&>button]:touch:min-h-11"
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </BodyPortal>
  );
}

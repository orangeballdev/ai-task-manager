"use client";
// Renders an overlay (modal, fullscreen view) straight into <body>.
//
// Why: a `position: fixed` element is positioned against the viewport only while none of its
// ancestors has a transform, filter, backdrop-filter, contain or will-change. The app shell's
// sticky page header uses `backdrop-blur` and dnd-kit cards use transforms, so a modal rendered
// inside them was sized to that box instead of the screen (cut off, or running off-screen).
// The ui/dialog and ui/drawer components already portal (Base UI); hand-rolled overlays wrap
// themselves in this. Renders nothing during SSR, so it's safe in server-rendered trees.
import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

const subscribe = () => () => {};

export function BodyPortal({ children }: { children: ReactNode }) {
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  if (!mounted) return null;
  return createPortal(children, document.body);
}

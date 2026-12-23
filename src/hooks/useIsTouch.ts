import { useMediaQuery } from "@/hooks/useMediaQuery";

/** The same screens as the `touch:` variant in globals.css: phones, and anything whose main
 *  pointer is a finger (a tablet in either orientation). For behaviour that depends on touch, such
 *  as "a tap opens, there is no hover"; use `touch:` classes for looks and `useIsMobile` for layout. */
export function useIsTouch(): boolean {
  return useMediaQuery("(max-width: 767.98px), (pointer: coarse)");
}

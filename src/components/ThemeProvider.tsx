"use client";
// Light / dark / system theme for the whole app (next-themes): puts `.dark` on <html> before
// first paint, which flips every token in globals.css (the --duet-* palette and the shadcn
// tokens mapped onto it). Pick it in Settings → General → Appearance; "system" follows the OS.
import { ThemeProvider as NextThemesProvider } from "next-themes";

export const THEME_STORAGE_KEY = "ctm-theme";

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextThemesProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange storageKey={THEME_STORAGE_KEY}>
      {children}
    </NextThemesProvider>
  );
}

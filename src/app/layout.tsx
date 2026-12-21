import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import Link from "next/link";
import { BookOpen } from "lucide-react";
import { prisma } from "@/lib/db";
import { AboutButton } from "@/components/AboutModal";
import { getBuildInfo } from "@/lib/build-info";
import { ProviderHealthLink } from "@/components/provider-health/ProviderHealthLink";
import { Toaster } from "@/components/ui/sonner";
import { ConfirmDialogHost } from "@/components/ui/confirm-dialog";
import { RunningTasksTitle } from "@/components/RunningTasksTitle";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { NavigationGuard } from "@/components/NavigationGuard";
import { WebAnalytics } from "@/components/WebAnalytics";
import { AppFooter } from "@/components/AppFooter";
import { AppShell } from "@/components/shell/AppShell";
import { ThemeProvider } from "@/components/ThemeProvider";
import { getCurrentSession } from "@/lib/auth/session";
import { authRequired } from "@/lib/auth/http";
import { PUBLIC_DOCS_URL } from "@/lib/public-site";
import { USER_MONITORING_KEYS, resolveUserMonitoring } from "@/lib/user-monitoring";
import { countPendingSuggestions } from "@/lib/rule-suggestions-store";
import { countPendingProposals } from "@/lib/task-suggestions-store";
import { loadShellData } from "@/lib/shell-store";
import { SIDEBAR_BOOT_SCRIPT } from "@/lib/shell";

// Calm Duet type: Inter for everything, JetBrains Mono for repos and paths.
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  display: "swap",
});
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  display: "swap",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // Lets the page draw under the iPhone notch/Dynamic Island and home
  // indicator so we can control safe-area padding ourselves (see globals.css).
  viewportFit: "cover",
  themeColor: "#1c1c1e",
  // Follows the chosen theme (ThemeProvider puts .dark on <html>; globals.css sets color-scheme).
  colorScheme: "light dark",
};

export const metadata: Metadata = {
  title: "AI Task Manager",
  description: "Orchestrate autonomous AI agents for coding, design and more",
  applicationName: "AI Task Manager",
  // iOS Safari ignores manifest.json for "Add to Home Screen" and instead
  // relies on these apple-specific tags plus the apple-icon.png convention.
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "AI Task Manager",
  },
  formatDetection: {
    telephone: false,
  },
  other: {
    // Older iOS/Safari versions (pre-17.4) only honor the vendor-prefixed
    // tag; Next.js's `appleWebApp.capable` above only emits the newer
    // standard "mobile-web-app-capable" tag, so add this one directly.
    "apple-mobile-web-app-capable": "yes",
  },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const session = await getCurrentSession();
  if (!session && (await authRequired())) {
    // Signed out (and sign-in is required): only /login, /signup (and other public pages) can render here — the
    // proxy redirects everything else. Skip the nav and its polling widgets, whose
    // API calls would just 401.
    return (
      <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable} antialiased`} suppressHydrationWarning>
        <body className="min-h-screen flex flex-col bg-background text-foreground">
          <ThemeProvider>
            <main className="flex-1 p-3 sm:p-6">{children}</main>
            <AppFooter />
            <Toaster />
          </ThemeProvider>
        </body>
      </html>
    );
  }

  const buildInfo = getBuildInfo();
  const taskBoardSetting = await prisma.setting.findUnique({ where: { key: "task_board_enabled" } });
  const taskBoardEnabled = taskBoardSetting?.value !== "false";
  // Rule suggestions waiting for a decision: one indexed count; the link only shows when > 0.
  const pendingSuggestions = await countPendingSuggestions();
  // Suggested tasks from repository scans waiting for accept/dismiss: same pattern.
  const pendingProposals = await countPendingProposals();
  const monitoringRows = await prisma.setting.findMany({ where: { key: { in: Object.values(USER_MONITORING_KEYS) } } });
  const userMonitoring = resolveUserMonitoring(Object.fromEntries(monitoringRows.map((r: { key: string; value: string }) => [r.key, r.value])));
  // The shell's first copy of Recent / the Inbox badge / spend; the sidebar refreshes it from /api/shell.
  const shellData = await loadShellData(session?.user.id ?? null);

  return (
    // suppressHydrationWarning: SIDEBAR_BOOT_SCRIPT sets data-sidebar on <html> before React hydrates.
    <html lang="en" className={`app-frame ${inter.variable} ${jetbrainsMono.variable} antialiased`} suppressHydrationWarning>
      <head>
        {/* Applies the remembered collapsed sidebar before first paint (no flash). */}
        <script dangerouslySetInnerHTML={{ __html: SIDEBAR_BOOT_SCRIPT }} />
      </head>
      <body className="bg-background text-foreground">
        <ThemeProvider>
          <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[200] focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:ring-2 focus:ring-ring">
            Skip to content
          </a>
          <AppShell
            initialData={shellData}
            user={session ? { name: session.user.name, email: session.user.email } : null}
            taskBoardEnabled={taskBoardEnabled}
            pendingProposals={pendingProposals}
            pendingSuggestions={pendingSuggestions}
            docsUrl={PUBLIC_DOCS_URL}
            headerRight={
              <>
                <ProviderHealthLink />
                <a href={PUBLIC_DOCS_URL} target="_blank" rel="noopener noreferrer" className="hidden items-center rounded-md hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex" aria-label="Docs" title="Docs"><BookOpen size={19} aria-hidden="true" /></a>
                <AboutButton buildInfo={buildInfo} />
                {!session && <Link href="/login" className="whitespace-nowrap text-sm hover:text-foreground">Sign in</Link>}
              </>
            }
            banner={
              session?.user.mustChangePassword ? (
                <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-[#8a4b00] dark:text-[#f5b56b] sm:px-8">
                  You&apos;re still using the initial password for {session.user.email}.{" "}
                  <Link href="/settings/account" className="underline underline-offset-4">Change it now</Link>
                  {" "}— and consider adding a passkey.
                </div>
              ) : null
            }
            footer={<AppFooter />}
          >
            {children}
          </AppShell>
          <RunningTasksTitle />
          <KeyboardShortcuts />
          <NavigationGuard />
          {userMonitoring && <WebAnalytics apiKey={userMonitoring.apiKey} host={userMonitoring.host} />}
          <Toaster />
          <ConfirmDialogHost />
        </ThemeProvider>
      </body>
    </html>
  );
}

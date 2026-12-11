import { NextRequest, NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import { injectToken, isSshUrl, loadGitCredentials } from "@/lib/git-auth";
import { getCurrentSession } from "@/lib/auth/session";
import fs from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";

const execAsync = promisify(exec);

interface TreeEntry {
  name: string;
  type: "tree" | "blob";
}

/**
 * Returns the direct children (files + folders) of a given path in a remote git repo.
 * Used by the folder selector on the new-task form to let the user browse
 * the target repo without having to clone it locally.
 *
 * Query params:
 *   - url    (required) — git URL of the repo
 *   - branch (optional) — branch name; defaults to the remote HEAD
 *   - path   (optional) — folder path inside the repo; defaults to root
 */
export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get("url");
  const requestedPath = (req.nextUrl.searchParams.get("path") ?? "").replace(/^\/+|\/+$/g, "");
  const branch = req.nextUrl.searchParams.get("branch") ?? undefined;

  if (!url) return NextResponse.json({ error: "url is required" }, { status: 400 });

  // The signed-in user's SSH keys (plus the shared one) and the Settings → Git token.
  const creds = await loadGitCredentials({ userId: (await getCurrentSession())?.user.id });
  const fetchUrl = url.startsWith("https://") && creds.token ? injectToken(url, creds.token) : url;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (isSshUrl(url)) env.GIT_SSH_COMMAND = creds.sshCommand;
  let tmpDir: string | null = null;

  try {
    // Shallow clone (treeless) into a temp dir so we can run ls-tree against the
    // requested path. We use `--filter=tree:0` so only the tree we walk is
    // downloaded — keeps things snappy for large repos.
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `ctm-tree-${crypto.randomBytes(4).toString("hex")}-`));

    const cloneArgs = [
      "clone",
      "--no-checkout",
      "--depth=1",
      "--filter=tree:0",
    ];
    if (branch) cloneArgs.push("--branch", branch);
    cloneArgs.push(`"${fetchUrl}"`, tmpDir);

    await execAsync(`git ${cloneArgs.join(" ")}`, { timeout: 15000, env });

    const ref = branch ? branch : "HEAD";
    const treeRef = requestedPath ? `${ref}:${requestedPath}` : ref;

    const { stdout } = await execAsync(
      `git -C "${tmpDir}" ls-tree --name-only -- "${treeRef}" 2>/dev/null || true`,
      { timeout: 10000, env },
    );

    // ls-tree --name-only with no extra args lists names but not types.
    // Re-run with -l to get the type column. Use raw form below.
    const { stdout: rawOut } = await execAsync(
      `git -C "${tmpDir}" ls-tree -- "${treeRef}"`,
      { timeout: 10000, env },
    );

    // Each line: <mode> SP <type> SP <object> TAB <name>
    const entries: TreeEntry[] = rawOut
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const tabIdx = line.indexOf("\t");
        if (tabIdx === -1) return null;
        const meta = line.slice(0, tabIdx).split(" ");
        const name = line.slice(tabIdx + 1);
        const type = meta[1] as "tree" | "blob" | string;
        if (type !== "tree" && type !== "blob") return null;
        return { name, type } as TreeEntry;
      })
      .filter((e): e is TreeEntry => e !== null);

    // Avoid an unused-var lint warning when ls-tree --name-only succeeded but we
    // prefer the typed output above. Keeping the call defends against shells
    // that strip the `|| true` pipe — if rawOut is empty we still have stdout
    // as a sanity check.
    if (entries.length === 0 && stdout.trim()) {
      const names = stdout.split("\n").filter(Boolean).map((n) => ({ name: n, type: "blob" as const }));
      return NextResponse.json({ entries: names });
    }

    // Sort: folders first, then files, both alphabetical
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "tree" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return NextResponse.json({ entries });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ entries: [], error: msg }, { status: 200 });
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

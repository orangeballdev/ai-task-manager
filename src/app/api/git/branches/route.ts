import { NextRequest, NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import { injectToken, isSshUrl, loadGitCredentials } from "@/lib/git-auth";
import { getCurrentSession } from "@/lib/auth/session";

const execAsync = promisify(exec);

export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get("url");
  if (!url) return NextResponse.json({ error: "url is required" }, { status: 400 });

  // The signed-in user's SSH keys (plus the shared one) and the Settings → Git token.
  const creds = await loadGitCredentials({ userId: (await getCurrentSession())?.user.id });
  const fetchUrl = url.startsWith("https://") && creds.token ? injectToken(url, creds.token) : url;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (isSshUrl(url)) env.GIT_SSH_COMMAND = creds.sshCommand;

  try {
    const { stdout } = await execAsync(`git ls-remote --heads "${fetchUrl}"`, {
      timeout: 10000,
      env,
    });
    const branches = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")[1]?.replace("refs/heads/", ""))
      .filter(Boolean) as string[];
    return NextResponse.json({ branches });
  } catch {
    return NextResponse.json({ branches: [] });
  } finally {
  }
}

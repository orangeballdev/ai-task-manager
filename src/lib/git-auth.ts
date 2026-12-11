import { prisma } from "@/lib/db";
import { buildSshCommand } from "./ssh-keys";
import { integrationTokenForTask } from "./pr-review-store";
import { materializeSharedSshKey, materializeUserSshKeys, resolveTaskOwnerId } from "./ssh-keys-store";

export interface GitCredentials {
  token?: string;
  /** Key files offered to ssh: the owner's own keys first, then the shared Settings → Git key. */
  sshKeyPaths: string[];
  /**
   * The `ssh` command for git (core.sshCommand / GIT_SSH_COMMAND). Always set, and only
   * ever offers the keys above — never the worker host's ~/.ssh or an SSH agent.
   */
  sshCommand: string;
  userName?: string;
  userEmail?: string;
}

export interface GitCredentialOwner {
  /** The task the git work is for; its owner is found with resolveTaskOwnerId(). */
  taskId?: string | null;
  /** The account directly (UI routes acting for the signed-in user). */
  userId?: string | null;
}

/**
 * Git credentials for one piece of work. SSH keys come from the owning account
 * (Settings → Account → SSH keys) plus the optional shared key in Settings → Git, so a
 * task can only clone what its owner's keys can reach. The access token and commit
 * identity are instance-wide (Settings → Git).
 */
export async function loadGitCredentials(owner: GitCredentialOwner = {}): Promise<GitCredentials> {
  const settings = await prisma.setting.findMany({
    where: { key: { in: ["git_access_token", "git_ssh_key", "git_user_name", "git_user_email"] } },
  });
  const map = Object.fromEntries(settings.map((s: { key: string; value: string }) => [s.key, s.value]));

  const sshKeyPaths: string[] = [];
  const userId = owner.userId ?? (owner.taskId ? await resolveTaskOwnerId(owner.taskId) : null);
  if (userId) sshKeyPaths.push(...(await materializeUserSshKeys(userId)));
  if (map.git_ssh_key?.trim()) sshKeyPaths.push(await materializeSharedSshKey(map.git_ssh_key));

  const creds: GitCredentials = { sshKeyPaths, sshCommand: buildSshCommand(sshKeyPaths) };
  if (map.git_access_token) creds.token = map.git_access_token;
  // A review queued by a Git host integration (Settings → Integrations) uses that
  // integration's own token when it has one.
  const integrationToken = owner.taskId ? await integrationTokenForTask(owner.taskId) : null;
  if (integrationToken) creds.token = integrationToken;
  if (map.git_user_name) creds.userName = map.git_user_name;
  if (map.git_user_email) creds.userEmail = map.git_user_email;
  return creds;
}

/** Whether a clone URL goes over SSH (scp-like `user@host:path` or `ssh://`). */
export function isSshUrl(url: string): boolean {
  return url.startsWith("ssh://") || /^[\w.-]+@[^:/\s]+:/.test(url);
}

// Convert a git@ SSH URL to HTTPS: git@host:org/repo.git → https://host/org/repo.git
export function sshToHttps(url: string): string {
  const match = url.match(/^git@([^:]+):(.+)$/);
  if (!match) return url;
  return `https://${match[1]}/${match[2]}`;
}

/**
 * The HTTPS basic-auth user/password for a git access token on this host:
 * - "user:secret" is used as-is (Bitbucket app passwords / API tokens, any host);
 * - Bitbucket Cloud access tokens use the fixed user `x-token-auth`;
 * - everything else (GitHub, GitLab, Bitbucket Data Center HTTP tokens) accepts
 *   `x-access-token` as the user.
 */
export function tokenBasicAuth(url: string, token: string): { username: string; password: string } {
  const sep = token.indexOf(":");
  if (sep > 0) return { username: token.slice(0, sep), password: token.slice(sep + 1) };
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    /* not a URL */
  }
  return { username: host === "bitbucket.org" ? "x-token-auth" : "x-access-token", password: token };
}

// Inject an HTTPS token into a git URL (see tokenBasicAuth() for the user name).
export function injectToken(url: string, token: string): string {
  try {
    const u = new URL(url);
    const { username, password } = tokenBasicAuth(url, token);
    u.username = encodeURIComponent(username);
    u.password = encodeURIComponent(password);
    return u.toString();
  } catch {
    return url;
  }
}

export async function loadGitProviderSettings(): Promise<{ provider: string; baseUrl: string; defaultBaseBranch: string }> {
  const settings = await prisma.setting.findMany({
    where: { key: { in: ["git_provider", "git_base_url", "git_default_base_branch"] } },
  });
  const map = Object.fromEntries(settings.map((s: { key: string; value: string }) => [s.key, s.value]));
  return {
    provider: map.git_provider ?? "github",
    baseUrl: map.git_base_url ?? "",
    defaultBaseBranch: map.git_default_base_branch || "main",
  };
}

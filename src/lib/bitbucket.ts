// Bitbucket Cloud (bitbucket.org, REST 2.0) and Bitbucket Data Center / Server
// (REST 1.0) pull request calls: open, find, comment, status. The URL parsing and
// auth header are pure and unit-tested (src/lib/__tests__/bitbucket.test.ts).
import { httpFetch } from "./http-fetch";
import type { PRResult } from "./pr-creator";

export type BitbucketRepoRef =
  | { kind: "cloud"; workspace: string; slug: string }
  | { kind: "server"; apiBase: string; project: string; slug: string };

/**
 * Where a repo lives, from any of its clone or browse URLs:
 * - Cloud: https://bitbucket.org/ws/repo(.git), git@bitbucket.org:ws/repo.git
 * - Data Center: https://host[/context]/scm/PROJ/repo.git, ssh://git@host:7999/proj/repo.git,
 *   https://host[/context]/projects/PROJ/repos/repo/browse
 * `baseUrl` (Settings → Git → base URL) overrides the Data Center API base, which is
 * otherwise https://<host>[/context].
 */
export function parseBitbucketRepo(repoUrl: string, baseUrl?: string): BitbucketRepoRef {
  const raw = repoUrl.trim();
  let host: string;
  let pathname: string;
  let httpsBase: string | null = null;
  const scp = raw.match(/^[\w.-]+@([^:/\s]+):(.+)$/);
  if (scp && !raw.includes("://")) {
    host = scp[1];
    pathname = scp[2];
  } else {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`Cannot parse Bitbucket repo URL: ${repoUrl}`);
    }
    host = u.hostname;
    pathname = u.pathname;
    if (u.protocol === "https:" || u.protocol === "http:") httpsBase = `${u.protocol}//${u.host}`;
  }
  const parts = pathname.replace(/\.git$/, "").split("/").filter(Boolean);

  if (host.toLowerCase() === "bitbucket.org") {
    if (parts.length < 2) throw new Error(`Cannot parse Bitbucket repo URL: ${repoUrl}`);
    return { kind: "cloud", workspace: parts[0], slug: parts[1] };
  }

  let context: string[] = [];
  let project: string | undefined;
  let slug: string | undefined;
  const scm = parts.indexOf("scm");
  const projects = parts.indexOf("projects");
  if (scm >= 0 && parts.length >= scm + 3) {
    context = parts.slice(0, scm);
    project = parts[scm + 1];
    slug = parts[scm + 2];
  } else if (projects >= 0 && parts[projects + 2] === "repos" && parts.length >= projects + 4) {
    context = parts.slice(0, projects);
    project = parts[projects + 1];
    slug = parts[projects + 3];
  } else if (parts.length >= 2) {
    // ssh://git@host:7999/proj/repo.git
    project = parts[parts.length - 2];
    slug = parts[parts.length - 1];
  }
  if (!project || !slug) throw new Error(`Cannot parse Bitbucket repo URL: ${repoUrl}`);
  const apiBase = (baseUrl?.trim() || `${httpsBase ?? `https://${host}`}${context.length ? `/${context.join("/")}` : ""}`).replace(/\/+$/, "");
  return { kind: "server", apiBase, project, slug };
}

/**
 * The Authorization header for a Bitbucket token. "user:secret" (an app password, or
 * an Atlassian API token with its email) is sent as Basic; anything else — Cloud
 * repository/project/workspace access tokens, Data Center HTTP access tokens — as Bearer.
 */
export function bitbucketAuthHeader(token: string): string {
  return token.indexOf(":") > 0 ? `Basic ${Buffer.from(token).toString("base64")}` : `Bearer ${token}`;
}

export function cloudApi(ref: { workspace: string; slug: string }): string {
  return `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(ref.workspace)}/${encodeURIComponent(ref.slug)}`;
}

export function serverApi(ref: { apiBase: string; project: string; slug: string }): string {
  return `${ref.apiBase}/rest/api/1.0/projects/${encodeURIComponent(ref.project)}/repos/${encodeURIComponent(ref.slug)}`;
}

export async function bitbucketRequest(url: string, token: string, what: string, init: { method?: string; body?: unknown } = {}): Promise<unknown> {
  const res = await httpFetch(url, {
    method: init.method ?? "GET",
    headers: {
      Authorization: bitbucketAuthHeader(token),
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (!res.ok) throw new Error(`Bitbucket ${what} failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  return res.status === 204 ? null : res.json();
}

interface ServerPr {
  id: number;
  state: string;
  links?: { self?: Array<{ href: string }> };
}

function serverPrUrl(ref: { apiBase: string; project: string; slug: string }, pr: ServerPr): string {
  return pr.links?.self?.[0]?.href ?? `${ref.apiBase}/projects/${ref.project}/repos/${ref.slug}/pull-requests/${pr.id}`;
}

export async function createBitbucketPR(opts: {
  repoUrl: string;
  branch: string;
  title: string;
  body: string;
  token: string;
  baseUrl?: string;
  base?: string;
}): Promise<PRResult> {
  const ref = parseBitbucketRepo(opts.repoUrl, opts.baseUrl);
  const base = opts.base ?? "main";
  if (ref.kind === "cloud") {
    const data = (await bitbucketRequest(`${cloudApi(ref)}/pullrequests`, opts.token, "PR creation", {
      method: "POST",
      body: {
        title: opts.title,
        description: opts.body,
        source: { branch: { name: opts.branch } },
        destination: { branch: { name: base } },
      },
    })) as { id: number; links: { html: { href: string } } };
    return { url: data.links.html.href, number: data.id };
  }
  const data = (await bitbucketRequest(`${serverApi(ref)}/pull-requests`, opts.token, "PR creation", {
    method: "POST",
    body: {
      title: opts.title,
      description: opts.body,
      fromRef: { id: `refs/heads/${opts.branch}` },
      toRef: { id: `refs/heads/${base}` },
    },
  })) as ServerPr;
  return { url: serverPrUrl(ref, data), number: data.id };
}

/** An open PR whose source branch is `branch`, or null. */
export async function findOpenBitbucketPR(opts: { repoUrl: string; branch: string; token: string; baseUrl?: string }): Promise<PRResult | null> {
  const ref = parseBitbucketRepo(opts.repoUrl, opts.baseUrl);
  if (ref.kind === "cloud") {
    const q = encodeURIComponent(`source.branch.name="${opts.branch.replace(/"/g, '\\"')}" AND state="OPEN"`);
    const data = (await bitbucketRequest(`${cloudApi(ref)}/pullrequests?q=${q}`, opts.token, "PR lookup")) as {
      values: Array<{ id: number; links: { html: { href: string } } }>;
    };
    const pr = data.values?.[0];
    return pr ? { url: pr.links.html.href, number: pr.id } : null;
  }
  const data = (await bitbucketRequest(
    `${serverApi(ref)}/pull-requests?state=OPEN&direction=OUTGOING&at=${encodeURIComponent(`refs/heads/${opts.branch}`)}`,
    opts.token,
    "PR lookup",
  )) as { values: ServerPr[] };
  const pr = data.values?.[0];
  return pr ? { url: serverPrUrl(ref, pr), number: pr.id } : null;
}

/** Post a Markdown comment on a pull request. */
export async function createBitbucketPRComment(opts: {
  repoUrl: string;
  number: number;
  body: string;
  token: string;
  baseUrl?: string;
}): Promise<void> {
  const ref = parseBitbucketRepo(opts.repoUrl, opts.baseUrl);
  if (ref.kind === "cloud") {
    await bitbucketRequest(`${cloudApi(ref)}/pullrequests/${opts.number}/comments`, opts.token, "PR comment", {
      method: "POST",
      body: { content: { raw: opts.body } },
    });
    return;
  }
  await bitbucketRequest(`${serverApi(ref)}/pull-requests/${opts.number}/comments`, opts.token, "PR comment", {
    method: "POST",
    body: { text: opts.body },
  });
}

/** Merged / declined / open. Bitbucket doesn't report an empty diff here, so noChanges is false. */
export async function getBitbucketPRStatus(opts: {
  repoUrl: string;
  number: number;
  token: string;
  baseUrl?: string;
}): Promise<{ merged: boolean; state: string; noChanges: boolean }> {
  const ref = parseBitbucketRepo(opts.repoUrl, opts.baseUrl);
  const url = ref.kind === "cloud" ? `${cloudApi(ref)}/pullrequests/${opts.number}` : `${serverApi(ref)}/pull-requests/${opts.number}`;
  const data = (await bitbucketRequest(url, opts.token, "PR status check")) as { state: string };
  const state = String(data.state ?? "").toUpperCase();
  return { merged: state === "MERGED", state: state.toLowerCase(), noChanges: false };
}

/**
 * Unit tests for resolveRepoHadChanges — the logic that decides whether a task run
 * actually produced changes worth pushing/PR-ing.
 *
 * Regression coverage for a bug where tasks that pushed real commits (made by the
 * agent itself, mid-run) were reported as "no_changes" and never got a PR opened,
 * because commitAll()'s dirty-tree check alone doesn't see commits the agent already
 * made and committed before the worker's final commit step runs.
 *
 * Run with:
 *   npm test
 *   # or directly:
 *   npx tsx --test src/lib/__tests__/git.test.ts
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";

import type { SimpleGit } from "simple-git";
import { resolveRepoHadChanges, parseRemoteDefaultBranch, resolveBaseBranch, remoteBranchExists, remoteHeadSha, EMPTY_REPO_BASELINE } from "../git";

describe("resolveRepoHadChanges", () => {
  it("is true when the working tree was dirty at the final commit step", () => {
    assert.equal(resolveRepoHadChanges(true, "abc123", "abc123"), true);
  });

  it("is true when the agent already committed its own work, moving HEAD, even though the tree was clean at the final commit step", () => {
    // This is the regression case: dirtyTreeHadChanges is false (commitAll found
    // nothing left to commit) but HEAD moved since the run started, so there ARE
    // real commits on the branch that need to be pushed/PR'd.
    assert.equal(resolveRepoHadChanges(false, "base-sha", "agent-committed-sha"), true);
  });

  it("is false when nothing changed at all — tree clean and HEAD unchanged", () => {
    assert.equal(resolveRepoHadChanges(false, "same-sha", "same-sha"), false);
  });

  it("is false when the baseline sha could not be captured and the tree was clean", () => {
    // Falls back safely to "no changes" rather than guessing, matching prior behavior,
    // when we have no baseline to compare against.
    assert.equal(resolveRepoHadChanges(false, undefined, "some-sha"), false);
  });

  it("is false when the post-run sha could not be determined and the tree was clean", () => {
    assert.equal(resolveRepoHadChanges(false, "base-sha", undefined), false);
  });

  it("is true when the repo was empty before the run and the agent committed its first commits", () => {
    // Task cmwwng0yy: a freshly created GitHub repo with no branches; the agent made the
    // root commit itself, the worker pushed it, and the task still ended as no_changes.
    assert.equal(resolveRepoHadChanges(false, EMPTY_REPO_BASELINE, "root-commit-sha"), true);
  });

  it("is false when the repo was empty before the run and still has no commits", () => {
    assert.equal(resolveRepoHadChanges(false, EMPTY_REPO_BASELINE, undefined), false);
  });
});

describe("parseRemoteDefaultBranch", () => {
  it("reads the branch origin's HEAD points at", () => {
    const out = "ref: refs/heads/main\tHEAD\nf5e678c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7\tHEAD\n";
    assert.equal(parseRemoteDefaultBranch(out), "main");
  });

  it("keeps slashes in the branch name", () => {
    assert.equal(parseRemoteDefaultBranch("ref: refs/heads/release/v2\tHEAD\n"), "release/v2");
  });

  it("is null when there is no symref line", () => {
    assert.equal(parseRemoteDefaultBranch("f5e678c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7\tHEAD\n"), null);
    assert.equal(parseRemoteDefaultBranch(""), null);
  });
});

describe("resolveBaseBranch", () => {
  // Minimal stand-in for SimpleGit: answers `ls-remote` from a fixed set of remote branches.
  const fakeGit = (branches: string[], head: string | null, fail = false) => ({
    raw: async (args: string[]) => {
      if (fail) throw new Error("could not read from remote repository");
      if (args.includes("--symref")) return head ? `ref: refs/heads/${head}\tHEAD\nabc\tHEAD\n` : "abc\tHEAD\n";
      const pattern = args[args.length - 1];
      return branches
        .filter((b) => b === pattern || b.endsWith(`/${pattern}`))
        .map((b) => `abc\trefs/heads/${b}\n`).join("");
    },
  }) as unknown as SimpleGit;

  it("keeps the configured branch when origin has it", async () => {
    assert.equal(await resolveBaseBranch(fakeGit(["main", "develop"], "main"), "develop"), "develop");
  });

  it("falls back to origin's default branch when the configured one is missing", async () => {
    // The regression: global default 'develop' on a repo that only has 'main' — the PR
    // was never opened because everything compared against a branch that doesn't exist.
    assert.equal(await resolveBaseBranch(fakeGit(["main", "new-landing-page"], "main"), "develop"), "main");
  });

  it("doesn't mistake a suffix match for the branch itself", async () => {
    assert.equal(await resolveBaseBranch(fakeGit(["main", "feature/develop"], "main"), "develop"), "main");
  });

  it("returns the configured branch unchanged when origin can't be reached", async () => {
    assert.equal(await resolveBaseBranch(fakeGit([], null, true), "develop"), "develop");
  });

  it("returns the configured branch when origin reports no default", async () => {
    assert.equal(await resolveBaseBranch(fakeGit(["main"], null), "develop"), "develop");
  });
});

describe("remoteBranchExists", () => {
  const fakeGit = (branches: string[], fail = false) => ({
    raw: async (args: string[]) => {
      if (fail) throw new Error("could not read from remote repository");
      const pattern = args[args.length - 1];
      return branches
        .filter((b) => b === pattern || b.endsWith(`/${pattern}`))
        .map((b) => `abc\trefs/heads/${b}\n`).join("");
    },
  }) as unknown as SimpleGit;

  it("is true when origin has the branch", async () => {
    assert.equal(await remoteBranchExists(fakeGit(["main", "agent/abc-fix"]), "agent/abc-fix"), true);
  });

  it("is false when origin doesn't, including suffix-only matches", async () => {
    assert.equal(await remoteBranchExists(fakeGit(["main"]), "agent/abc-fix"), false);
    assert.equal(await remoteBranchExists(fakeGit(["x/agent/abc-fix"]), "agent/abc-fix"), false);
  });

  it("is null (unknown) when origin can't be asked", async () => {
    assert.equal(await remoteBranchExists(fakeGit([], true), "agent/abc-fix"), null);
  });
});

describe("syncWithBaseBranch / pullAndSyncWorkingRepo (real git repos)", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { simpleGit } = await import("simple-git");
  const { syncWithBaseBranch, pullAndSyncWorkingRepo, safeEnv } = await import("../git");

  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString().trim();

  /** origin (bare) with main + develop; a shallow workspace clone of develop on an agent branch. */
  function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-sync-"));
    const origin = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    const ws = path.join(root, "ws");
    fs.mkdirSync(seed);
    run(root, "init", "--bare", origin);
    run(seed, "init");
    fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
    run(seed, "add", ".");
    run(seed, "commit", "-m", "init");
    run(seed, "remote", "add", "origin", origin);
    run(seed, "push", "origin", "main");
    run(seed, "checkout", "-b", "develop");
    run(seed, "push", "origin", "develop");
    run(root, "clone", "--depth", "1", "--branch", "develop", `file://${origin}`, ws);
    run(ws, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    run(ws, "checkout", "-b", "agent/task");
    fs.writeFileSync(path.join(ws, "agent.txt"), "agent work\n");
    run(ws, "add", ".");
    run(ws, "commit", "-m", "agent work");
    /** Land a commit on origin/develop after the workspace was cloned. */
    const advanceDevelop = (file: string, content: string) => {
      fs.writeFileSync(path.join(seed, file), content);
      run(seed, "add", ".");
      run(seed, "commit", "-m", `upstream ${file}`);
      run(seed, "push", "origin", "develop");
    };
    const git = simpleGit(ws, { allowConfig: ["remote.origin.fetch"], allowEnvironment: ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] }).env({ ...safeEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
    return { root, ws, seed, git, advanceDevelop };
  }

  it("rebases an unpushed agent branch onto the latest base branch", async () => {
    const { root, ws, git, advanceDevelop } = setup();
    try {
      advanceDevelop("upstream.txt", "new on develop\n");
      const res = await pullAndSyncWorkingRepo(git, "agent/task", "develop");
      assert.equal(res.hadConflicts, false);
      assert.equal(res.baseConflict, false);
      assert.ok(fs.existsSync(path.join(ws, "upstream.txt")), "latest develop commit should be in the workspace");
      assert.ok(fs.existsSync(path.join(ws, "agent.txt")), "agent work should be kept");
      assert.match(res.message, /Rebased onto latest origin\/develop/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports already up to date when the base hasn't moved", async () => {
    const { root, git } = setup();
    try {
      const res = await syncWithBaseBranch(git, "develop");
      assert.deepEqual([res.updated, res.hadConflicts], [false, false]);
      assert.match(res.message, /Already up to date/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts on conflicts and leaves the branch untouched", async () => {
    const { root, ws, git, advanceDevelop } = setup();
    try {
      const before = run(ws, "rev-parse", "HEAD");
      advanceDevelop("agent.txt", "conflicting upstream content\n");
      const res = await syncWithBaseBranch(git, "develop");
      assert.equal(res.hadConflicts, true);
      assert.equal(res.updated, false);
      assert.equal(run(ws, "rev-parse", "HEAD"), before);
      assert.equal(run(ws, "status", "--porcelain"), "", "no rebase may be left in flight");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("remoteHeadSha", () => {
  it("only counts the exact branch, not one whose path ends the same", () => {
    const out = "aaa\trefs/heads/feature/main\nbbb\trefs/heads/main\n";
    assert.equal(remoteHeadSha(out, "main"), "bbb");
    assert.equal(remoteHeadSha("aaa\trefs/heads/feature/main\n", "main"), null);
    assert.equal(remoteHeadSha("", "main"), null);
  });
});

describe("pushBranch with tasks running side by side (real git repos)", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { simpleGit } = await import("simple-git");
  const { pushBranch, verifyBranchPushed, pullAndSyncWorkingRepo, RemoteBranchConflictError } = await import("../git");

  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const roots: string[] = [];
  after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

  /** A bare origin with one commit on main, and a function making a task's own shallow workspace. */
  function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-push-"));
    roots.push(root);
    const origin = path.join(root, "origin.git");
    run(root, "init", "--bare", "-b", "main", origin);
    const workspace = (name: string, branch = "main", newBranch?: string) => {
      const dir = path.join(root, name);
      run(root, "clone", "--depth", "1", ...(branch ? ["--branch", branch] : []), `file://${origin}`, dir);
      run(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      run(dir, "config", "user.name", name);
      run(dir, "config", "user.email", `${name}@example.com`);
      if (newBranch) run(dir, "checkout", "-b", newBranch);
      return dir;
    };
    const commit = (dir: string, file: string, content: string, message = `change ${file}`) => {
      fs.writeFileSync(path.join(dir, file), content);
      run(dir, "add", ".");
      run(dir, "commit", "-m", message);
      return run(dir, "rev-parse", "HEAD");
    };
    const seed = workspace("seed", "");
    run(seed, "checkout", "-B", "main");
    commit(seed, "a.txt", "one\ntwo\nthree\n", "init");
    run(seed, "push", "origin", "main");
    const show = (ref: string, file: string) => run(origin, "show", `${ref}:${file}`);
    const contains = (ref: string, sha: string) => run(origin, "rev-list", ref).split("\n").includes(sha);
    const tip = (ref: string) => run(origin, "rev-parse", ref);
    return { root, origin, workspace, commit, show, contains, tip };
  }

  it("keeps the other task's commits when both push to the same shared branch", async () => {
    const { workspace, commit, show, contains, tip } = setup();
    const a = workspace("task-a"), b = workspace("task-b");
    commit(a, "from-a.txt", "a\n");
    const other = commit(b, "from-b.txt", "b\n");
    assert.deepEqual(await pushBranch(b, "main", undefined, true), { rebasedOnto: null });
    assert.deepEqual(await pushBranch(a, "main", undefined, true), { rebasedOnto: other });
    assert.equal(await verifyBranchPushed(a, "main"), tip("main"));
    assert.ok(contains("main", other));
    assert.equal(show("main", "from-a.txt"), "a");
    assert.equal(show("main", "from-b.txt"), "b");
  });

  it("starts over when origin moves between the check and the push", async () => {
    const { origin, workspace, commit, contains, show } = setup();
    const a = workspace("task-a"), b = workspace("task-b");
    commit(a, "from-a.txt", "a\n");
    const other = commit(b, "from-b.txt", "b\n");
    // The first push of task A is beaten by task B's, from inside A's own pre-push hook.
    const marker = path.join(a, ".git", "raced");
    fs.writeFileSync(path.join(a, ".git", "hooks", "pre-push"), `#!/bin/sh\n[ -e "${marker}" ] && exit 0\ntouch "${marker}"\ngit -C "${b}" push -q "file://${origin}" main:main\n`, { mode: 0o755 });
    await pushBranch(a, "main", undefined, true);
    assert.ok(fs.existsSync(marker));
    assert.ok(contains("main", other));
    assert.equal(show("main", "from-a.txt"), "a");
  });

  it("pushes nothing on a conflict, and the retry can resolve it", async () => {
    const { workspace, commit, show, contains, tip } = setup();
    const a = workspace("task-a"), b = workspace("task-b");
    const mine = commit(a, "a.txt", "one\nTWO from a\nthree\n");
    const other = commit(b, "a.txt", "one\nTWO from b\nthree\n");
    await pushBranch(b, "main", undefined, true);
    await assert.rejects(pushBranch(a, "main", undefined, true), RemoteBranchConflictError);
    assert.equal(tip("main"), other);
    assert.equal(run(a, "rev-parse", "HEAD"), mine, "the work stays committed in the workspace");
    assert.equal(run(a, "status", "--porcelain"), "");

    const sync = await pullAndSyncWorkingRepo(simpleGit(a), "main");
    assert.equal(sync.hadConflicts, true);
    assert.equal(run(a, "rev-parse", "HEAD"), mine, "the resume doesn't pick a side either");

    // What the agent is asked to do.
    run(a, "fetch", "origin", "main");
    assert.throws(() => run(a, "rebase", "FETCH_HEAD"));
    fs.writeFileSync(path.join(a, "a.txt"), "one\nTWO from b and a\nthree\n");
    run(a, "add", ".");
    run(a, "-c", "core.editor=true", "rebase", "--continue");
    await pushBranch(a, "main", undefined, true);
    assert.ok(contains("main", other));
    assert.match(show("main", "a.txt"), /from b and a/);
  });

  it("doesn't force an agent branch over commits another task pushed to it", async () => {
    const { workspace, commit, contains, show } = setup();
    const a = workspace("task-a", "main", "agent/a");
    commit(a, "from-a.txt", "a\n");
    await pushBranch(a, "agent/a");
    const b = workspace("task-b", "agent/a");
    const other = commit(b, "from-b.txt", "b\n");
    await pushBranch(b, "agent/a", undefined, true);
    commit(a, "more-a.txt", "a\n");
    assert.deepEqual(await pushBranch(a, "agent/a"), { rebasedOnto: other });
    assert.ok(contains("agent/a", other));
    assert.equal(show("agent/a", "more-a.txt"), "a");
  });

  it("still replaces its own earlier version after rebasing onto the base branch", async () => {
    const { workspace, commit, contains, tip } = setup();
    const a = workspace("task-a", "main", "agent/a");
    const old = commit(a, "from-a.txt", "a\n");
    await pushBranch(a, "agent/a");
    const b = workspace("task-b");
    const base = commit(b, "from-b.txt", "b\n");
    await pushBranch(b, "main", undefined, true);
    const sync = await pullAndSyncWorkingRepo(simpleGit(a, { allowConfig: ["remote.origin.fetch"] }), "agent/a", "main");
    assert.equal(sync.hadConflicts, false);
    assert.deepEqual(await pushBranch(a, "agent/a"), { rebasedOnto: null });
    assert.equal(tip("agent/a"), run(a, "rev-parse", "HEAD"));
    assert.ok(contains("agent/a", base));
    assert.ok(!contains("agent/a", old));
  });

  it("replaces a previous run's push from a fresh workspace only when it is this task's own", async () => {
    const { workspace, commit, contains, tip } = setup();
    const first = workspace("run-1", "main", "agent/a");
    const own = commit(first, "from-a.txt", "first try\n");
    await pushBranch(first, "agent/a");
    // A clean second run knows the sha the first one recorded (possibly abbreviated).
    const second = workspace("run-2", "main", "agent/a");
    commit(second, "from-a.txt", "second try\n");
    await pushBranch(second, "agent/a", undefined, false, own.slice(0, 7));
    assert.equal(tip("agent/a"), run(second, "rev-parse", "HEAD"));
    // Somebody else's commit on top is not ours to replace.
    const b = workspace("task-b", "agent/a");
    const other = commit(b, "from-b.txt", "b\n");
    await pushBranch(b, "agent/a", undefined, true);
    const third = workspace("run-3", "main", "agent/a");
    commit(third, "from-c.txt", "third try\n");
    await pushBranch(third, "agent/a", undefined, false, run(second, "rev-parse", "HEAD"));
    assert.ok(contains("agent/a", other));
  });

  it("verifyBranchPushed notices when origin lacks the local commit", async () => {
    const { workspace, commit } = setup();
    const a = workspace("task-a"), b = workspace("task-b");
    commit(a, "from-a.txt", "a\n");
    commit(b, "from-b.txt", "b\n");
    await pushBranch(b, "main", undefined, true);
    await assert.rejects(verifyBranchPushed(a, "main"), /push verification failed/);
  });
});

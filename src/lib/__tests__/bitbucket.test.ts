import { test } from "node:test";
import assert from "node:assert/strict";
import { bitbucketAuthHeader, parseBitbucketRepo } from "../bitbucket";
import { detectProvider, parsePRNumber, resolvePrHost } from "../pr-creator";
import { injectToken, isSshUrl, tokenBasicAuth } from "../git-auth";

test("parseBitbucketRepo: Cloud URLs", () => {
  for (const url of ["https://bitbucket.org/acme/api.git", "https://bitbucket.org/acme/api", "git@bitbucket.org:acme/api.git", "https://joe@bitbucket.org/acme/api.git"]) {
    assert.deepEqual(parseBitbucketRepo(url), { kind: "cloud", workspace: "acme", slug: "api" }, url);
  }
});

test("parseBitbucketRepo: Data Center clone and browse URLs", () => {
  assert.deepEqual(parseBitbucketRepo("https://bb.example.com/scm/ACME/api.git"), { kind: "server", apiBase: "https://bb.example.com", project: "ACME", slug: "api" });
  assert.deepEqual(parseBitbucketRepo("https://bb.example.com/bitbucket/scm/acme/api.git"), { kind: "server", apiBase: "https://bb.example.com/bitbucket", project: "acme", slug: "api" });
  assert.deepEqual(parseBitbucketRepo("ssh://git@bb.example.com:7999/acme/api.git"), { kind: "server", apiBase: "https://bb.example.com", project: "acme", slug: "api" });
  assert.deepEqual(parseBitbucketRepo("https://bb.example.com/projects/ACME/repos/api/browse"), { kind: "server", apiBase: "https://bb.example.com", project: "ACME", slug: "api" });
  // Settings → Git base URL wins (e.g. the API is behind a different host than SSH).
  assert.equal((parseBitbucketRepo("ssh://git@git.example.com:7999/acme/api.git", "https://bb.example.com/") as { apiBase: string }).apiBase, "https://bb.example.com");
  assert.throws(() => parseBitbucketRepo("not a url"));
});

test("bitbucketAuthHeader: user:secret is Basic, a bare token is Bearer", () => {
  assert.equal(bitbucketAuthHeader("abc"), "Bearer abc");
  assert.equal(bitbucketAuthHeader("joe:app-pass"), `Basic ${Buffer.from("joe:app-pass").toString("base64")}`);
});

test("provider detection and dispatch", () => {
  assert.equal(detectProvider("git@bitbucket.org:acme/api.git"), "bitbucket");
  assert.equal(detectProvider("https://bitbucket.example.com/scm/a/b.git"), "bitbucket");
  assert.equal(parsePRNumber("https://bitbucket.org/acme/api/pull-requests/17"), 17);
  assert.equal(parsePRNumber("https://bb.example.com/projects/A/repos/b/pull-requests/9/overview"), 9);
  assert.deepEqual(resolvePrHost("https://bitbucket.org/a/b.git", { provider: "github", baseUrl: "" }), { provider: "bitbucket", baseUrl: "" });
  // A self-hosted Bitbucket on an unrecognised host uses the Settings → Git provider + base URL.
  assert.deepEqual(resolvePrHost("ssh://git@git.corp:7999/a/b.git", { provider: "bitbucket", baseUrl: "https://git.corp" }), { provider: "bitbucket", baseUrl: "https://git.corp" });
  // Self-hosted GitLab detected by host → its own origin, not gitlab.com.
  assert.deepEqual(resolvePrHost("git@gitlab.corp.io:a/b.git", { provider: "github", baseUrl: "" }), { provider: "gitlab", baseUrl: "https://gitlab.corp.io" });
  assert.deepEqual(resolvePrHost("https://gitlab.com/a/b.git", { provider: "gitlab", baseUrl: "https://gitlab.corp.io" }), { provider: "gitlab", baseUrl: "https://gitlab.corp.io" });
  assert.deepEqual(resolvePrHost("https://git.corp/a/b.git", { provider: "gitlab", baseUrl: "" }), { provider: "gitlab", baseUrl: "https://gitlab.com" });
});

test("HTTPS token user per host", () => {
  assert.deepEqual(tokenBasicAuth("https://bitbucket.org/a/b.git", "tok"), { username: "x-token-auth", password: "tok" });
  assert.deepEqual(tokenBasicAuth("https://github.com/a/b.git", "tok"), { username: "x-access-token", password: "tok" });
  assert.deepEqual(tokenBasicAuth("https://bitbucket.org/a/b.git", "joe:app:pw"), { username: "joe", password: "app:pw" });
  assert.equal(injectToken("https://bitbucket.org/a/b.git", "tok"), "https://x-token-auth:tok@bitbucket.org/a/b.git");
  assert.equal(injectToken("https://bitbucket.org/a/b.git", "joe@x.com:p/w"), "https://joe%40x.com:p%2Fw@bitbucket.org/a/b.git");
});

test("isSshUrl", () => {
  assert.equal(isSshUrl("git@github.com:a/b.git"), true);
  assert.equal(isSshUrl("ssh://git@bb.example.com:7999/a/b.git"), true);
  assert.equal(isSshUrl("https://github.com/a/b.git"), false);
  assert.equal(isSshUrl("https://joe@github.com/a/b.git"), false);
});

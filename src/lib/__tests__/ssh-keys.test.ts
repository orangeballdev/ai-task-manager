import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { buildSshCommand, generateEd25519Key, parsePrivateKey, sanitizeKeyComment } from "../ssh-keys";

function hasSshKeygen(): boolean {
  try {
    execFileSync("ssh-keygen", ["-?"], { stdio: "ignore" });
    return true;
  } catch (err) {
    // ssh-keygen -? exits non-zero but exists; ENOENT means it's missing.
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

test("generateEd25519Key: OpenSSH private key whose public half round-trips through parsePrivateKey", () => {
  const k = generateEd25519Key("joe@example.com laptop");
  assert.match(k.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n-----END OPENSSH PRIVATE KEY-----\n$/);
  assert.equal(k.keyType, "ssh-ed25519");
  assert.match(k.publicKey, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+ joe@example.com-laptop$/);
  assert.match(k.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  const parsed = parsePrivateKey(k.privateKey);
  assert.ok(parsed.ok);
  assert.equal(parsed.publicKey, k.publicKey);
  assert.equal(parsed.fingerprint, k.fingerprint);
});

test("generateEd25519Key: ssh-keygen agrees on the public key and fingerprint", { skip: !hasSshKeygen() }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ssh-keys-test-"));
  try {
    const k = generateEd25519Key("ctm");
    const file = path.join(dir, "id");
    writeFileSync(file, k.privateKey, { mode: 0o600 });
    assert.equal(execFileSync("ssh-keygen", ["-y", "-f", file]).toString().trim(), k.publicKey);
    assert.ok(execFileSync("ssh-keygen", ["-lf", file]).toString().includes(k.fingerprint));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsePrivateKey: OpenSSH keys made by ssh-keygen (RSA, ECDSA) and refuses passphrases", { skip: !hasSshKeygen() }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ssh-keys-test-"));
  try {
    for (const [type, extra] of [["rsa", ["-b", "2048"]], ["ecdsa", []], ["ed25519", []]] as const) {
      const file = path.join(dir, type);
      execFileSync("ssh-keygen", ["-q", "-t", type, ...extra, "-N", "", "-C", `c-${type}`, "-f", file]);
      const parsed = parsePrivateKey(readFileSync(file, "utf8"));
      assert.ok(parsed.ok, type);
      assert.equal(parsed.publicKey, readFileSync(`${file}.pub`, "utf8").trim());
      assert.ok(execFileSync("ssh-keygen", ["-lf", `${file}.pub`]).toString().includes(parsed.fingerprint));
    }
    const enc = path.join(dir, "enc");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "secret", "-f", enc]);
    const parsed = parsePrivateKey(readFileSync(enc, "utf8"));
    assert.equal(parsed.ok, false);
    assert.match(!parsed.ok ? parsed.error : "", /passphrase/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsePrivateKey: PEM keys (PKCS#1 RSA, PKCS#8 EC) get an OpenSSH public key", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const r = parsePrivateKey(rsa);
  assert.ok(r.ok);
  assert.equal(r.keyType, "ssh-rsa");
  assert.match(r.publicKey, /^ssh-rsa AAAAB3NzaC1yc2E/);
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const e = parsePrivateKey(ec);
  assert.ok(e.ok);
  assert.equal(e.keyType, "ecdsa-sha2-nistp256");
});

test("parsePrivateKey: helpful errors for public keys, garbage and CRLF line endings", () => {
  const pub = generateEd25519Key("x").publicKey;
  assert.match((parsePrivateKey(pub) as { error: string }).error, /public key/);
  assert.match((parsePrivateKey("hello") as { error: string }).error, /doesn't look like a private key/);
  assert.match((parsePrivateKey("") as { error: string }).error, /Paste/);
  const crlf = generateEd25519Key("x").privateKey.replace(/\n/g, "\r\n");
  const parsed = parsePrivateKey(crlf);
  assert.ok(parsed.ok);
  assert.ok(!parsed.privateKey.includes("\r"));
  assert.ok(parsed.privateKey.endsWith("-----\n"));
});

test("buildSshCommand: only the given keys, never the host's keys or agent", () => {
  const cmd = buildSshCommand(["/tmp/ctm-ssh/users/u1/k1", "/tmp/a b/k2"]);
  assert.match(cmd, /^ssh -i \/tmp\/ctm-ssh\/users\/u1\/k1 -i '\/tmp\/a b\/k2' /);
  assert.match(cmd, /-o IdentitiesOnly=yes/);
  assert.match(cmd, /-o IdentityAgent=none/);
  assert.doesNotMatch(cmd, /IdentityFile=none/);
  // No keys: explicitly none, so ssh doesn't fall back to ~/.ssh/id_*.
  assert.match(buildSshCommand([]), /^ssh -o IdentityFile=none -o IdentitiesOnly=yes -o IdentityAgent=none/);
});

test("sanitizeKeyComment keeps one printable line", () => {
  assert.equal(sanitizeKeyComment("joe@x.com  my\nlaptop\u0000"), "joe@x.com-mylaptop");
});

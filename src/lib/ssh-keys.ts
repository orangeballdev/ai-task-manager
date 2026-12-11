// Pure SSH key handling for per-account keys (UserSshKey): generating an ed25519 key
// pair in OpenSSH format, reading the public half out of an imported private key, and
// building the `ssh` command git runs with. No DB, no filesystem — unit-tested in
// src/lib/__tests__/ssh-keys.test.ts. The store (src/lib/ssh-keys-store.ts) does the I/O.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "crypto";

export interface SshKeyInfo {
  keyType: string;
  /** OpenSSH one-line public key: "<type> <base64> [comment]". */
  publicKey: string;
  /** "SHA256:<base64, unpadded>", as `ssh-keygen -lf` prints it. */
  fingerprint: string;
}

export interface GeneratedSshKey extends SshKeyInfo {
  privateKey: string;
}

const OPENSSH_HEADER = "-----BEGIN OPENSSH PRIVATE KEY-----";
const OPENSSH_FOOTER = "-----END OPENSSH PRIVATE KEY-----";
const AUTH_MAGIC = Buffer.from("openssh-key-v1\0", "latin1");

// ---- SSH wire encoding -------------------------------------------------------------

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

function sshString(data: Buffer | string): Buffer {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Buffer.concat([u32(buf.length), buf]);
}

/** SSH mpint: big-endian two's complement, with a leading zero byte when the top bit is set. */
function sshMpint(unsigned: Buffer): Buffer {
  let i = 0;
  while (i < unsigned.length - 1 && unsigned[i] === 0) i++;
  let b = unsigned.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return sshString(b);
}

class Reader {
  private off = 0;
  constructor(private readonly buf: Buffer) {}
  u32(): number {
    if (this.off + 4 > this.buf.length) throw new Error("truncated key");
    const n = this.buf.readUInt32BE(this.off);
    this.off += 4;
    return n;
  }
  bytes(): Buffer {
    const len = this.u32();
    if (this.off + len > this.buf.length) throw new Error("truncated key");
    const b = this.buf.subarray(this.off, this.off + len);
    this.off += len;
    return b;
  }
  string(): string {
    return this.bytes().toString("utf8");
  }
}

export function fingerprintOfBlob(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

function infoFromBlob(blob: Buffer, comment?: string): SshKeyInfo {
  const keyType = new Reader(blob).string();
  const c = comment?.trim().replace(/\s+/g, " ");
  return {
    keyType,
    publicKey: `${keyType} ${blob.toString("base64")}${c ? ` ${c}` : ""}`,
    fingerprint: fingerprintOfBlob(blob),
  };
}

// ---- Generation -------------------------------------------------------------------

/** Comments end up in the public key line; keep them to one short, printable line. */
export function sanitizeKeyComment(comment: string): string {
  return comment.replace(/[^\x21-\x7e ]/g, "").trim().replace(/\s+/g, "-").slice(0, 100);
}

/** A new ed25519 key pair, private half in the unencrypted OpenSSH format ssh reads. */
export function generateEd25519Key(comment: string): GeneratedSshKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const c = sanitizeKeyComment(comment);

  const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(pub)]);
  const check = randomBytes(4);
  let priv = Buffer.concat([
    check,
    check,
    sshString("ssh-ed25519"),
    sshString(pub),
    sshString(Buffer.concat([seed, pub])),
    sshString(c),
  ]);
  // Pad to the cipher block size (8 for "none") with 1, 2, 3, …
  const pad: number[] = [];
  for (let i = 1; (priv.length + pad.length) % 8 !== 0; i++) pad.push(i);
  priv = Buffer.concat([priv, Buffer.from(pad)]);

  const body = Buffer.concat([
    AUTH_MAGIC,
    sshString("none"),
    sshString("none"),
    sshString(""),
    u32(1),
    sshString(blob),
    sshString(priv),
  ]).toString("base64");
  const lines = body.match(/.{1,70}/g) ?? [];
  return {
    ...infoFromBlob(blob, c),
    privateKey: `${OPENSSH_HEADER}\n${lines.join("\n")}\n${OPENSSH_FOOTER}\n`,
  };
}

// ---- Import -----------------------------------------------------------------------

/** Line endings normalised and a trailing newline — OpenSSH refuses keys without one. */
export function normalizePrivateKey(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim() + "\n";
}

export type ParsedPrivateKey = ({ ok: true; privateKey: string } & SshKeyInfo) | { ok: false; error: string };

function parseOpenSsh(pem: string): ParsedPrivateKey {
  const b64 = pem.replace(OPENSSH_HEADER, "").replace(OPENSSH_FOOTER, "").replace(/\s+/g, "");
  const raw = Buffer.from(b64, "base64");
  if (!raw.subarray(0, AUTH_MAGIC.length).equals(AUTH_MAGIC)) {
    return { ok: false, error: "This isn't a valid OpenSSH private key." };
  }
  try {
    const r = new Reader(raw.subarray(AUTH_MAGIC.length));
    const cipher = r.string();
    r.string(); // kdf name
    r.bytes(); // kdf options
    if (cipher !== "none") {
      return { ok: false, error: "This key is protected by a passphrase. Remove it first (ssh-keygen -p -f <file>), since tasks run unattended." };
    }
    const n = r.u32();
    if (n !== 1) return { ok: false, error: "The file must hold exactly one key." };
    const blob = r.bytes();
    const priv = new Reader(r.bytes());
    const c1 = priv.u32();
    const c2 = priv.u32();
    if (c1 !== c2) return { ok: false, error: "This key is corrupt (check bytes don't match)." };
    const type = priv.string();
    // Skip the type-specific fields to reach the comment; the count depends on the type.
    const fields: Record<string, number> = {
      "ssh-ed25519": 2,
      "ssh-rsa": 6,
      "ecdsa-sha2-nistp256": 3,
      "ecdsa-sha2-nistp384": 3,
      "ecdsa-sha2-nistp521": 3,
      "sk-ssh-ed25519@openssh.com": 0,
      "sk-ecdsa-sha2-nistp256@openssh.com": 0,
    };
    if (!(type in fields)) return { ok: false, error: `Unsupported key type ${type}.` };
    if (type.startsWith("sk-")) {
      return { ok: false, error: "Hardware security keys (sk-…) need the physical key present, so they can't be used by tasks." };
    }
    let comment = "";
    try {
      for (let i = 0; i < fields[type]; i++) priv.bytes();
      comment = priv.string();
    } catch {
      comment = "";
    }
    return { ok: true, privateKey: normalizePrivateKey(pem), ...infoFromBlob(blob, comment) };
  } catch {
    return { ok: false, error: "This isn't a valid OpenSSH private key." };
  }
}

const EC_CURVES: Record<string, { name: string; ssh: string }> = {
  "P-256": { name: "nistp256", ssh: "ecdsa-sha2-nistp256" },
  "P-384": { name: "nistp384", ssh: "ecdsa-sha2-nistp384" },
  "P-521": { name: "nistp521", ssh: "ecdsa-sha2-nistp521" },
};

function parsePem(pem: string): ParsedPrivateKey {
  if (/ENCRYPTED/.test(pem)) {
    return { ok: false, error: "This key is protected by a passphrase. Remove it first (ssh-keygen -p -f <file>), since tasks run unattended." };
  }
  let jwk: Record<string, string>;
  try {
    jwk = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" }) as Record<string, string>;
  } catch {
    return { ok: false, error: "This private key couldn't be read." };
  }
  const b = (v: string) => Buffer.from(v, "base64url");
  let blob: Buffer;
  if (jwk.kty === "RSA") {
    blob = Buffer.concat([sshString("ssh-rsa"), sshMpint(b(jwk.e)), sshMpint(b(jwk.n))]);
  } else if (jwk.kty === "EC" && EC_CURVES[jwk.crv]) {
    const curve = EC_CURVES[jwk.crv];
    const point = Buffer.concat([Buffer.from([4]), b(jwk.x), b(jwk.y)]);
    blob = Buffer.concat([sshString(curve.ssh), sshString(curve.name), sshString(point)]);
  } else if (jwk.kty === "OKP" && jwk.crv === "Ed25519") {
    blob = Buffer.concat([sshString("ssh-ed25519"), sshString(b(jwk.x))]);
  } else {
    return { ok: false, error: "Unsupported key type." };
  }
  return { ok: true, privateKey: normalizePrivateKey(pem), ...infoFromBlob(blob) };
}

/**
 * Validates a pasted private key and derives its public key and fingerprint. Accepts the
 * OpenSSH format (`ssh-keygen`'s default) and PEM (RSA, EC, PKCS#8). Passphrase-protected
 * and hardware-backed keys are refused: tasks run without anyone to unlock them.
 */
export function parsePrivateKey(text: unknown): ParsedPrivateKey {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "Paste a private key." };
  if (text.length > 20_000) return { ok: false, error: "That's too long to be an SSH private key." };
  const pem = normalizePrivateKey(text);
  if (/^ssh-|^ecdsa-/.test(pem)) {
    return { ok: false, error: "That's a public key. Paste the private key (the file without .pub)." };
  }
  if (pem.startsWith(OPENSSH_HEADER)) return parseOpenSsh(pem);
  if (/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) return parsePem(pem);
  return { ok: false, error: "That doesn't look like a private key. It should start with -----BEGIN." };
}

// ---- ssh command ------------------------------------------------------------------

/**
 * The `ssh` command git runs (core.sshCommand / GIT_SSH_COMMAND). Only the given key
 * files are offered — never the worker host's ~/.ssh keys or a forwarded agent — so a
 * task can only reach what its owner's keys can.
 */
export function buildSshCommand(keyPaths: readonly string[]): string {
  const ids = keyPaths.length > 0 ? keyPaths.map((p) => `-i ${shellQuote(p)}`).join(" ") : "-o IdentityFile=none";
  return `ssh ${ids} -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
}

function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

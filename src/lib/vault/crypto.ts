/**
 * Envelope encryption for vault secrets (docs/design/secrets-vault.md §6.1).
 *
 * Each secret value is encrypted with its own random 256-bit data key (DEK), AES-256-GCM,
 * bound to the secret's id as additional authenticated data so ciphertext can't be moved
 * between rows. The DEK is itself encrypted ("wrapped") by a key-encryption key (KEK) from a
 * KeyProvider — the env key ring here, a KMS later. The database alone can't read a secret.
 *
 *   ciphertext = "v1:" + b64(iv | tag | AES-GCM(value, DEK, aad = "vault:<id>"))
 *   wrappedKey = "<keyId>:" + b64(iv | tag | AES-GCM(DEK, KEK, aad = "dek:<id>"))
 *
 * Pure apart from `crypto`; unit-tested in vault.test.ts.
 */
import crypto from "crypto";

const VALUE_VERSION = "v1";

export class VaultDecryptError extends Error {
  constructor(message = "This secret can't be decrypted (was SECRETS_MASTER_KEY changed?). Store the value again.") {
    super(message);
    this.name = "VaultDecryptError";
  }
}

/** Wraps and unwraps data keys. The env key ring implements it; KMS providers will too. */
export interface KeyProvider {
  /** Id of the key new data keys are wrapped with. */
  currentKeyId: string;
  wrap(dek: Buffer, aad: string): string;
  unwrap(wrapped: string, aad: string): Buffer;
  /** Whether the key that wrapped this blob is the current one (rotation). */
  isCurrent(wrapped: string): boolean;
}

/** 32-byte key from any key material: 64 hex chars are used as-is, anything else is hashed. */
export function deriveVaultKey(material: string): Buffer {
  const m = material.trim();
  if (/^[0-9a-f]{64}$/i.test(m)) return Buffer.from(m, "hex");
  return crypto.createHash("sha256").update(`ctm-vault-kek:${m}`).digest();
}

function gcmSeal(plain: Buffer, key: Buffer, aad: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

function gcmOpen(payload: string, key: Buffer, aad: string): Buffer {
  const raw = Buffer.from(payload, "base64");
  if (raw.length < 29) throw new VaultDecryptError("Stored secret is truncated.");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  } catch {
    throw new VaultDecryptError();
  }
}

/**
 * A ring of KEKs: the current one wraps new data keys; previous ones still unwrap old ones
 * until rewrapped. Key ids are `[A-Za-z0-9_.-]+`.
 */
export function createKeyRing(current: { id: string; key: Buffer }, previous: { id: string; key: Buffer }[] = []): KeyProvider {
  const keys = new Map<string, Buffer>();
  for (const k of previous) keys.set(k.id, k.key);
  keys.set(current.id, current.key);
  const split = (wrapped: string): [string, string] => {
    const i = wrapped.indexOf(":");
    if (i <= 0) throw new VaultDecryptError("Unknown wrapped-key format.");
    return [wrapped.slice(0, i), wrapped.slice(i + 1)];
  };
  return {
    currentKeyId: current.id,
    wrap: (dek, aad) => `${current.id}:${gcmSeal(dek, current.key, aad)}`,
    unwrap: (wrapped, aad) => {
      const [id, payload] = split(wrapped);
      const key = keys.get(id);
      if (!key) throw new VaultDecryptError(`The key "${id}" this secret was stored with isn't configured (SECRETS_PREVIOUS_KEYS).`);
      const dek = gcmOpen(payload, key, aad);
      if (dek.length !== 32) throw new VaultDecryptError("Stored data key has the wrong size.");
      return dek;
    },
    isCurrent: (wrapped) => split(wrapped)[0] === current.id,
  };
}

/**
 * Parses `SECRETS_PREVIOUS_KEYS` ("id:material,id:material"). Invalid entries are skipped —
 * they'd only make old secrets unreadable, which the decrypt error then explains.
 */
export function parsePreviousKeys(raw: string | undefined | null): { id: string; key: Buffer }[] {
  if (!raw) return [];
  const out: { id: string; key: Buffer }[] = [];
  for (const part of raw.split(",")) {
    const i = part.indexOf(":");
    if (i <= 0) continue;
    const id = part.slice(0, i).trim();
    const material = part.slice(i + 1).trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id) || !material) continue;
    out.push({ id, key: deriveVaultKey(material) });
  }
  return out;
}

export interface SealedSecret {
  ciphertext: string;
  wrappedKey: string;
  keyId: string;
}

const valueAad = (secretId: string) => `vault:${secretId}`;
const dekAad = (secretId: string) => `dek:${secretId}`;

/** Encrypts `value` for the secret `secretId` under a fresh data key. */
export function sealSecretValue(secretId: string, value: string, keys: KeyProvider): SealedSecret {
  if (!secretId) throw new Error("A secret id is required to seal a value.");
  const dek = crypto.randomBytes(32);
  try {
    const ciphertext = `${VALUE_VERSION}:${gcmSeal(Buffer.from(value, "utf8"), dek, valueAad(secretId))}`;
    return { ciphertext, wrappedKey: keys.wrap(dek, dekAad(secretId)), keyId: keys.currentKeyId };
  } finally {
    dek.fill(0);
  }
}

export function openSecretValue(secretId: string, sealed: { ciphertext: string; wrappedKey: string }, keys: KeyProvider): string {
  const [version, payload] = sealed.ciphertext.split(":", 2);
  if (version !== VALUE_VERSION || !payload) throw new VaultDecryptError("Unknown secret format.");
  const dek = keys.unwrap(sealed.wrappedKey, dekAad(secretId));
  try {
    return gcmOpen(payload, dek, valueAad(secretId)).toString("utf8");
  } finally {
    dek.fill(0);
  }
}

/** Re-wraps a secret's data key under the current KEK (rotation); the ciphertext is unchanged. */
export function rewrapSecret(secretId: string, wrappedKey: string, keys: KeyProvider): { wrappedKey: string; keyId: string } {
  const dek = keys.unwrap(wrappedKey, dekAad(secretId));
  try {
    return { wrappedKey: keys.wrap(dek, dekAad(secretId)), keyId: keys.currentKeyId };
  } finally {
    dek.fill(0);
  }
}

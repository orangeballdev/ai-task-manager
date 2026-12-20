/**
 * Encryption at rest for connector credentials (OAuth access/refresh tokens).
 *
 * AES-256-GCM with a random 96-bit IV per value; stored as
 * `v1:<base64(iv | authTag | ciphertext)>`. The key comes from
 * `CONNECTORS_ENCRYPTION_KEY` (any string; it's hashed to 32 bytes) or, when that's
 * unset, a random key generated once into `connectors.key` next to the SQLite
 * database (0600) — see loadConnectorKey() in src/lib/connectors/store.ts. Pure apart
 * from `crypto`; unit-tested.
 */
import crypto from "crypto";

const VERSION = "v1";

/** 32-byte key from any key material (hex/base64 or a passphrase). */
export function deriveConnectorKey(material: string): Buffer {
  return crypto.createHash("sha256").update(`ctm-connectors:${material}`).digest();
}

export function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")}`;
}

export class ConnectorDecryptError extends Error {
  constructor(message = "Stored connector credentials can't be decrypted (was CONNECTORS_ENCRYPTION_KEY changed?). Reconnect the account.") {
    super(message);
    this.name = "ConnectorDecryptError";
  }
}

export function decryptSecret(blob: string, key: Buffer): string {
  const [version, payload] = blob.split(":", 2);
  if (version !== VERSION || !payload) throw new ConnectorDecryptError("Unknown credential format.");
  const raw = Buffer.from(payload, "base64");
  if (raw.length < 29) throw new ConnectorDecryptError("Credential blob is truncated.");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new ConnectorDecryptError();
  }
}

/** The decrypted credentials of a connector. */
export interface ConnectorCredentials {
  accessToken: string;
  refreshToken?: string;
  /** ISO time the access token expires; absent = doesn't expire (Notion's older tokens). */
  expiresAt?: string;
}

export function sealCredentials(creds: ConnectorCredentials, key: Buffer): string {
  return encryptSecret(JSON.stringify(creds), key);
}

export function openCredentials(blob: string, key: Buffer): ConnectorCredentials {
  const parsed = JSON.parse(decryptSecret(blob, key)) as Partial<ConnectorCredentials>;
  if (!parsed || typeof parsed.accessToken !== "string") throw new ConnectorDecryptError("Credential blob has no access token.");
  return {
    accessToken: parsed.accessToken,
    ...(typeof parsed.refreshToken === "string" && { refreshToken: parsed.refreshToken }),
    ...(typeof parsed.expiresAt === "string" && { expiresAt: parsed.expiresAt }),
  };
}

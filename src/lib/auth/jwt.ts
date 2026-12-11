// Just enough JSON Web Token handling to check an ID token an OpenID Connect provider
// signed: decode it, verify its signature against a JWKS key, and check the registered
// claims. Ported from ObiStack's API (apps/api/src/auth/providers/jwt.ts) so provider
// sign-in here accepts and refuses exactly the same tokens. Pure; unit-tested in
// src/lib/__tests__/oidc-jwt.test.ts.
//
//  - Only asymmetric algorithms. `none` and the HMAC family are refused outright (an HMAC
//    token "signed" with a JWKS public key is the classic algorithm-confusion hole), and
//    the key's type must match the algorithm's.
//  - The header never picks the key material: `jwk`, `jku` and `x5u` are ignored; keys
//    come only from the JWKS the issuer's discovery document names.
//  - Expiry is required, so a leaked token cannot be replayed forever.
import { constants, createPublicKey, verify as verifySignature, type JsonWebKey, type KeyObject } from "crypto";

export interface Jwk extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

export interface JwtHeader {
  alg: string;
  kid?: string;
  typ?: string;
}

export type JwtPayload = Record<string, unknown>;

/** Why a token was refused. `code` is for logs; `message` is a sentence a person can act on. */
export class JwtValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "JwtValidationError";
  }
}

interface AlgorithmSpec {
  kty: "RSA" | "EC" | "OKP";
  hash: string | null;
  pss?: boolean;
  crv?: string;
}

/** Every algorithm we accept. Anything else, including `none` and `HS256`, is refused. */
export const ALGORITHMS: Record<string, AlgorithmSpec> = {
  RS256: { kty: "RSA", hash: "sha256" },
  RS384: { kty: "RSA", hash: "sha384" },
  RS512: { kty: "RSA", hash: "sha512" },
  PS256: { kty: "RSA", hash: "sha256", pss: true },
  PS384: { kty: "RSA", hash: "sha384", pss: true },
  PS512: { kty: "RSA", hash: "sha512", pss: true },
  ES256: { kty: "EC", hash: "sha256", crv: "P-256" },
  ES384: { kty: "EC", hash: "sha384", crv: "P-384" },
  ES512: { kty: "EC", hash: "sha512", crv: "P-521" },
  EdDSA: { kty: "OKP", hash: null },
};

/** A token larger than this is not an ID token; refuse it before parsing. */
const MAX_TOKEN_LENGTH = 16 * 1024;

export interface DecodedJwt {
  header: JwtHeader;
  payload: JwtPayload;
  signingInput: string;
  signature: Buffer;
}

function parseSegment(segment: string, what: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new JwtValidationError("malformed", `The provider's token has an unreadable ${what}.`);
}

/** Splits and parses a compact JWS. Does not check anything but its shape. */
export function decodeJwt(token: string): DecodedJwt {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new JwtValidationError("malformed", "The provider did not return a usable token.");
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]*$/.test(part))) {
    // Five parts is an encrypted JWT (JWE), which we cannot read.
    throw new JwtValidationError(
      "malformed",
      parts.length === 5
        ? "The provider returned an encrypted token. Configure it to return a signed one."
        : "The provider did not return a signed JWT.",
    );
  }
  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];
  const header = parseSegment(rawHeader, "header");
  if (typeof header.alg !== "string") {
    throw new JwtValidationError("malformed", "The provider's token does not say how it was signed.");
  }
  return {
    header: {
      alg: header.alg,
      kid: typeof header.kid === "string" ? header.kid : undefined,
      typ: typeof header.typ === "string" ? header.typ : undefined,
    },
    payload: parseSegment(rawPayload, "body"),
    signingInput: `${rawHeader}.${rawPayload}`,
    signature: Buffer.from(rawSignature, "base64url"),
  };
}

/** Whether a JWKS key could have signed a token with this header. */
export function keyMatches(jwk: Jwk, header: JwtHeader): boolean {
  const spec = ALGORITHMS[header.alg];
  if (!spec || jwk.kty !== spec.kty) return false;
  if (jwk.use && jwk.use !== "sig") return false;
  if (jwk.alg && jwk.alg !== header.alg) return false;
  if (spec.crv && jwk.crv !== spec.crv) return false;
  if (header.kid !== undefined && jwk.kid !== header.kid) return false;
  return true;
}

function publicKeyOf(jwk: Jwk): KeyObject | undefined {
  try {
    // Only the public members, so a JWKS that wrongly publishes a private
    // key (`d`, `p`, `q`...) is still used as a public one.
    const { kty, n, e, crv, x, y } = jwk;
    return createPublicKey({ key: { kty, n, e, crv, x, y } as JsonWebKey, format: "jwk" });
  } catch {
    return undefined;
  }
}

/** Checks the signature with one key. False for a mismatch or an unusable key, never a throw. */
export function verifyWithKey(decoded: DecodedJwt, jwk: Jwk): boolean {
  const spec = ALGORITHMS[decoded.header.alg];
  if (!spec || !keyMatches(jwk, { ...decoded.header, kid: undefined })) return false;
  const key = publicKeyOf(jwk);
  if (!key) return false;
  const data = Buffer.from(decoded.signingInput);
  try {
    if (spec.kty === "RSA") {
      return verifySignature(
        spec.hash,
        data,
        spec.pss ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : key,
        decoded.signature,
      );
    }
    if (spec.kty === "EC") {
      return verifySignature(spec.hash, data, { key, dsaEncoding: "ieee-p1363" }, decoded.signature);
    }
    return verifySignature(null, data, key, decoded.signature);
  } catch {
    return false;
  }
}

export interface ClaimExpectations {
  /** Required `iss`, when the provider has one. */
  issuer?: string;
  /** `aud` must equal this or, as an array, contain it. */
  audience?: string;
  /** Required `nonce`. With `nonceIfPresent`, only checked when the token carries one. */
  nonce?: string;
  nonceIfPresent?: boolean;
  /** For an ID token with several audiences: `azp` must name us. */
  authorizedParty?: string;
  /** Seconds since the epoch. Defaults to now. */
  now?: number;
  /** How far apart our clock and the provider's may be. Defaults to 60 seconds. */
  clockToleranceSeconds?: number;
}

function numericClaim(payload: JwtPayload, name: string): number | undefined {
  const value = payload[name];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new JwtValidationError("invalid_claim", `The provider's token has an unreadable ${name} claim.`);
  }
  return value;
}

/** Checks the registered claims. Throws a `JwtValidationError` naming the first one that fails. */
export function validateClaims(payload: JwtPayload, expected: ClaimExpectations): void {
  const now = expected.now ?? Math.floor(Date.now() / 1000);
  const tolerance = expected.clockToleranceSeconds ?? 60;

  const exp = numericClaim(payload, "exp");
  if (exp === undefined) {
    throw new JwtValidationError("missing_exp", "The provider's token has no expiry, so it cannot be trusted.");
  }
  if (now - tolerance >= exp) {
    throw new JwtValidationError("expired", "The provider's token has expired. Try signing in again.");
  }
  const nbf = numericClaim(payload, "nbf");
  if (nbf !== undefined && now + tolerance < nbf) {
    throw new JwtValidationError("not_yet_valid", "The provider's token is not valid yet. Check the server clocks agree.");
  }
  const iat = numericClaim(payload, "iat");
  if (iat !== undefined && now + tolerance < iat) {
    throw new JwtValidationError("issued_in_future", "The provider's token was issued in the future. Check the server clocks agree.");
  }

  if (expected.issuer !== undefined && payload.iss !== expected.issuer) {
    throw new JwtValidationError("wrong_issuer", "The provider's token was issued by a different issuer than the one configured.");
  }

  if (expected.audience !== undefined) {
    const aud = payload.aud;
    const audiences = Array.isArray(aud) ? aud : [aud];
    if (!audiences.includes(expected.audience)) {
      throw new JwtValidationError("wrong_audience", "The provider's token was issued for a different client.");
    }
    if (expected.authorizedParty !== undefined && Array.isArray(aud) && aud.length > 1) {
      if (payload.azp !== expected.authorizedParty) {
        throw new JwtValidationError("wrong_audience", "The provider's token was issued for a different client.");
      }
    }
  }

  if (expected.nonce !== undefined) {
    const present = payload.nonce !== undefined;
    if ((present || !expected.nonceIfPresent) && payload.nonce !== expected.nonce) {
      throw new JwtValidationError("wrong_nonce", "The provider's token belongs to a different sign-in attempt. Try again.");
    }
  }
}

/** Finds the signing keys for a header. Implementations may refetch on an unknown `kid`. */
export type KeyResolver = (header: JwtHeader) => Promise<Jwk[]>;

export interface KeySelection {
  /**
   * Whether a token naming a key (`kid`) is checked only against the published
   * key with that id. On by default. Off, the `kid` is ignored and every
   * published key of the right type is tried, for a service whose JWKS keys
   * carry no id, or ids that do not match its tokens.
   */
  checkKid?: boolean;
}

/**
 * Decodes a token, verifies its signature with a key from `resolveKeys`, and
 * checks its claims. Returns the payload only when every check passes.
 */
export async function verifyJwt(
  token: string,
  resolveKeys: KeyResolver,
  expected: ClaimExpectations,
  selection: KeySelection = {},
): Promise<JwtPayload> {
  const decoded = decodeJwt(token);
  if (selection.checkKid === false) decoded.header.kid = undefined;
  if (!ALGORITHMS[decoded.header.alg]) {
    throw new JwtValidationError(
      "unsupported_alg",
      decoded.header.alg === "none" || decoded.header.alg.startsWith("HS")
        ? "The provider's token is not signed with a public key, so it cannot be checked."
        : `The provider's token uses an unsupported signing algorithm (${decoded.header.alg}).`,
    );
  }

  const candidates = (await resolveKeys(decoded.header)).filter((jwk) => keyMatches(jwk, decoded.header));
  if (candidates.length === 0) {
    throw new JwtValidationError(
      "unknown_key",
      "No key published by the provider's JWKS endpoint matches the token. Check the JWKS URL.",
    );
  }
  if (!candidates.some((jwk) => verifyWithKey(decoded, jwk))) {
    throw new JwtValidationError("bad_signature", "The provider's token signature does not verify.");
  }

  validateClaims(decoded.payload, expected);
  return decoded.payload;
}

/**
 * Reads a claim by name. An exact key wins, so a namespaced claim like
 * `https://example.com/email` works; otherwise a dotted path walks nested
 * objects, so `user.email` works too.
 */
export function readClaim(payload: Record<string, unknown>, name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(payload, name)) return payload[name];
  let current: unknown = payload;
  for (const part of name.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

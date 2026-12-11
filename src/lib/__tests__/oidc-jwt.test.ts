import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "crypto";
import { JwtValidationError, readClaim, verifyJwt, type Jwk } from "../auth/jwt";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: "jwk" }) as Jwk), kid: "k1", use: "sig", alg: "RS256" };
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

function token(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }, key: KeyObject = privateKey): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc(header)}.${enc(payload)}`;
  return `${input}.${sign("sha256", Buffer.from(input), key).toString("base64url")}`;
}

const now = Math.floor(Date.now() / 1000);
const claims = { iss: "https://idp.example.com/", aud: "cid", sub: "s1", nonce: "n", exp: now + 300 };
const expected = { issuer: "https://idp.example.com/", audience: "cid", authorizedParty: "cid", nonce: "n" };
const keys = async () => [jwk];

async function refusal(t: string, exp = expected): Promise<string> {
  try {
    await verifyJwt(t, keys, exp);
  } catch (err) {
    assert.ok(err instanceof JwtValidationError);
    return err.code;
  }
  assert.fail("expected the token to be refused");
}

test("verifyJwt accepts a token signed with a published key", async () => {
  assert.deepEqual(await verifyJwt(token(claims), keys, expected), claims);
});

test("verifyJwt refuses forged, unsigned and mismatched tokens", async () => {
  assert.equal(await refusal(token(claims, undefined, other.privateKey)), "bad_signature");
  assert.equal(await refusal(token(claims, { alg: "RS256", kid: "k2" })), "unknown_key");
  assert.equal(await refusal(`${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`), "unsupported_alg");
  assert.equal(await refusal(token({ ...claims, iss: "https://idp.example.com" })), "wrong_issuer");
  assert.equal(await refusal(token({ ...claims, aud: "other" })), "wrong_audience");
  assert.equal(await refusal(token({ ...claims, aud: ["other", "cid"], azp: "other" })), "wrong_audience");
  assert.equal(await refusal(token({ ...claims, nonce: "x" })), "wrong_nonce");
  assert.equal(await refusal(token({ ...claims, exp: now - 3600 })), "expired");
  const { exp: _exp, ...noExp } = claims;
  void _exp;
  assert.equal(await refusal(token(noExp)), "missing_exp");
});

test("readClaim: exact keys win, dotted paths walk nested objects", () => {
  const c = { "https://acme.com/email": "a@acme.com", user: { email: "b@acme.com" }, "user.email": "exact@acme.com" };
  assert.equal(readClaim(c, "https://acme.com/email"), "a@acme.com");
  assert.equal(readClaim(c, "user.email"), "exact@acme.com");
  assert.equal(readClaim({ user: { email: "b@acme.com" } }, "user.email"), "b@acme.com");
  assert.equal(readClaim(c, "missing.path"), undefined);
});

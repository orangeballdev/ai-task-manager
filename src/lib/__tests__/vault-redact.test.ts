/**
 * Unit tests for vault log redaction (src/lib/vault/redact.ts): exact values and their
 * encodings, well-known token shapes, and things that must NOT be redacted.
 *
 * Token-shaped fixtures are assembled at runtime with tok(): a literal provider token in the
 * source (even a fake one) trips GitHub push protection and blocks the push.
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/vault-redact.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { MIN_REDACTABLE_LENGTH, containsSecretValue, createRedactor, redactKnownSecrets, secretPlaceholder, secretVariants } from "../vault/redact";

/** Joins fragments, so no token-shaped literal appears in this file. */
const tok = (...parts: string[]) => parts.join("");

const STRIPE = tok("sk_", "live_", "51HxQz9ABCdefGHIjklMNOpqr");
const PASSWORD = "correct horse battery staple!";

function redactorWith(...pairs: [string, string][]) {
  const r = createRedactor();
  for (const [name, value] of pairs) assert.equal(r.add(name, value), true);
  return r;
}

describe("createRedactor — raw values", () => {
  it("replaces every occurrence with the secret's placeholder", () => {
    const r = redactorWith(["stripe-live", STRIPE]);
    const out = r.redact(`export KEY=${STRIPE}; curl -u ${STRIPE}: https://api.stripe.com # ${STRIPE}`);
    assert.ok(!out.includes(STRIPE));
    assert.equal(out.split(secretPlaceholder("stripe-live")).length - 1, 3);
  });

  it("catches values without a known token shape", () => {
    const r = redactorWith(["portal", PASSWORD]);
    const out = r.redact(`Logging in with password ${PASSWORD} now`);
    assert.equal(out, `Logging in with password ${secretPlaceholder("portal")} now`);
  });

  it("refuses values too short to redact safely", () => {
    const r = createRedactor();
    assert.equal(r.add("pin", "1234"), false);
    assert.equal(r.add("short", "x".repeat(MIN_REDACTABLE_LENGTH - 1)), false);
    assert.equal(r.size, 0);
    assert.equal(r.redact("pin 1234"), "pin 1234");
  });

  it("redacts a longer secret whole when it contains a shorter one", () => {
    const short = "abcdefgh12";
    const long = `${short}-and-more-secret`;
    const r = redactorWith(["short", short], ["long", long]);
    assert.equal(r.redact(`value=${long}`), `value=${secretPlaceholder("long")}`);
    assert.equal(r.redact(`value=${short}`), `value=${secretPlaceholder("short")}`);
  });

  it("handles regex metacharacters in values literally", () => {
    const v = "a.b*c+d?(e)[f]{g}|h^$\\i";
    const r = redactorWith(["meta", v]);
    assert.equal(r.redact(`x ${v} y`), `x ${secretPlaceholder("meta")} y`);
    assert.equal(r.redact("aXbYcZd"), "aXbYcZd");
  });

  it("redacts each line of a multi-line secret on its own", () => {
    const pem = "line-one-of-a-long-secret-key\nline-two-of-a-long-secret-key";
    const r = redactorWith(["pem", pem]);
    const out = r.redact("printing only the second: line-two-of-a-long-secret-key");
    assert.ok(!out.includes("line-two-of-a-long-secret-key"));
  });

  it("leaves text without secrets unchanged (apart from known shapes)", () => {
    const r = redactorWith(["stripe-live", STRIPE]);
    const text = "Ran 42 tests, all passed. const token = getToken();";
    assert.equal(r.redact(text), text);
  });

  it("is a no-op on empty input", () => {
    const r = redactorWith(["stripe-live", STRIPE]);
    assert.equal(r.redact(""), "");
  });
});

describe("createRedactor — encodings", () => {
  const r = redactorWith(["stripe-live", STRIPE], ["portal", PASSWORD]);

  it("base64", () => {
    const b64 = Buffer.from(STRIPE).toString("base64");
    assert.ok(!r.redact(`encoded: ${b64}`).includes(b64));
  });

  it("base64 of the value inside a larger blob, at every byte alignment", () => {
    for (const prefix of ["", "u", "us", "user:", "x-api-user:"]) {
      const blob = Buffer.from(`${prefix}${PASSWORD}`).toString("base64");
      const out = r.redact(`Authorization header was ${blob}`);
      // The part of the blob that encodes the password must be gone.
      const core = secretVariants(PASSWORD).filter((v) => blob.includes(v));
      assert.ok(core.length > 0, `no variant found in ${blob} for prefix "${prefix}"`);
      for (const c of core) assert.ok(!out.includes(c), `prefix "${prefix}" leaked ${c}`);
      assert.ok(out.includes(secretPlaceholder("portal")) || out.includes("[redacted]"));
    }
  });

  it("HTTP Basic auth of user:password", () => {
    const basic = Buffer.from(`joe:${PASSWORD}`).toString("base64");
    const out = r.redact(`curl -H "Authorization: Basic ${basic}"`);
    assert.ok(!out.includes(basic));
  });

  it("base64url", () => {
    const value = "ÿþ-secret-with-high-bytes~~??>>";
    const rr = redactorWith(["bin", value]);
    const url = Buffer.from(value).toString("base64url");
    assert.ok(!rr.redact(url).includes(url));
  });

  it("URL-encoded", () => {
    const enc = encodeURIComponent(PASSWORD);
    assert.notEqual(enc, PASSWORD);
    assert.ok(!r.redact(`https://x.test/login?pw=${enc}`).includes(enc));
    const plus = enc.replace(/%20/g, "+");
    assert.ok(!r.redact(`body: pw=${plus}`).includes(plus));
  });

  it("JSON-escaped and double-escaped", () => {
    const tricky = 'pa"ss\\word\nwith-newline';
    const rr = redactorWith(["tricky", tricky]);
    const once = JSON.stringify({ password: tricky });
    assert.ok(!rr.redact(once).includes(JSON.stringify(tricky).slice(1, -1)));
    const twice = JSON.stringify({ body: once });
    const out = rr.redact(twice);
    assert.ok(out.includes(secretPlaceholder("tricky")), out);
  });

  it("hex, either case", () => {
    const hex = Buffer.from(STRIPE).toString("hex");
    assert.ok(!r.redact(hex).includes(hex));
    assert.ok(!r.redact(hex.toUpperCase()).includes(hex.toUpperCase()));
  });
});

describe("redactKnownSecrets", () => {
  const cases: [string, string][] = [
    ["GitHub PAT", `token ${tok("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789")}`],
    ["GitHub fine-grained", tok("github", "_pat_", "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz")],
    ["GitLab", tok("gl", "pat-", "abcdefghijklmnop1234")],
    ["OpenAI", tok("sk-", "proj-", "abcdefghijklmnopqrstuvwxyz012345")],
    ["Anthropic", tok("sk-", "ant-", "api03-abcdefghijklmnopqrstuvwxyz")],
    ["Stripe live", tok("sk_", "live_", "abcdefghijklmnop1234")],
    ["Stripe test restricted", tok("rk_", "test_", "abcdefghijklmnop1234")],
    ["Stripe webhook", tok("wh", "sec_", "abcdefghijklmnop1234")],
    ["Slack", tok("xo", "xb-", "1234567890-abcdefghij")],
    ["AWS key id", tok("AK", "IA", "IOSFODNN7EXAMPLE")],
    ["Google API key", tok("AI", "za", "SyA1234567890abcdefghijklmnopqrstuv")],
    ["Google OAuth", tok("ya", "29.", "a0AfH6SMBabcdefghijklmnopqrstuvwxyz")],
    ["Meta", tok("EAA", "B".repeat(60))],
    ["SendGrid", tok("SG", ".", "abcdefghijklmnopqr", ".", "stuvwxyzABCDEFGHIJ")],
    ["JWT", tok("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U")],
  ];
  for (const [label, secret] of cases) {
    it(label, () => {
      const secretPart = secret.split(" ").pop()!;
      const out = redactKnownSecrets(`found ${secret} in output`);
      assert.ok(!out.includes(secretPart), `${label} leaked: ${out}`);
      assert.ok(out.includes("[redacted]"));
    });
  }

  it("Authorization headers keep the scheme", () => {
    const out = redactKnownSecrets('curl -H "Authorization: Bearer abc123def456ghi789"');
    assert.equal(out, 'curl -H "Authorization: Bearer [redacted]"');
    assert.equal(redactKnownSecrets("authorization=Basic dXNlcjpwYXNzd29yZA=="), "authorization=Basic [redacted]");
  });

  it("API-key headers", () => {
    assert.equal(redactKnownSecrets("X-Api-Key: 0123456789abcdef"), "X-Api-Key: [redacted]");
    assert.equal(redactKnownSecrets('"Private-Token": "abcdef0123456789"'), '"Private-Token": "[redacted]"');
  });

  it("credentials in URLs", () => {
    assert.equal(redactKnownSecrets(`git clone https://joe:${tok("hunter2", "hunter2")}@github.com/x/y.git`), "git clone https://[redacted]@github.com/x/y.git");
    assert.equal(redactKnownSecrets(`postgres://app:${tok("s3c", "r3t")}@db:5432/prod`), "postgres://[redacted]@db:5432/prod");
    assert.equal(redactKnownSecrets("GET /cb?code=1&access_token=abc.def&x=1"), "GET /cb?code=1&access_token=[redacted]&x=1");
  });

  it("AWS secret access key assignments", () => {
    const out = redactKnownSecrets(`aws_secret_access_key = ${tok("wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY")}`);
    assert.equal(out, "aws_secret_access_key = [redacted]");
  });

  it("PEM private keys, whole or truncated", () => {
    const begin = (kind: string) => tok("-----BEGIN ", kind, "PRIVATE KEY-----");
    const pem = `${begin("RSA ")}\nMIIEow\nabc\n${tok("-----END ", "RSA PRIVATE KEY-----")}`;
    const out = redactKnownSecrets(`key:\n${pem}\ndone`);
    assert.ok(!out.includes("MIIEow"));
    assert.ok(out.endsWith("done"));
    assert.ok(!redactKnownSecrets(`${begin("")}\nMIIEvQIBADANBg`).includes("MIIEvQ"));
  });

  it("does not mangle ordinary code and prose", () => {
    const samples = [
      "const token = await getToken(user);",
      "password: z.string().min(8),",
      "Authorization header missing — returning 401",
      "Bearer tokens are validated in middleware.ts",
      "sk-learn is a Python library",
      "https://github.com/anthropics/claude-code",
      "commit 3f9a2b1c0d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a",
      "The api_key field is required.",
    ];
    for (const s of samples) assert.equal(redactKnownSecrets(s), s);
  });

  it("is applied by every redactor unless turned off", () => {
    const gh = tok("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789");
    assert.ok(!createRedactor().redact(gh).includes(gh));
    assert.equal(createRedactor({ patterns: false }).redact(gh), gh);
  });
});

describe("containsSecretValue", () => {
  it("finds a pasted value", () => {
    assert.equal(containsSecretValue(`Use ${STRIPE} for this`, [STRIPE]), true);
    assert.equal(containsSecretValue("nothing here", [STRIPE]), false);
    assert.equal(containsSecretValue(null, [STRIPE]), false);
    assert.equal(containsSecretValue("1234", ["1234"]), false);
  });
});

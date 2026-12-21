/**
 * Unit tests for the secrets vault's pure halves: envelope encryption and key rotation
 * (src/lib/vault/crypto.ts) and validation, grants, injection plan and prompt
 * (src/lib/vault/vault.ts).
 *
 * Fixture values deliberately don't look like real provider tokens (push protection).
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/vault.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

import { VaultDecryptError, createKeyRing, deriveVaultKey, openSecretValue, parsePreviousKeys, rewrapSecret, sealSecretValue } from "../vault/crypto";
import {
  buildVaultPrompt,
  defaultEnvVarFor,
  describeInjection,
  grantAppliesToTask,
  isReservedEnvVar,
  parseGrantInput,
  parseSecretCreate,
  parseSecretPatch,
  planInjection,
  resolveTaskGrants,
  secretHint,
  toPublicSecret,
  vaultSecretRuleId,
  type GrantRowLike,
  type SecretRowLike,
} from "../vault/vault";

const ring = (id = "k1", material = "a".repeat(40)) => createKeyRing({ id, key: deriveVaultKey(material) });
const VALUE = "test-key-supersecret";

describe("envelope encryption", () => {
  it("round-trips a value", () => {
    const keys = ring();
    const sealed = sealSecretValue("vs_1", VALUE, keys);
    assert.equal(sealed.keyId, "k1");
    assert.ok(sealed.ciphertext.startsWith("v1:"));
    assert.ok(sealed.wrappedKey.startsWith("k1:"));
    assert.equal(openSecretValue("vs_1", sealed, keys), VALUE);
  });

  it("never stores the value or the data key in the clear", () => {
    const sealed = sealSecretValue("vs_1", VALUE, ring());
    const blob = `${sealed.ciphertext}${sealed.wrappedKey}`;
    assert.ok(!blob.includes("supersecret"));
    assert.ok(!Buffer.from(sealed.ciphertext.slice(3), "base64").toString("utf8").includes("supersecret"));
  });

  it("uses a fresh data key and IV every time", () => {
    const keys = ring();
    const a = sealSecretValue("vs_1", "same-value-123", keys);
    const b = sealSecretValue("vs_1", "same-value-123", keys);
    assert.notEqual(a.ciphertext, b.ciphertext);
    assert.notEqual(a.wrappedKey, b.wrappedKey);
  });

  it("fails with the wrong KEK", () => {
    const sealed = sealSecretValue("vs_1", VALUE, ring("k1", "a".repeat(40)));
    assert.throws(() => openSecretValue("vs_1", sealed, ring("k1", "b".repeat(40))), VaultDecryptError);
  });

  it("binds the value to its secret id (rows can't be swapped)", () => {
    const keys = ring();
    const sealed = sealSecretValue("vs_1", VALUE, keys);
    assert.throws(() => openSecretValue("vs_2", sealed, keys), VaultDecryptError);
    // Mixing one row's ciphertext with another's wrapped key fails too.
    const other = sealSecretValue("vs_2", "another-value-x", keys);
    assert.throws(() => openSecretValue("vs_2", { ciphertext: sealed.ciphertext, wrappedKey: other.wrappedKey }, keys), VaultDecryptError);
  });

  it("detects tampering", () => {
    const keys = ring();
    const sealed = sealSecretValue("vs_1", VALUE, keys);
    const raw = Buffer.from(sealed.ciphertext.slice(3), "base64");
    raw[raw.length - 1] ^= 1;
    assert.throws(() => openSecretValue("vs_1", { ...sealed, ciphertext: `v1:${raw.toString("base64")}` }, keys), VaultDecryptError);
    assert.throws(() => openSecretValue("vs_1", { ...sealed, ciphertext: "v2:abc" }, keys), VaultDecryptError);
    assert.throws(() => openSecretValue("vs_1", { ...sealed, ciphertext: "v1:YWJj" }, keys), VaultDecryptError);
  });

  it("rotates: old keys still read, rewrap moves to the current key", () => {
    const oldKey = { id: "old", key: deriveVaultKey("old-material-old-material-old-material") };
    const sealed = sealSecretValue("vs_1", "rotate-me-please", createKeyRing(oldKey));
    const newRing = createKeyRing({ id: "new", key: deriveVaultKey("new-material-new-material-new-material") }, [oldKey]);
    assert.equal(newRing.isCurrent(sealed.wrappedKey), false);
    assert.equal(openSecretValue("vs_1", sealed, newRing), "rotate-me-please");
    const next = rewrapSecret("vs_1", sealed.wrappedKey, newRing);
    assert.equal(next.keyId, "new");
    assert.equal(newRing.isCurrent(next.wrappedKey), true);
    // After the rewrap, the old key is no longer needed.
    const onlyNew = createKeyRing({ id: "new", key: deriveVaultKey("new-material-new-material-new-material") });
    assert.equal(openSecretValue("vs_1", { ciphertext: sealed.ciphertext, wrappedKey: next.wrappedKey }, onlyNew), "rotate-me-please");
    // And without the old key, the un-rewrapped blob explains itself.
    assert.throws(() => openSecretValue("vs_1", sealed, onlyNew), /isn't configured/);
  });

  it("derives keys: 64 hex chars used as-is, anything else hashed", () => {
    const hex = crypto.randomBytes(32).toString("hex");
    assert.deepEqual(deriveVaultKey(hex), Buffer.from(hex, "hex"));
    assert.equal(deriveVaultKey("passphrase").length, 32);
    assert.notDeepEqual(deriveVaultKey("passphrase"), deriveVaultKey("passphrase2"));
  });

  it("parses SECRETS_PREVIOUS_KEYS and skips junk", () => {
    const keys = parsePreviousKeys("a:one-material, b:two-material,bad,:x, c d:y,e:");
    assert.deepEqual(keys.map((k) => k.id), ["a", "b"]);
    assert.deepEqual(parsePreviousKeys(undefined), []);
  });
});

describe("secret validation", () => {
  it("accepts an API key and derives the env var", () => {
    const r = parseSecretCreate({ name: "Stripe-Live", value: "test-key-1234567890\n", description: "Live Stripe key" });
    assert.ok(r.ok);
    assert.equal(r.value.name, "stripe-live");
    assert.equal(r.value.kind, "api_key");
    assert.equal(r.value.envVar, "STRIPE_LIVE");
    assert.equal(r.value.value, "test-key-1234567890", "trailing newline trimmed");
  });

  it("rejects bad names, short values, bad and reserved env vars", () => {
    assert.equal(parseSecretCreate({ name: "a", value: "12345678" }).ok, false);
    assert.equal(parseSecretCreate({ name: "has space", value: "12345678" }).ok, false);
    assert.equal(parseSecretCreate({ name: "ok-name", value: "short" }).ok, false);
    assert.equal(parseSecretCreate({ name: "ok-name", value: "12345678", envVar: "lower" }).ok, false);
    for (const env of ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "ANTHROPIC_API_KEY", "SECRETS_MASTER_KEY", "GH_TOKEN", "GIT_SSH_COMMAND"]) {
      const r = parseSecretCreate({ name: "ok-name", value: "12345678", envVar: env });
      assert.equal(r.ok, false, env);
    }
    assert.equal(parseSecretCreate({ name: "ok-name", value: "12345678", kind: "nope" }).ok, false);
  });

  it("logins need a site and a username, and get no env var", () => {
    assert.equal(parseSecretCreate({ name: "portal", kind: "login", value: "pass-word-1234" }).ok, false);
    const r = parseSecretCreate({ name: "portal", kind: "login", value: "pass-word-1234", origin: "https://portal.example.com/login?x=1", username: "joe" });
    assert.ok(r.ok);
    assert.equal(r.value.origin, "https://portal.example.com");
    assert.equal(r.value.envVar, null);
    assert.equal(parseSecretCreate({ name: "portal", kind: "login", value: "pass-word-1234", origin: "javascript:alert(1)", username: "joe" }).ok, false);
  });

  it("patches: name/kind fixed, value optional, logins get no env var", () => {
    assert.equal(parseSecretPatch({ name: "x" }, { kind: "api_key" }).ok, false);
    const r = parseSecretPatch({ description: " new ", requireApproval: true, value: "" }, { kind: "api_key" });
    assert.ok(r.ok);
    assert.deepEqual(r.value, { description: "new", requireApproval: true });
    assert.equal(parseSecretPatch({ envVar: "FOO" }, { kind: "login" }).ok, false);
    assert.equal(parseSecretPatch({ envVar: "" }, { kind: "api_key" }).ok, false);
    assert.equal(parseSecretPatch({ requireApproval: "yes" }, { kind: "api_key" }).ok, false);
  });

  it("grant input", () => {
    assert.equal(parseGrantInput({ scope: "task" }, { kind: "api_key" }).ok, false);
    assert.equal(parseGrantInput({ scope: "repo", taskId: "t" }, { kind: "api_key" }).ok, false);
    const t = parseGrantInput({ scope: "task", taskId: "t1", agentId: "ignored", envVar: "MY_KEY" }, { kind: "api_key" });
    assert.ok(t.ok);
    assert.deepEqual(t.value, { scope: "task", taskId: "t1", agentId: null, envVar: "MY_KEY" });
    assert.equal(parseGrantInput({ scope: "agent", agentId: "a1", envVar: "PATH" }, { kind: "api_key" }).ok, false);
    assert.equal(parseGrantInput({ scope: "agent", agentId: "a1", envVar: "X" }, { kind: "login" }).ok, false);
  });

  it("helpers", () => {
    assert.equal(defaultEnvVarFor("stripe-live"), "STRIPE_LIVE");
    assert.equal(defaultEnvVarFor("1password"), "_1PASSWORD");
    assert.equal(secretHint("test-key-abcdefgh1234"), "••••1234");
    assert.equal(secretHint("short-val"), "••••");
    assert.equal(vaultSecretRuleId("stripe-live"), "vault:stripe-live");
    assert.equal(isReservedEnvVar("STRIPE_API_KEY"), false);
    assert.equal(isReservedEnvVar("CLAUDE_CODE_ENTRYPOINT"), true);
  });
});

function secret(over: Partial<SecretRowLike> = {}): SecretRowLike {
  return {
    id: "s1",
    name: "stripe-live",
    kind: "api_key",
    description: "Stripe",
    envVar: "STRIPE_API_KEY",
    origin: null,
    username: null,
    backend: "builtin",
    hint: "••••1234",
    keyId: "k1",
    requireApproval: false,
    lastUsedAt: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    ciphertext: "v1:abc",
    wrappedKey: "k1:def",
    externalRef: null,
    ...over,
  };
}

function grant(over: Partial<GrantRowLike> = {}): GrantRowLike {
  return { id: "g1", secretId: "s1", scope: "task", taskId: "t1", agentId: null, envVar: null, createdAt: new Date("2026-01-01"), ...over };
}

describe("public shape", () => {
  it("never includes the value, ciphertext or wrapped key", () => {
    const pub = toPublicSecret(secret(), [{ ...grant(), label: "Fix billing" }]);
    const json = JSON.stringify(pub);
    assert.ok(!json.includes("v1:abc"));
    assert.ok(!json.includes("k1:def"));
    assert.ok(!("ciphertext" in pub));
    assert.ok(!("wrappedKey" in pub));
    assert.equal(pub.hasValue, true);
    assert.equal(pub.grants[0].label, "Fix billing");
  });
});

describe("grants", () => {
  const task = { id: "t1", recurringTemplateId: "tmpl", agentId: "a1" };

  it("apply to the task, its recurring template and its agent only", () => {
    assert.equal(grantAppliesToTask(grant(), task), true);
    assert.equal(grantAppliesToTask(grant({ taskId: "tmpl" }), task), true);
    assert.equal(grantAppliesToTask(grant({ scope: "agent", taskId: null, agentId: "a1" }), task), true);
    assert.equal(grantAppliesToTask(grant({ taskId: "other" }), task), false);
    assert.equal(grantAppliesToTask(grant({ scope: "agent", taskId: null, agentId: "a2" }), task), false);
    assert.equal(grantAppliesToTask(grant({ scope: "agent", taskId: null, agentId: "a1" }), { id: "t1" }), false);
    assert.equal(grantAppliesToTask(grant({ scope: "global" }), task), false);
  });

  it("subtasks don't inherit (a parent's grant doesn't apply)", () => {
    assert.equal(grantAppliesToTask(grant({ taskId: "parent" }), { id: "child", recurringTemplateId: null, agentId: null }), false);
  });

  it("one entry per secret; the task's own grant decides the env var", () => {
    const s = secret();
    const r = resolveTaskGrants(
      [
        { secret: s, grant: grant({ id: "g-agent", scope: "agent", taskId: null, agentId: "a1", envVar: "AGENT_VAR" }) },
        { secret: s, grant: grant({ id: "g-task", envVar: "TASK_VAR" }) },
        { secret: secret({ id: "s2", name: "other" }), grant: grant({ id: "g-x", secretId: "s2", taskId: "nope" }) },
      ],
      task,
    );
    assert.equal(r.length, 1);
    assert.equal(r[0].envVar, "TASK_VAR");
    assert.equal(r[0].via, "task");
  });

  it("falls back to the secret's env var, then the derived one", () => {
    assert.equal(resolveTaskGrants([{ secret: secret(), grant: grant() }], task)[0].envVar, "STRIPE_API_KEY");
    assert.equal(resolveTaskGrants([{ secret: secret({ envVar: null }), grant: grant() }], task)[0].envVar, "STRIPE_LIVE");
    assert.equal(resolveTaskGrants([{ secret: secret({ kind: "login", envVar: null }), grant: grant() }], task)[0].envVar, null);
  });
});

describe("injection plan", () => {
  const task = { id: "t1" };
  const resolve = (...ss: SecretRowLike[]) => resolveTaskGrants(ss.map((s, i) => ({ secret: s, grant: grant({ id: `g${i}`, secretId: s.id }) })), task);

  it("injects granted API keys", () => {
    const plan = planInjection(resolve(secret()), new Set());
    assert.deepEqual(plan[0].decision, { kind: "inject", envVar: "STRIPE_API_KEY" });
  });

  it("skips rejected secrets, logins, missing values and env clashes", () => {
    const plan = planInjection(
      resolve(
        secret(),
        secret({ id: "s2", name: "rejected", envVar: "REJ" }),
        secret({ id: "s3", name: "portal", kind: "login", envVar: null, origin: "https://p.example" }),
        secret({ id: "s4", name: "empty", envVar: "EMPTY", ciphertext: null }),
        secret({ id: "s5", name: "zz-dupe", envVar: "STRIPE_API_KEY" }),
      ),
      new Set([vaultSecretRuleId("rejected")]),
    );
    const by = Object.fromEntries(plan.map((p) => [p.resolved.secret.name, p.decision]));
    assert.equal(by["stripe-live"].kind, "inject");
    assert.equal(by.rejected.kind === "skip" && by.rejected.outcome, "denied");
    assert.equal(by.portal.kind === "skip" && by.portal.outcome, "not_injectable");
    assert.equal(by.empty.kind === "skip" && by.empty.outcome, "no_value");
    assert.equal(by["zz-dupe"].kind === "skip" && by["zz-dupe"].outcome, "env_conflict");
    const line = describeInjection(plan);
    assert.match(line, /^Vault — stripe-live as \$STRIPE_API_KEY \(task\)/);
    assert.match(line, /rejected — access was rejected/);
  });
});

describe("prompt", () => {
  it("lists names and env vars, never values", () => {
    const p = buildVaultPrompt([
      { name: "stripe-live", kind: "api_key", description: "Live Stripe key", envVar: "STRIPE_API_KEY", available: true },
      { name: "portal", kind: "login", description: null, envVar: null, origin: "https://p.example", available: false },
      { name: "rejected", kind: "api_key", description: null, envVar: "REJ", available: false, note: "access was rejected" },
    ]);
    assert.match(p, /^## Secrets/);
    assert.match(p, /`stripe-live`: set as `\$STRIPE_API_KEY` — Live Stripe key/);
    assert.match(p, /login for https:\/\/p\.example/);
    assert.match(p, /not available in this run \(access was rejected\)/);
    assert.match(p, /Never print, echo/);
    assert.equal(buildVaultPrompt([]), "");
  });
});

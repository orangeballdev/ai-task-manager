// The secrets vault's DB and worker halves against a real throwaway database: values are
// stored encrypted and never returned, grants decide what a run gets, injected values are
// scrubbed from logs, per-use approval is consumed, and every access is audited.
// Fixture values deliberately don't look like real provider tokens (push protection).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-vault-");
process.env.SECRETS_MASTER_KEY = "test-master-key-test-master-key-test";

type Store = typeof import("../vault/store");
type Runtime = typeof import("../vault/runtime");
let store: Store;
let runtime: Runtime;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

const ACTOR = { userId: null, via: "test" };
const VALUE = "test-value-51HxQz9ABCdefGHIjklMNOpqrSTU";

before(async () => {
  store = await import("../vault/store");
  runtime = await import("../vault/runtime");
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

async function newTask(over: Record<string, unknown> = {}) {
  return prisma.task.create({ data: { title: "Reconcile Stripe payouts", description: "x", ...over } });
}

describe("vault store", () => {
  it("stores values encrypted and never returns them", async () => {
    const r = await store.createVaultSecret({ name: "stripe-live", value: VALUE, envVar: "STRIPE_API_KEY", description: "Live key" }, ACTOR);
    assert.ok(r.ok);
    assert.ok(!JSON.stringify(r.value).includes(VALUE));
    assert.equal(r.value.hint, "••••rSTU");
    const row = await prisma.vaultSecret.findUnique({ where: { name: "stripe-live" } });
    assert.ok(!row.ciphertext.includes(VALUE));
    assert.equal(store.readSecretValue(row), VALUE);
    const list = await store.listVaultSecrets();
    assert.ok(!JSON.stringify(list).includes(VALUE));
    const dupe = await store.createVaultSecret({ name: "stripe-live", value: VALUE }, ACTOR);
    assert.equal(dupe.ok, false);
  });

  it("replaces a value and logs the change, not the value", async () => {
    const s = (await store.getVaultSecret("stripe-live")) as { ok: true; value: { id: string } };
    const r = await store.updateVaultSecret(s.value.id, { value: `${VALUE}-v2` }, ACTOR);
    assert.ok(r.ok);
    const row = await prisma.vaultSecret.findUnique({ where: { id: s.value.id } });
    assert.equal(store.readSecretValue(row), `${VALUE}-v2`);
    await store.updateVaultSecret(s.value.id, { value: VALUE }, ACTOR);
    const log = await store.listVaultAccess({ secretId: s.value.id });
    assert.deepEqual(log.map((l) => l.action).sort(), ["create", "update", "update"]);
    assert.ok(!JSON.stringify(log).includes(VALUE));
  });
});

describe("vault runs", () => {
  it("injects only granted secrets, scrubs them from logs and audits the access", async () => {
    const task = await newTask();
    const other = await newTask({ title: "Unrelated" });
    const s = await prisma.vaultSecret.findUnique({ where: { name: "stripe-live" } });
    const g = await store.addVaultGrant(s.id, { scope: "task", taskId: task.id }, ACTOR);
    assert.ok(g.ok);

    const none = await runtime.prepareVaultSecrets({ id: other.id, title: other.title }, new Set());
    assert.deepEqual(none.env, {});
    assert.ok(none.unset.includes("SECRETS_MASTER_KEY"));

    const prepared = await runtime.prepareVaultSecrets({ id: task.id, title: task.title }, new Set());
    assert.deepEqual(prepared.env, { STRIPE_API_KEY: VALUE });
    assert.ok(!prepared.promptSection.includes(VALUE));
    assert.match(prepared.promptSection, /\$STRIPE_API_KEY/);
    assert.match(prepared.summary, /stripe-live as \$STRIPE_API_KEY/);

    const line = runtime.redactTaskLog(task.id, `echo ${VALUE} | base64 → ${Buffer.from(VALUE).toString("base64")}`);
    assert.ok(!line.includes(VALUE));
    assert.ok(!line.includes(Buffer.from(VALUE).toString("base64")));
    assert.match(runtime.redactTaskValues(task.id, `use ${VALUE}`), /\[secret:stripe-live\]/);

    const audit = await store.listVaultAccess({ taskId: task.id });
    assert.equal(audit.find((a) => a.action === "inject")?.outcome, "injected");
    const after = await prisma.vaultSecret.findUnique({ where: { id: s.id } });
    assert.ok(after.lastUsedAt);
  });

  it("leaves out a secret the approval gate rejected", async () => {
    const task = await newTask();
    const s = await prisma.vaultSecret.findUnique({ where: { name: "stripe-live" } });
    await store.addVaultGrant(s.id, { scope: "task", taskId: task.id }, ACTOR);
    const prepared = await runtime.prepareVaultSecrets({ id: task.id, title: task.title }, new Set(["vault:stripe-live"]));
    assert.deepEqual(prepared.env, {});
    const audit = await store.listVaultAccess({ taskId: task.id });
    assert.equal(audit.find((a) => a.action === "inject")?.outcome, "denied");
  });

  it("agent grants apply to the agent's tasks; recurring instances inherit the template's", async () => {
    const agent = await prisma.agent.create({ data: { name: "Billing bot", goal: "Keep payouts reconciled" } });
    const r = await store.createVaultSecret({ name: "mailer", value: "mail-key-abcdefghijklmnop0123", envVar: "MAILER_API_KEY" }, ACTOR);
    assert.ok(r.ok);
    await store.addVaultGrant(r.value.id, { scope: "agent", agentId: agent.id }, ACTOR);
    const agentTask = await newTask({ agentId: agent.id });
    assert.deepEqual(Object.keys((await runtime.prepareVaultSecrets({ id: agentTask.id, title: "a", agentId: agent.id }, new Set())).env), ["MAILER_API_KEY"]);

    const template = await newTask({ isRecurringTemplate: true });
    await store.addVaultGrant(r.value.id, { scope: "task", taskId: template.id, envVar: "MAIL_KEY" }, ACTOR);
    const instance = await newTask({ recurringTemplateId: template.id });
    assert.deepEqual(Object.keys((await runtime.prepareVaultSecrets({ id: instance.id, title: "i", recurringTemplateId: template.id }, new Set())).env), ["MAIL_KEY"]);

    const secrets = await runtime.listTaskVaultSecrets({ id: agentTask.id, title: "a", agentId: agent.id });
    assert.deepEqual(secrets.map((x) => x.id), ["vault:mailer"]);
  });

  it("per-use approval: one approval, one run", async () => {
    const r = await store.createVaultSecret({ name: "prod-db", kind: "generic", value: "postgres://u:p@db/prod", envVar: "PROD_DB_URL", requireApproval: true }, ACTOR);
    assert.ok(r.ok);
    const task = await newTask();
    await store.addVaultGrant(r.value.id, { scope: "task", taskId: task.id }, ACTOR);

    const listed = await runtime.listTaskVaultSecrets({ id: task.id, title: task.title });
    assert.equal(listed[0].askEveryUse, true);

    // No approval yet → not injected.
    assert.deepEqual((await runtime.prepareVaultSecrets({ id: task.id, title: task.title }, new Set())).env, {});

    const req = await prisma.approvalRequest.create({
      data: {
        taskId: task.id,
        action: "use_secret",
        phase: "before_run",
        title: "Use prod-db",
        reason: "per use",
        payload: JSON.stringify({ secrets: [{ id: "vault:prod-db", label: "prod-db" }] }),
        status: "approved",
        decidedAt: new Date(),
      },
    });
    const first = await runtime.prepareVaultSecrets({ id: task.id, title: task.title }, new Set());
    assert.deepEqual(Object.keys(first.env), ["PROD_DB_URL"]);
    assert.ok((await prisma.approvalRequest.findUnique({ where: { id: req.id } })).consumedAt);

    // The approval was used up.
    assert.deepEqual((await runtime.prepareVaultSecrets({ id: task.id, title: task.title }, new Set())).env, {});
  });

  it("logins are never injected", async () => {
    const r = await store.createVaultSecret({ name: "portal", kind: "login", value: "pass-word-1234", origin: "https://portal.example.com", username: "joe" }, ACTOR);
    assert.ok(r.ok);
    const task = await newTask();
    await store.addVaultGrant(r.value.id, { scope: "task", taskId: task.id }, ACTOR);
    const prepared = await runtime.prepareVaultSecrets({ id: task.id, title: task.title }, new Set());
    assert.deepEqual(prepared.env, {});
    assert.match(prepared.promptSection, /login for https:\/\/portal\.example\.com/);
    assert.ok(!prepared.promptSection.includes("pass-word-1234"));
  });

  it("deleting a secret removes its grants but keeps the log", async () => {
    const s = await prisma.vaultSecret.findUnique({ where: { name: "portal" } });
    const r = await store.deleteVaultSecret(s.id, ACTOR);
    assert.ok(r.ok);
    assert.equal(await prisma.vaultGrant.count({ where: { secretId: s.id } }), 0);
    const log = await store.listVaultAccess({ secretId: s.id });
    assert.ok(log.some((l) => l.action === "delete"));
  });
});

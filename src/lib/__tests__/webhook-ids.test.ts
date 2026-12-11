import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canManageWebhook,
  isWebhookPublicId,
  newWebhookPublicId,
  webhookLookup,
  webhookOwnerFilter,
  webhookTriggerPath,
} from "../webhook-ids";

test("newWebhookPublicId generates distinct UUID v4s", () => {
  const a = newWebhookPublicId();
  const b = newWebhookPublicId();
  assert.notEqual(a, b);
  assert.ok(isWebhookPublicId(a));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("isWebhookPublicId rejects slugs and malformed ids", () => {
  assert.equal(isWebhookPublicId("my-hook"), false);
  assert.equal(isWebhookPublicId(""), false);
  assert.equal(isWebhookPublicId("123e4567-e89b-12d3-a456-42661417400"), false);
  assert.equal(isWebhookPublicId("123e4567-e89b-12d3-a456-4266141740000"), false);
  assert.equal(isWebhookPublicId("123e4567-e89b-12d3-a456-426614174000"), true);
});

test("webhookLookup routes UUIDs to publicId and old slugs to legacySlug", () => {
  assert.deepEqual(webhookLookup("123E4567-E89B-12D3-A456-426614174000"), { publicId: "123e4567-e89b-12d3-a456-426614174000" });
  assert.deepEqual(webhookLookup("deploy-hook"), { legacySlug: "deploy-hook" });
  assert.equal(webhookLookup(""), null);
  assert.deepEqual(webhookLookup("My Hook"), { legacySlug: "My Hook" });
  assert.equal(webhookLookup("x".repeat(201)), null);
});

test("webhookTriggerPath", () => {
  assert.equal(webhookTriggerPath("abc"), "/api/webhooks/receive/abc");
  assert.equal(webhookTriggerPath("My Hook"), "/api/webhooks/receive/My%20Hook");
});

test("webhookOwnerFilter scopes to the account plus unowned webhooks", () => {
  assert.deepEqual(webhookOwnerFilter("u1"), { OR: [{ createdByUserId: "u1" }, { createdByUserId: null }] });
  assert.deepEqual(webhookOwnerFilter(null), { OR: [{ createdByUserId: null }] });
});

test("canManageWebhook", () => {
  assert.equal(canManageWebhook("u1", "u1"), true);
  assert.equal(canManageWebhook("u1", "u2"), false);
  assert.equal(canManageWebhook("u1", null), false);
  assert.equal(canManageWebhook(null, "u2"), true);
  assert.equal(canManageWebhook(null, null), true);
});

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { resolveTrustedRequestContext, type HeaderRequest } from "../src/request-security.js";

function request(headers: Record<string, string> = {}): HeaderRequest {
  return { header: (name: string) => headers[name.toLowerCase()] };
}

test("trusted request context fails closed when development identity is not explicit", () => {
  const result = resolveTrustedRequestContext(request(), {});
  assert.deepEqual(result, {
    ok: false,
    status: 401,
    code: "trusted_identity_required",
    message: "A trusted Gateway identity is required.",
  });
});

test("trusted request context permits development identity only when explicitly enabled", () => {
  const result = resolveTrustedRequestContext(request({ "x-my-mate-workspace-id": "workspace-test" }), {
    allowDevelopmentIdentity: true,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.context.auth_method, "development");
    assert.equal(result.context.selected_workspace.workspace_id, "workspace-test");
  }
});

test("trusted request context rejects a missing signature when a secret is configured", () => {
  const result = resolveTrustedRequestContext(request({ "x-my-mate-auth-context": "payload" }), {
    internalAuthSecret: "test-secret",
    allowDevelopmentIdentity: true,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "trusted_identity_required");
});

test("trusted request context rejects an invalid signature", () => {
  const payload = Buffer.from(JSON.stringify({
    schema_version: 1,
    principal: { principal_id: "test-user", display_name: "Test User", principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: [],
    auth_method: "bearer",
    issued_at: new Date().toISOString(),
    request_id: "request-security-test",
  }), "utf8").toString("base64url");
  const result = resolveTrustedRequestContext(request({
    "x-my-mate-auth-context": payload,
    "x-my-mate-auth-signature": createHmac("sha256", "wrong-secret").update(payload).digest("base64url"),
  }), { internalAuthSecret: "test-secret" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "invalid_identity_signature");
});

test("trusted request context rejects a signed identity when the internal secret is empty", () => {
  const payload = Buffer.from(JSON.stringify({
    schema_version: 1,
    principal: { principal_id: "forged-user", display_name: "Forged", principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: [], auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "empty-secret-test",
  }), "utf8").toString("base64url");
  const result = resolveTrustedRequestContext(request({
    "x-my-mate-auth-context": payload,
    "x-my-mate-auth-signature": createHmac("sha256", "").update(payload).digest("base64url"),
  }), { internalAuthSecret: "" });
  assert.deepEqual(result, {
    ok: false,
    status: 401,
    code: "trusted_identity_secret_missing",
    message: "Trusted identity verification is not configured.",
  });
});

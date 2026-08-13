import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { resetTestRoot } from "./helpers.js";

test("internal routes require an explicit service credential before route handling", async () => {
  resetTestRoot();
  const app = createApp({
    security: { internalAuthSecret: "internal-service-test-secret", allowDevelopmentIdentity: false },
    desktopBridgeToken: "desktop-bridge-test-token",
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/internal/runtime/reports`;
  try {
    const missing = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missing.status, 401);
    assert.equal((await missing.json() as { code: string }).code, "internal_auth_required");

    const signedContext = Buffer.from(JSON.stringify({
      schema_version: 1,
      principal: {
        principal_id: "internal-service-test",
        display_name: "Internal Service Test",
        principal_type: "service",
      },
      memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
      selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
      permissions: ["mission.edit"],
      auth_method: "bearer",
      issued_at: new Date().toISOString(),
      request_id: "internal-auth-test",
    }), "utf8").toString("base64url");
    const acceptedCredential = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-my-mate-auth-context": signedContext,
        "x-my-mate-auth-signature": createHmac("sha256", "internal-service-test-secret")
          .update(signedContext)
          .digest("base64url"),
      },
      body: "{}",
    });
    // The request reached the handler and was rejected only because its report
    // body is invalid, proving that authentication is the outer boundary.
    assert.equal(acceptedCredential.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

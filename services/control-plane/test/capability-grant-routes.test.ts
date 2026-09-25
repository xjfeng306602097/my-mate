import assert from "node:assert/strict";
import test from "node:test";
import { CapabilityToolError, getCapabilityRegistry } from "../src/capability-registry.js";
import { createSession } from "../src/session-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("registry-managed grants authorize one external capability version and revoke immediately", async () => {
  resetTestRoot();
  const registry = getCapabilityRegistry();
  registry.clear();
  registry.registerHostedTool({
    descriptor: {
      capability_id: "grant_test_mcp", plugin_id: "mcp.default.test", name: "Grant test", description: "External test tool",
      version: "1.0.0", risk_level: "T1", permission_scopes: ["mcp.test.invoke"], executor: "mcp",
      metadata: { workspace_id: "default", permission_enforcement: "required", authorization_subject_kind: "mcp", authorization_subject_id: "test", authorization_digest: "digest-v1" },
    },
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ ok: true }),
  });
  const session = createSession({ workspace_id: "default", created_by: "test" });
  await assert.rejects(
    () => registry.executeTool({ toolName: "grant_test_mcp", session, arguments: {} }),
    (error: unknown) => error instanceof CapabilityToolError && error.code === "capability_permission_denied",
  );
  const server = await startTestServer();
  try {
    const granted = await postJson(`${server.baseUrl}/api/registry/capability-grants`, { capability_id: "grant_test_mcp", scopes: ["mcp.test.invoke"] });
    assert.equal(granted.status, 201);
    assert.deepEqual((await registry.executeTool({ toolName: "grant_test_mcp", session, arguments: {} })), { ok: true });
    const listed = await getJson(`${server.baseUrl}/api/registry/capability-grants`);
    assert.equal(listed.body.items.length, 1);
    const revoked = await postJson(`${server.baseUrl}/api/registry/capability-grants/${granted.body.item.grant_id}/revoke`, {});
    assert.equal(revoked.status, 200);
    await assert.rejects(
      () => registry.executeTool({ toolName: "grant_test_mcp", session, arguments: {} }),
      (error: unknown) => error instanceof CapabilityToolError && error.code === "capability_permission_denied",
    );
  } finally {
    await server.close();
    registry.clear();
  }
});

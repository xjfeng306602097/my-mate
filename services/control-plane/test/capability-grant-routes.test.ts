import assert from "node:assert/strict";
import test from "node:test";
import { CapabilityRegistry, CapabilityToolError, getCapabilityRegistry } from "../src/capability-registry.js";
import { createSession } from "../src/session-store.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("hosted MCP tools validate draft 2020 tuples rather than dropping their constraints", () => {
  const registry = new CapabilityRegistry();
  registry.registerHostedTool({
    descriptor: { capability_id: "modern_mcp", plugin_id: "mcp.modern", name: "Modern", description: "Modern schema", version: "1.0.0", risk_level: "T1", permission_scopes: [], executor: "mcp", metadata: {} },
    input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { point: { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }], minItems: 2, maxItems: 2 } }, required: ["point"], additionalProperties: false },
    handler: async () => ({ ok: true }),
  });
  assert.doesNotThrow(() => registry.validateToolArguments("modern_mcp", { point: [10, 20] }));
  assert.throws(() => registry.validateToolArguments("modern_mcp", { point: ["10", 20] }), /integer/u);
  assert.throws(() => registry.validateToolArguments("modern_mcp", { point: [10, 20, 30] }), /2/u);
});

test("conversation MCP execution validates modern schemas at both execution boundaries", async () => {
  resetTestRoot();
  const registry = getCapabilityRegistry();
  registry.registerHostedTool({
    descriptor: { capability_id: "modern_conversation_mcp", plugin_id: "mcp.modern.conversation", name: "Modern", description: "Modern schema", version: "1.0.0", risk_level: "T1", permission_scopes: [], executor: "mcp", metadata: {} },
    input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { point: { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }], minItems: 2, maxItems: 2 } }, required: ["point"], additionalProperties: false },
    handler: async () => ({ ok: true }),
  });
  const session = createSession({ initial_message: "modern schema", created_by: "test" });
  try {
    const valid = await executeConversationTool({ session, call: { id: "valid-modern", name: "modern_conversation_mcp", arguments: { point: [10, 20] } } });
    assert.equal(valid.is_error, false);
    const invalid = await executeConversationTool({ session, call: { id: "invalid-modern", name: "modern_conversation_mcp", arguments: { point: ["10", 20] } } });
    assert.equal(invalid.is_error, true);
    assert.equal(invalid.content.code, "invalid_arguments");
    assert.match(String(invalid.content.message), /integer/u);
  } finally {
    registry.unregisterPlugin("mcp.modern.conversation");
  }
});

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

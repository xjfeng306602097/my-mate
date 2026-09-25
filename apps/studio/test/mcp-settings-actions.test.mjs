import assert from "node:assert/strict";
import test from "node:test";
import { createMcpSettingsActions } from "../src/mcp-settings-actions.js";

function fixture(transport = "streamable-http") {
  const calls = [];
  const server = { server_id: "fixture", name: "Fixture", transport, enabled: true };
  const state = { security: { workspaceId: "workspace-a" }, mcpServers: [server], registryEditor: { mcpServer: { serverId: "fixture" } }, ui: {} };
  const payload = { ...server };
  const actions = createMcpSettingsActions({
    state, render() {}, buildMcpServerPayload: () => ({ ok: true, payload }),
    desktopHost: { mcp: { configure: async (request) => { calls.push({ desktop: request }); return server; } } },
    request: async (url, request) => { calls.push({ url, body: JSON.parse(request.body) }); return server; },
    editorFromMcpServer: (value) => ({ serverId: value.server_id }), loadRegistry: async () => {},
  });
  return { actions, calls, payload, state };
}

test("remote MCP enable explicitly authorizes tools while disable and test do not", async () => {
  const { actions, calls } = fixture();
  await actions.setMcpServerEnabled("fixture", true);
  await actions.setMcpServerEnabled("fixture", false);
  await actions.testMcpServer("fixture");
  assert.deepEqual(calls.map((call) => call.body.approve_permission_scopes), [true, false, undefined]);
});

test("saving a disabled MCP configuration does not grant invocation", async () => {
  const { actions, calls, payload } = fixture();
  payload.enabled = false;
  await actions.saveMcpServer();
  assert.equal(calls[0].body.approve_permission_scopes, false);
  payload.enabled = true;
  await actions.saveMcpServer();
  assert.equal(calls[1].body.approve_permission_scopes, true);
});

test("stdio enable uses the Desktop confirmation boundary and preserves workspace", async () => {
  const { actions, calls } = fixture("stdio");
  await actions.setMcpServerEnabled("fixture", true);
  assert.deepEqual(calls, [{ desktop: { operation: "enable", workspaceId: "workspace-a", serverId: "fixture" } }]);
});

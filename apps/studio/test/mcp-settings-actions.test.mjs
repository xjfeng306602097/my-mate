import assert from "node:assert/strict";
import test from "node:test";
import { createMcpSettingsActions, renderAutomationSettings } from "../src/mcp-settings-actions.js";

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

test("desktop takeover shows stopping until acknowledgement and retains errors on failure", async () => {
  const state = { mcpConnectorPresets: [], mcpServers: [], desktopControl: { paused: false, busy: true } };
  let reject;
  const desktopHost = { mcp: { control: () => new Promise((_resolve, fail) => { reject = fail; }) } };
  const actions = createMcpSettingsActions({ state, desktopHost, render() {} });
  const pending = actions.controlDesktop("pause");
  const html = renderAutomationSettings({ state, desktopHost, escapeHtml: String });
  assert.match(html, /Stopping desktop actions/);
  assert.equal(state.notice, null);
  assert.equal(state.desktopControl.paused, false);
  reject(new Error("Driver did not stop"));
  await pending;
  assert.equal(state.error, "Driver did not stop");
  assert.equal(state.desktopControl.paused, false);
  assert.equal(state.desktopControlLoading, false);
});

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

function automationFixture({ desktop = true, servers = [], fail = false } = {}) {
  const calls = [];
  const preset = { preset_id: "windows-desktop", server: { server_id: "windows-desktop", name: "Windows Desktop", transport: "stdio", execution_scope: "desktop", enabled: false, tool_filter: { include: ["Snapshot", "Click", "Type"] } } };
  const state = { security: { workspaceId: "workspace-a" }, mcpConnectorPresets: [preset], mcpServers: servers, registryEditor: { mcpServer: {} }, ui: {} };
  const desktopHost = desktop ? { mcp: { configure: async request => {
    calls.push({ desktop: request });
    if (fail) throw new Error("Desktop confirmation cancelled");
    return { ...preset.server, enabled: true, status: "ready" };
  } } } : null;
  const actions = createMcpSettingsActions({ state, desktopHost, render() {},
    request: async (url, request) => { calls.push({ url, body: JSON.parse(request.body) }); return { ...preset.server, enabled: false }; },
    editorFromMcpServer: value => value, loadRegistry: async () => { calls.push({ refresh: true }); },
  });
  const html = () => renderAutomationSettings({ state, desktopHost, escapeHtml: value => String(value).replaceAll("<", "&lt;").replaceAll('"', "&quot;") });
  return { actions, calls, preset, state, html };
}

test("automation defaults off and is configured only after explicit enable through Desktop", async () => {
  const { actions, calls, preset, state, html } = automationFixture();
  assert.match(html(), /role="switch" aria-label="Computer Use" aria-checked="false"/);
  assert.equal(calls.length, 0);
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.deepEqual(calls[0], { desktop: { operation: "upsert", workspaceId: "workspace-a", config: { ...preset.server, enabled: true, approve_permission_scopes: true } } });
  assert.equal(preset.server.enabled, false);
  assert.equal(state.registrySaving, false);
  assert.deepEqual(calls[1], { refresh: true });
});

test("existing automation uses enable and disable without replacing customized configuration", async () => {
  const server = { server_id: "windows-desktop", name: "Custom Desktop", transport: "stdio", enabled: false, args: ["custom"] };
  const { actions, calls, state } = automationFixture({ servers: [server] });
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.deepEqual(calls[0], { desktop: { operation: "enable", workspaceId: "workspace-a", serverId: "windows-desktop" } });
  state.mcpServers[0].enabled = true;
  await actions.setAutomationEnabled("windows-desktop", false);
  assert.deepEqual(calls[2], { url: "/api/registry/mcp-servers/windows-desktop/disable", body: { approve_permission_scopes: false } });
  assert.deepEqual(server.args, ["custom"]);
});

test("web cannot enable local automation but can revoke an enabled connector", async () => {
  const { actions, calls, state, html } = automationFixture({ desktop: false });
  assert.match(html(), /data-preset-id="windows-desktop" data-enabled="true" disabled/);
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.match(state.error, /Open My Mate Desktop/);
  assert.equal(calls.length, 0);
  state.mcpServers = [{ server_id: "windows-desktop", transport: "stdio", enabled: true }];
  assert.doesNotMatch(html(), /data-preset-id="windows-desktop" data-enabled="false" disabled/);
  await actions.setAutomationEnabled("windows-desktop", false);
  assert.equal(calls[0].url, "/api/registry/mcp-servers/windows-desktop/disable");
});

test("cancelled enable refreshes authoritative state and never falsely enables the switch", async () => {
  const { actions, calls, state, html } = automationFixture({ fail: true });
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.equal(state.error, "Desktop confirmation cancelled");
  assert.equal(state.registrySaving, false);
  assert.match(html(), /aria-label="Computer Use" aria-checked="false"/);
  assert.deepEqual(calls.at(-1), { refresh: true });
});

test("automation ignores duplicate toggles and unrecognized connector ids", async () => {
  const { actions, calls, state } = automationFixture();
  await actions.setAutomationEnabled("unknown", true);
  await actions.setAutomationEnabled("windows-desktop", false);
  state.registrySaving = true;
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.equal(calls.length, 0);
});

test("loading settings cannot trigger enable and browser preset keeps its own session scope", async () => {
  const { actions, calls, state } = automationFixture();
  state.registryLoading = true;
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.equal(calls.length, 0);
  state.registryLoading = false;
  state.mcpConnectorPresets.push({ preset_id: "playwright", server: { server_id: "playwright", name: "Playwright Browser", transport: "stdio", enabled: false, execution_scope: "session" } });
  await actions.setAutomationEnabled("playwright", true);
  assert.equal(calls[0].desktop.config.server_id, "playwright");
  assert.equal(calls[0].desktop.config.execution_scope, "session");
});

test("web cannot re-enable an existing local connector", async () => {
  const { actions, calls, state } = automationFixture({ desktop: false, servers: [{ server_id: "windows-desktop", transport: "stdio", enabled: false }] });
  await actions.setAutomationEnabled("windows-desktop", true);
  assert.match(state.error, /Open My Mate Desktop/);
  assert.equal(calls.length, 0);
});

test("automation separates enablement from connection health and escapes driver errors", () => {
  const { state, html } = automationFixture({ servers: [{ server_id: "windows-desktop", enabled: true, status: "error", last_error: "<script>unsafe</script>", discovered_tools: [{ tool_name: "Snapshot" }] }] });
  assert.match(html(), /aria-label="Computer Use" aria-checked="true"/);
  assert.match(html(), /Enabled · connection failed/);
  assert.match(html(), /&lt;script>/);
  assert.doesNotMatch(html(), /<script>/);
  state.mcpServers[0].status = "ready";
  assert.match(html(), /Enabled · connection verified/);
  assert.match(html(), /Agent tool permissions and action approvals still apply/);
});

test("pending automation startup is visible without falsely marking the switch enabled", async () => {
  const { state, html } = automationFixture();
  let finish;
  let polls = 0;
  const actions = createMcpSettingsActions({ state, render() {},
    desktopHost: { mcp: { configure: () => new Promise(resolve => { finish = resolve; }) } },
    request: async url => {
      assert.equal(url, "/api/registry/mcp-servers");
      polls += 1;
      return { items: [{ server_id: "windows-desktop", enabled: true, status: "connecting" }] };
    },
    loadRegistry: async () => {},
  });
  const pending = actions.setAutomationEnabled("windows-desktop", true);
  assert.match(html(), /Starting · waiting for Desktop confirmation or driver startup/);
  assert.match(html(), /aria-label="Computer Use" aria-checked="false" aria-busy="true"/);
  try {
    await new Promise(resolve => setTimeout(resolve, 1150));
    assert.ok(polls >= 1);
    assert.equal(state.mcpServers[0].status, "connecting");
    assert.match(html(), /aria-label="Computer Use" aria-checked="true" aria-busy="true"/);
  } finally {
    finish({ name: "Windows Desktop", enabled: true, status: "ready" });
    await pending;
  }
  assert.equal(state.automationEnablingId, "");
  assert.equal(state.registrySaving, false);
});


test("desktop takeover uses only trusted Desktop IPC and preserves failure state", async () => {
  const { state } = automationFixture();
  const calls = [];
  const desktopHost = { mcp: { configure() {}, control: async ({ action }) => {
    calls.push(action);
    if (action === "resume") throw new Error("Driver has not stopped");
    return { paused: true, busy: false };
  } } };
  const actions = createMcpSettingsActions({ state, desktopHost, render() {}, request: async () => { throw new Error("Public route must not control Desktop"); } });
  await actions.controlDesktop("pause");
  assert.deepEqual(state.desktopControl, { paused: true, busy: false });
  assert.match(renderAutomationSettings({ state, desktopHost, escapeHtml: String }), /Paused for you/);
  await actions.controlDesktop("resume");
  assert.equal(state.desktopControl.paused, true);
  assert.match(state.error, /Driver has not stopped/);
  await actions.controlDesktop("unrecognized");
  assert.deepEqual(calls, ["pause", "resume"]);
  assert.equal(state.desktopControlLoading, false);
});

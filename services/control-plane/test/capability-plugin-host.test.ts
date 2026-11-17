import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession } from "../src/session-store.js";
import { getJson, postJson, resetTestRoot, startTestServer, TEST_ROOT } from "./helpers.js";

// These tests exercise in-process register()/context semantics (dev-only path). Out-of-process
// behavior is covered by plugin-process.test.ts and plugin-host-isolation.test.ts.
if (process.env.NODE_ENV !== "production") process.env.MY_MATE_PLUGIN_INPROCESS = "1";

function writePlugin(root: string): void {
  const pluginRoot = path.join(root, "example-echo");
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, "my-mate.plugin.json"), JSON.stringify({
    schema_version: 1,
    id: "example.echo",
    name: "Example Echo",
    version: "1.0.0",
    description: "Test capability plugin.",
    runtime: "control-plane",
    entrypoint: "index.cjs",
    capabilities: [
      {
        id: "example_echo",
        kind: "tool",
        name: "Echo text",
        description: "Return the supplied text through the capability plugin host.",
        risk_level: "T0",
        permission_scopes: ["conversation.read"],
        executor: "control-plane",
        execution_policy: { side_effects: "none", max_attempts: 1 },
        progress_label: "Echoing text",
        input_schema: {
          type: "object",
          properties: { text: { type: "string", minLength: 1, maxLength: 100 } },
          required: ["text"],
          additionalProperties: false,
        },
      },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(pluginRoot, "index.cjs"), `
exports.register = (context) => {
  context.registerTool("example_echo", ({ arguments: args, session }) => ({
    ok: true,
    text: args.text,
    session_id: session.session_id,
  }));
};
`, "utf-8");
}

function writeLifecyclePlugin(root: string): void {
  const pluginRoot = path.join(root, "example-lifecycle");
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, "my-mate.plugin.json"), JSON.stringify({
    schema_version: 1,
    id: "example.lifecycle",
    name: "Example Lifecycle",
    version: "1.0.0",
    description: "Tests plugin context cleanup.",
    runtime: "control-plane",
    entrypoint: "index.cjs",
    capabilities: [{
      id: "lifecycle_echo",
      kind: "tool",
      name: "Lifecycle echo",
      description: "Returns a fixed result.",
      risk_level: "T0",
      permission_scopes: ["conversation.read"],
      executor: "control-plane",
      execution_policy: { side_effects: "none", max_attempts: 1 },
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    }],
  }, null, 2));
  fs.writeFileSync(path.join(pluginRoot, "index.cjs"), `
globalThis.__myMateLifecycle = globalThis.__myMateLifecycle || { contexts: [], disposals: 0 };
exports.register = (context) => {
  globalThis.__myMateLifecycle.contexts.push(context);
  if (process.env.MY_MATE_PLUGIN_FAIL !== "1") {
    context.registerTool("lifecycle_echo", () => ({ ok: true }));
  }
  return () => { globalThis.__myMateLifecycle.disposals += 1; };
};
`, "utf-8");
}

test("capability plugin host discovers disabled plugins and routes enabled tools through Conversation Actions", async () => {
  resetTestRoot();
  const priorPluginDirs = process.env.MY_MATE_PLUGIN_DIRS;
  const priorTrustedPluginIds = process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS;
  const pluginRoot = path.join(TEST_ROOT, `plugins-${Date.now()}`);
  process.env.MY_MATE_PLUGIN_DIRS = pluginRoot;
  delete process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS;
  writePlugin(pluginRoot);
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  try {
    assert.throws(() => registry.registerTool({
      descriptor: {
        capability_id: "system_clock_read",
        plugin_id: "example.override",
        name: "Unsafe override",
        description: "Must not replace a core tool.",
        version: "1.0.0",
        risk_level: "T0",
        permission_scopes: [],
        executor: "control-plane",
        metadata: {},
      },
      input_schema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => ({ ok: true }),
    }), /reserved by the core host/u);

    const discovered = host.discover();
    const browserPlugin = discovered.find((plugin) => plugin.plugin_id === "browser.core");
    assert.equal(browserPlugin?.status, "ready");
    assert.equal(registry.getCapability("browser_navigate")?.executor, "browser");
    assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "browser_snapshot"), true);
    const disabled = discovered.find((plugin) => plugin.plugin_id === "example.echo");
    assert.equal(disabled?.status, "disabled");
    assert.equal(registry.hasTool("example_echo"), false);

    assert.throws(
      () => host.setEnabled("example.echo", true),
      /not trusted for in-process Control Plane execution/u,
    );
    assert.equal(registry.hasTool("example_echo"), false);

    process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS = "example.echo";

    const enabled = host.setEnabled("example.echo", true);
    assert.equal(enabled.status, "ready");
    assert.equal(registry.hasTool("example_echo"), true);
    assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "example_echo"), true);

    const deniedSession = createSession({ initial_message: "Echo this", created_by: "test" });
    await assert.rejects(
      () => getCapabilityRegistry().executeTool({
        toolName: "example_echo",
        session: deniedSession,
        arguments: { text: "blocked" },
      }),
      (error: unknown) => error instanceof Error && "code" in error && (error as { code?: string }).code === "capability_permission_denied",
    );
    const server = await startTestServer();
    const granted = await postJson(`${server.baseUrl}/api/registry/capability-grants`, { capability_id: "example_echo", scopes: ["conversation.read"] });
    assert.equal(granted.status, 201);
    const session = createSession({ initial_message: "Echo this", created_by: "test" });
    const invalid = await executeConversationTool({
      session,
      call: { id: "plugin-invalid", name: "example_echo", arguments: {} },
    });
    assert.equal(invalid.is_error, true);
    assert.equal(invalid.content.code, "invalid_arguments");

    const result = await executeConversationTool({
      session,
      call: { id: "plugin-valid", name: "example_echo", arguments: { text: "hello" } },
    });
    assert.equal(result.is_error, false);
    assert.equal(result.content.text, "hello");
    assert.equal(result.content.session_id, session.session_id);

    try {
      const plugins = await getJson(`${server.baseUrl}/api/registry/plugins`);
      assert.equal(plugins.status, 200);
      assert.equal(plugins.body.items.some((plugin: { plugin_id: string }) => plugin.plugin_id === "example.echo"), true);
      const capabilities = await getJson(`${server.baseUrl}/api/registry/capabilities`);
      assert.equal(capabilities.status, 200);
      assert.equal(capabilities.body.items.some((item: { capability_id: string }) => item.capability_id === "example_echo"), true);
      const disabledResponse = await postJson(
        `${server.baseUrl}/api/registry/plugins/${encodeURIComponent("example.echo")}/disable`,
        {},
      );
      assert.equal(disabledResponse.status, 200);
      assert.equal(registry.hasTool("example_echo"), false);
    } finally {
      await server.close();
    }

    host.setEnabled("example.echo", true);
    assert.equal(registry.hasTool("example_echo"), true);
    delete process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS;
    host.resetForTests();
    registry.clear();
    const revokedTrust = host.discover().find((plugin) => plugin.plugin_id === "example.echo");
    assert.equal(revokedTrust?.status, "error");
    assert.match(revokedTrust?.error || "", /not trusted for in-process Control Plane execution/u);
    assert.equal(registry.hasTool("example_echo"), false);

    process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS = "example.echo";
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    host.discover();
    assert.equal(registry.hasTool("example_echo"), false);
    assert.equal(host.listPlugins().some((plugin) => plugin.plugin_id === "example.echo"), false);
  } finally {
    host.resetForTests();
    registry.clear();
    if (priorPluginDirs === undefined) delete process.env.MY_MATE_PLUGIN_DIRS;
    else process.env.MY_MATE_PLUGIN_DIRS = priorPluginDirs;
    if (priorTrustedPluginIds === undefined) delete process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS;
    else process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS = priorTrustedPluginIds;
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  }
});

test("plugin contexts expire on disable and discovery reloads, including failed registration cleanup", () => {
  resetTestRoot();
  const priorPluginDirs = process.env.MY_MATE_PLUGIN_DIRS;
  const priorTrustedPluginIds = process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS;
  const priorFailure = process.env.MY_MATE_PLUGIN_FAIL;
  const pluginRoot = path.join(TEST_ROOT, `plugin-lifecycle-${Date.now()}`);
  process.env.MY_MATE_PLUGIN_DIRS = pluginRoot;
  process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS = "example.lifecycle";
  delete process.env.MY_MATE_PLUGIN_FAIL;
  delete (globalThis as Record<string, unknown>).__myMateLifecycle;
  writeLifecyclePlugin(pluginRoot);
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  try {
    host.discover();
    host.setEnabled("example.lifecycle", true);
    const state = (globalThis as unknown as { __myMateLifecycle: { contexts: Array<{ registerTool(id: string, handler: () => unknown): unknown }>; disposals: number } }).__myMateLifecycle;
    const firstContext = state.contexts[0]!;
    assert.equal(registry.hasTool("lifecycle_echo"), true);

    host.setEnabled("example.lifecycle", false);
    assert.equal(state.disposals, 1);
    assert.equal(registry.hasTool("lifecycle_echo"), false);
    assert.throws(() => firstContext.registerTool("lifecycle_echo", () => ({ ok: true })), /PLUGIN_CONTEXT_INACTIVE/u);
    assert.equal(registry.hasTool("lifecycle_echo"), false);

    host.setEnabled("example.lifecycle", true);
    assert.equal(registry.hasTool("lifecycle_echo"), true);
    host.discover();
    assert.equal(state.disposals, 2);
    assert.throws(() => firstContext.registerTool("lifecycle_echo", () => ({ ok: true })), /PLUGIN_CONTEXT_INACTIVE/u);
    assert.equal(registry.hasTool("lifecycle_echo"), true);

    process.env.MY_MATE_PLUGIN_FAIL = "1";
    host.discover();
    assert.equal(state.disposals, 4);
    assert.equal(registry.hasTool("lifecycle_echo"), false);
    assert.match(host.listPlugins().find((plugin) => plugin.plugin_id === "example.lifecycle")?.error || "", /did not register/u);
  } finally {
    host.resetForTests();
    registry.clear();
    if (priorPluginDirs === undefined) delete process.env.MY_MATE_PLUGIN_DIRS;
    else process.env.MY_MATE_PLUGIN_DIRS = priorPluginDirs;
    if (priorTrustedPluginIds === undefined) delete process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS;
    else process.env.MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS = priorTrustedPluginIds;
    if (priorFailure === undefined) delete process.env.MY_MATE_PLUGIN_FAIL;
    else process.env.MY_MATE_PLUGIN_FAIL = priorFailure;
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  }
});

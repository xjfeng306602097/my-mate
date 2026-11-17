import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resetTestRoot, TEST_ROOT } from "./helpers.js";

function writePlugin(root: string, body: string) {
  const dir = path.join(root, "iso");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "my-mate.plugin.json"), JSON.stringify({
    schema_version: 1, id: "iso.plugin", name: "Iso", version: "1.0.0", description: "d", runtime: "control-plane",
    entrypoint: "index.cjs",
    capabilities: [{ id: "iso_echo", kind: "tool", name: "Echo", description: "d", risk_level: "T0",
      permission_scopes: ["conversation.read"], executor: "control-plane",
      execution_policy: { side_effects: "none", max_attempts: 1 },
      input_schema: { type: "object", properties: {}, additionalProperties: true } }],
  }));
  fs.writeFileSync(path.join(dir, "index.cjs"), body);
}
const OK = `exports.register = (c) => { c.registerTool("iso_echo", () => ({ ok: true, pid: process.pid })); };`;

async function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>) {
  const prior: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { prior[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { await fn(); } finally { for (const k of Object.keys(env)) { if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k]; } }
}

test("third-party plugin loads out-of-process and a failing entrypoint is unloaded", { timeout: 60000 }, async () => {
  resetTestRoot();
  const root = path.join(TEST_ROOT, `iso-${Date.now()}`);
  await withEnv({ MY_MATE_PLUGIN_DIRS: root, MY_MATE_PLUGIN_INPROCESS: undefined, MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS: "iso.plugin" }, async () => {
    const host = getCapabilityPluginHost(); const registry = getCapabilityRegistry();
    writePlugin(root, OK);
    host.resetForTests(); registry.clear();
    try {
      host.discover();
      const st = host.setEnabled("iso.plugin", true);
      assert.equal(st.loaded, true, st.error || "");
      assert.ok(registry.listCapabilities().some((c) => c.capability_id === "iso_echo"));
      writePlugin(root, `throw new Error("boom");`);
      host.resetForTests(); registry.clear(); host.discover();
      host.setEnabled("iso.plugin", true);
      await new Promise((r) => setTimeout(r, 3000));
      const after = host.listPlugins().find((p) => p.plugin_id === "iso.plugin");
      assert.equal(after?.loaded, false);
      assert.match(after?.error || "", /failed to start/);
    } finally { host.resetForTests(); registry.clear(); }
  });
});

test("in-process dev flag is refused for third-party plugins in production", async () => {
  resetTestRoot();
  const root = path.join(TEST_ROOT, `iso-prod-${Date.now()}`);
  await withEnv({ MY_MATE_PLUGIN_DIRS: root, MY_MATE_PLUGIN_INPROCESS: "1", NODE_ENV: "production", MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS: "iso.plugin" }, async () => {
    const host = getCapabilityPluginHost(); const registry = getCapabilityRegistry();
    writePlugin(root, OK);
    host.resetForTests(); registry.clear();
    try {
      host.discover();
      const st = host.setEnabled("iso.plugin", true);
      assert.equal(st.loaded, false);
      assert.match(st.error || "", /refused/);
    } finally { host.resetForTests(); registry.clear(); }
  });
});

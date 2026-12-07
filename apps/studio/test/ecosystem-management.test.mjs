import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopPluginManager } from "../src/desktop-plugin-manager.js";
import { createRemoteSkillCatalogManager } from "../src/remote-skill-catalog.js";

test("Desktop plugin review and restore pass the displayed package digest to the private bridge", async () => {
  const invocations = [];
  const item = { plugin_id: "demo", name: "Demo", version: "2.0.0", enabled: false, current_digest: "current", source: "data", status: "disabled",
    versions: [{ version: "1.0.0", digest: "prior" }, { version: "2.0.0", digest: "current" }] };
  const manager = createDesktopPluginManager({
    bridge: () => ({ manage: async request => {
      invocations.push(request);
      return request.action === "list" ? { items: [item] } : { ok: true };
    } }),
    escapeHtml: String, render() {}, workspaceId: () => "workspace-a",
  });
  await manager.run("list");
  assert.match(manager.panel(), /Review & enable/u);
  assert.match(manager.panel(), /Restore/u);
  await manager.run("enable", { pluginId: "demo" });
  assert.deepEqual(invocations[1], { action: "enable", pluginId: "demo", digest: undefined, currentDigest: "current", workspaceId: "workspace-a" });
  await manager.run("rollback", { pluginId: "demo", digest: "prior" });
  assert.equal(invocations[3].digest, "prior");
  assert.match(manager.panel(), /disabled state/u);
});

test("remote Skill install requires a matching scan and sends its reviewed digest and permissions", async () => {
  const requests = [];
  const source = { source_id: "source-1", enabled: true, kind: "http", name: "Catalog" };
  let digest = "changed";
  const manager = createRemoteSkillCatalogManager({
    request: async (url, options) => {
      requests.push({ url, body: options?.body && JSON.parse(options.body) });
      if (url.endsWith("/packages")) return { items: [{ id: "demo", version: "1.0.0", name: "Demo", digest: "pinned" }] };
      if (url.endsWith("/scan")) return { installable: true, signature: "verified", package_digest: digest, file_count: 3, total_bytes: 100,
        permission_delta: { requires_review: true, requested_permission_scopes: ["workspace.read"] } };
      return { item: { name: "Demo", version: "1.0.0" } };
    },
    escapeHtml: String, render() {}, refreshRegistry: async () => {}, workspaceId: () => "workspace-a",
  });
  const control = { dataset: { package: "demo@1.0.0" }, closest: () => ({
    querySelectorAll: () => [{ dataset: { remoteSkillField: "source" }, value: source.source_id }],
  }) };
  await manager.run("list", control);
  await manager.run("scan", control);
  assert.doesNotMatch(manager.panel([source]), /Approve & install/u);
  await manager.run("install", control);
  assert.equal(requests.length, 2);
  digest = "pinned";
  await manager.run("scan", control);
  assert.match(manager.panel([source]), /workspace\.read/u);
  await manager.run("install", control);
  assert.deepEqual(requests[3].body, {
    source_id: source.source_id, source_path: "demo@1.0.0", expected_package_digest: "pinned",
    approve_permission_delta: true, approve_permission_scopes: true,
  });
  assert.match(manager.panel([source]), /Installed Demo v1\.0\.0/u);
});

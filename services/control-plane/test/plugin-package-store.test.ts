import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../src/config.js";
import { activePluginPackageDigest, installPluginPackage, listPluginPackageVersions, rollbackPluginPackage } from "../src/plugin-package-store.js";
import { readPluginPackage } from "../src/plugin-package-files.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

function sourcePackage(version = "1.0.0") {
  const root = path.join(DATA_DIR, "package-import-source");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "my-mate.plugin.json"), JSON.stringify({
    schema_version: 1, id: "package.fixture", name: "Package fixture", version,
    description: "Local package test", runtime: "browser", enabled_by_default: true,
    capabilities: [{ id: "package.fixture.inspect", kind: "tool", name: "Inspect", description: "Inspect test data",
      risk_level: "T0", executor: "browser", permission_scopes: ["browser.read"], input_schema: { type: "object" },
      execution_policy: { side_effects: "none" } }],
  }));
  fs.writeFileSync(path.join(root, "dependency.js"), `export const version = ${JSON.stringify(version)};\n`);
  return root;
}

test("local package versions are immutable and rollback verifies exact contents", () => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  const first = installPluginPackage({ sourcePath, installedBy: "test" });
  assert.equal(activePluginPackageDigest(first.plugin_id), first.digest);
  sourcePackage("2.0.0");
  const second = installPluginPackage({ sourcePath, installedBy: "test", expectedCurrentDigest: first.digest });
  assert.notEqual(second.digest, first.digest);
  assert.equal(listPluginPackageVersions(first.plugin_id).length, 2);
  assert.throws(() => rollbackPluginPackage({ pluginId: first.plugin_id, digest: first.digest, expectedCurrentDigest: first.digest }), /reload its current digest/);
  rollbackPluginPackage({ pluginId: first.plugin_id, digest: first.digest, expectedCurrentDigest: second.digest });
  assert.equal(activePluginPackageDigest(first.plugin_id), first.digest);
  const stored = path.join(DATA_DIR, "capability-plugin-packages", first.plugin_id, second.digest, "package", "dependency.js");
  fs.writeFileSync(stored, "tampered");
  assert.throws(() => rollbackPluginPackage({ pluginId: first.plugin_id, digest: second.digest, expectedCurrentDigest: first.digest }), /digest mismatch/);
  assert.equal(activePluginPackageDigest(first.plugin_id), first.digest);
});

test("package digest includes imported dependencies and rejects oversized input", () => {
  resetTestRoot();
  const source = sourcePackage();
  const first = readPluginPackage(source).digest;
  fs.writeFileSync(path.join(source, "dependency.js"), "changed without a manifest version bump");
  assert.notEqual(readPluginPackage(source).digest, first);
  const large = fs.openSync(path.join(source, "oversized.bin"), "w");
  fs.ftruncateSync(large, 32 * 1024 * 1024 + 1);
  fs.closeSync(large);
  assert.throws(() => readPluginPackage(source), /32 MiB/);
});

test("installer rejects entrypoint traversal and does not activate when preflight refuses", () => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  assert.throws(() => installPluginPackage({ sourcePath, installedBy: "test", beforeActivate: () => { throw new Error("refused"); } }), /refused/);
  assert.equal(activePluginPackageDigest("package.fixture"), null);
  const manifestPath = path.join(sourcePath, "my-mate.plugin.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, runtime: "control-plane", entrypoint: "../escape.js" }));
  assert.throws(() => installPluginPackage({ sourcePath, installedBy: "test" }), /entrypoint must be/);
  assert.equal(activePluginPackageDigest("package.fixture"), null);
});

test("failed activation restores the previous directory and package links are rejected", (t) => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  const first = installPluginPackage({ sourcePath, installedBy: "test" });
  sourcePackage("2.0.0");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".activate-")) throw new Error("simulated swap failure");
    return rename(from, to);
  });
  assert.throws(() => installPluginPackage({ sourcePath, installedBy: "test", expectedCurrentDigest: first.digest }), /simulated swap failure/);
  assert.equal(activePluginPackageDigest(first.plugin_id), first.digest);
  const outside = path.join(DATA_DIR, "outside-package");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(sourcePath, "linked-directory"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => readPluginPackage(sourcePath), /symbolic links or junctions/);
});

// renameWithRetry only retries on win32 (storage-backend.ts); on POSIX a rename
// EPERM is a real error and is surfaced immediately.
test("activation retries transient Windows rename failures", { skip: process.platform !== "win32" }, (t) => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  const first = installPluginPackage({ sourcePath, installedBy: "test" });
  sourcePackage("2.0.0");
  const rename = fs.renameSync;
  let failures = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".activate-") && failures++ < 2) {
      throw Object.assign(new Error("temporary Windows file lock"), { code: "EPERM" });
    }
    return rename(from, to);
  });
  const second = installPluginPackage({ sourcePath, installedBy: "test", expectedCurrentDigest: first.digest });
  assert.notEqual(second.digest, first.digest);
  assert.equal(failures, 3);
  assert.equal(activePluginPackageDigest(first.plugin_id), second.digest);
});

test("HTTP import and rollback keep packages disabled and require the current digest", async () => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  const server = await startTestServer();
  try {
    const first = await postJson(`${server.baseUrl}/api/registry/plugins/install`, { source_path: sourcePath });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.enabled, false);
    const plugins = await getJson(`${server.baseUrl}/api/registry/plugins`);
    assert.equal(plugins.body.items.find((item: { plugin_id: string }) => item.plugin_id === "package.fixture").enabled, false);
    sourcePackage("2.0.0");
    assert.equal((await postJson(`${server.baseUrl}/api/registry/plugins/install`, { source_path: sourcePath })).status, 409);
    const second = await postJson(`${server.baseUrl}/api/registry/plugins/install`, { source_path: sourcePath, expected_current_digest: first.body.item.digest });
    assert.equal(second.status, 201);
    const versions = await getJson(`${server.baseUrl}/api/registry/plugins/package.fixture/versions`);
    assert.equal(versions.body.current_digest, second.body.item.digest);
    const reverted = await postJson(`${server.baseUrl}/api/registry/plugins/package.fixture/rollback`, { digest: first.body.item.digest, expected_current_digest: second.body.item.digest });
    assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
    assert.equal(reverted.body.enabled, false);
    assert.equal(activePluginPackageDigest("package.fixture"), first.body.item.digest);
  } finally { await server.close(); }
});

test("Desktop plugin management requires the private bridge and pins package mutations", async () => {
  resetTestRoot();
  const server = await startTestServer({ desktopBridgeToken: "test-desktop-plugin-bridge" });
  const endpoint = `${server.baseUrl}/api/internal/desktop/plugins`;
  const headers = { authorization: "Bearer test-desktop-plugin-bridge" };
  try {
    assert.equal((await postJson(endpoint, { action: "list" })).status, 401);
    const first = await postJson(endpoint, { action: "install", source_path: sourcePackage() }, headers);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.enabled, false);
    const id = first.body.item.plugin_id;
    const versionOne = first.body.item.digest;
    const stale = await postJson(endpoint, { action: "enable", plugin_id: id, workspace_id: "default", expected_current_digest: "wrong" }, headers);
    assert.equal(stale.status, 409);
    const enabled = await postJson(endpoint, { action: "enable", plugin_id: id, workspace_id: "default", expected_current_digest: versionOne }, headers);
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    const second = await postJson(endpoint, { action: "install", plugin_id: id, source_path: sourcePackage("2.0.0"), expected_current_digest: versionOne }, headers);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const inventory = await postJson(endpoint, { action: "list" }, headers);
    const current = inventory.body.items.find((item: { plugin_id: string }) => item.plugin_id === id);
    assert.equal(current.current_digest, second.body.item.digest);
    assert.equal(current.versions.length, 2);
    assert.equal(current.root_path, undefined);
    const rollback = await postJson(endpoint, { action: "rollback", plugin_id: id, digest: versionOne, expected_current_digest: current.current_digest }, headers);
    assert.equal(rollback.status, 200, JSON.stringify(rollback.body));
    assert.equal(rollback.body.enabled, false);
    assert.equal(rollback.body.item.digest, versionOne);
  } finally { await server.close(); }
});

test("HTTP activation failure restores both the old bytes and its enabled state", async (t) => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  const server = await startTestServer();
  try {
    const first = await postJson(`${server.baseUrl}/api/registry/plugins/install`, { source_path: sourcePath });
    const enabled = await postJson(`${server.baseUrl}/api/registry/plugins/package.fixture/enable`, { approve_permission_scopes: true });
    assert.equal(enabled.status, 200);
    sourcePackage("2.0.0");
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(from).includes(".activate-")) throw new Error("simulated activation failure");
      return rename(from, to);
    });
    const failed = await postJson(`${server.baseUrl}/api/registry/plugins/install`, { source_path: sourcePath, expected_current_digest: first.body.item.digest });
    assert.equal(failed.status, 400);
    const plugins = await getJson(`${server.baseUrl}/api/registry/plugins`);
    const restored = plugins.body.items.find((item: { plugin_id: string }) => item.plugin_id === "package.fixture");
    assert.equal(restored.enabled, true);
    assert.equal(restored.loaded, true);
    assert.equal(restored.version, "1.0.0");
    assert.equal(activePluginPackageDigest("package.fixture"), first.body.item.digest);
  } finally { await server.close(); }
});

test("failed rollback rename preserves the previous backup for recovery", (t) => {
  resetTestRoot();
  const sourcePath = sourcePackage();
  const first = installPluginPackage({ sourcePath, installedBy: "test" });
  sourcePackage("2.0.0");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".activate-") || String(from).includes(".previous-")) throw new Error("filesystem unavailable");
    return rename(from, to);
  });
  assert.throws(() => installPluginPackage({ sourcePath, installedBy: "test", expectedCurrentDigest: first.digest }), /filesystem unavailable/);
  const root = path.join(DATA_DIR, "capability-plugin-packages");
  const backup = fs.readdirSync(root).find((entry) => entry.startsWith(".previous-"));
  assert.ok(backup);
  assert.equal(readPluginPackage(path.join(root, backup)).digest, first.digest);
  mock.mock.restore();
  rollbackPluginPackage({ pluginId: first.plugin_id, digest: first.digest, expectedCurrentDigest: null });
  assert.equal(activePluginPackageDigest(first.plugin_id), first.digest);
});

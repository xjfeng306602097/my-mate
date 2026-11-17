import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { resetTestRoot } from "./helpers.js";
import { upsertProviderConnection } from "../src/provider-connection-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { nativeWebSearchRouteAvailable, recordNativeWebSearchDowngrade, recordNativeWebSearchSuccess } from "../src/native-web-search-state.js";

for (const backend of ["file-json", "sqlite"] as const) test(`${backend}: downgrade survives process restart and isolates model/config/credentials/workspace`, () => {
  resetTestRoot();
  setJsonStorageBackend(createJsonStorageBackend(backend));
  const connection = upsertProviderConnection({ connection_id: "search-state", name: "Search state", agent_runtime: "codex", provider: "openai",
    protocol: "openai-responses", base_url: "https://provider.example", models: ["one", "two"], default_model: "one", status: "active", metadata: { native_web_search: true } });
  const route = { connection, model: "one", apiKey: "fixture-secret" };
  const now = Date.now();
  assert.equal(nativeWebSearchRouteAvailable(route, "first", now), true);
  recordNativeWebSearchDowngrade(route, "unsupported", now);
  assert.equal(nativeWebSearchRouteAvailable(route, "second", now), false);
  const child = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "--input-type=module", "-e", `
    import { nativeWebSearchRouteAvailable } from './src/native-web-search-state.ts';
    console.log(nativeWebSearchRouteAvailable(${JSON.stringify(route)}, 'restarted', ${now}));
  `], { encoding: "utf8", env: { ...process.env, MY_MATE_STORAGE_BACKEND: backend } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "false");
  assert.equal(nativeWebSearchRouteAvailable({ ...route, model: "two" }, "other", now), true);
  assert.equal(nativeWebSearchRouteAvailable({ ...route, apiKey: "rotated-fixture" }, "other", now), true);
  assert.equal(nativeWebSearchRouteAvailable({ ...route, connection: { ...connection, workspace_id: "other" } }, "other", now), true);
  assert.equal(nativeWebSearchRouteAvailable({ ...route, connection: { ...connection, base_url: "https://new.example" } }, "other", now), true);
  assert.equal(nativeWebSearchRouteAvailable({ ...route, connection: { ...connection, metadata: { native_web_search: false } } }, "other", now), true);
  const expired = now + 24 * 60 * 60 * 1_000 + 1;
  assert.equal(nativeWebSearchRouteAvailable(route, "probe-one", expired), true);
  assert.equal(nativeWebSearchRouteAvailable(route, "probe-two", expired), false);
  recordNativeWebSearchSuccess(route);
  assert.equal(nativeWebSearchRouteAvailable(route, "after-success", expired), true);
});

import assert from "node:assert/strict";
import test from "node:test";
import { registerRegistryPluginRoutes } from "../src/routes/registry-plugin-routes.js";
import type { Express, Request, Response } from "express";
import type { CapabilityPluginHost, CapabilityPluginStatus } from "../src/plugin-host.js";

type HarnessRequest = { params?: Record<string, string | undefined> };
type Handler = (req: HarnessRequest, res: Pick<Response, "status" | "json">) => unknown;
function harness() {
  const routes = new Map<string, Handler>();
  const app = {
    get(path: string, handler: Handler) { routes.set(`GET ${path}`, handler); },
    post(path: string, handler: Handler) { routes.set(`POST ${path}`, handler); },
  } as Express;
  return { app, routes };
}
function response() {
  const result: { status?: number; body?: unknown } = {};
  const res = { status(code: number) { result.status = code; return res; }, json(body: unknown) { result.body = body; return res; } } as Pick<Response, "status" | "json">;
  return { res, result };
}

test("registry plugin routes preserve list, reload, and enable/disable contracts", () => {
  const { app, routes } = harness();
  const calls: unknown[] = [];
  const plugin = { plugin_id: "demo", status: "ready" } as CapabilityPluginStatus;
  registerRegistryPluginRoutes(app, {
    getSingleParam: (value) => typeof value === "string" ? value : null,
    pluginHost: {
      listPlugins: () => [plugin],
      discover: () => { calls.push("discover"); return [plugin]; },
      setEnabled: (id, enabled) => { calls.push([id, enabled]); return { ...plugin, status: enabled ? "ready" : "disabled" }; },
    },
  });
  const listed = response(); routes.get("GET /api/registry/plugins")!({}, listed.res);
  assert.deepEqual(listed.result.body, { items: [plugin] });
  const reloaded = response(); routes.get("POST /api/registry/plugins/reload")!({}, reloaded.res);
  assert.deepEqual(reloaded.result.body, { items: [plugin] });
  const enabled = response(); routes.get("POST /api/registry/plugins/:pluginId/enable")!({ params: { pluginId: "demo" } }, enabled.res);
  const disabled = response(); routes.get("POST /api/registry/plugins/:pluginId/disable")!({ params: { pluginId: "demo" } }, disabled.res);
  assert.deepEqual(calls, ["discover", ["demo", true], ["demo", false]]);
  assert.equal((enabled.result.body as Record<string, unknown>).status, "ready");
  assert.equal((disabled.result.body as Record<string, unknown>).status, "disabled");
});

test("registry plugin enable rejects a missing plugin id without mutating the host", () => {
  const { app, routes } = harness();
  let calls = 0;
  const pluginHost: Pick<CapabilityPluginHost, "listPlugins" | "discover" | "setEnabled"> = {
    listPlugins: () => [],
    discover: () => [],
    setEnabled: () => { calls += 1; return {} as CapabilityPluginStatus; },
  };
  registerRegistryPluginRoutes(app, {
    getSingleParam: () => null,
    pluginHost,
  });
  const result = response(); routes.get("POST /api/registry/plugins/:pluginId/enable")!({ params: {} }, result.res);
  assert.equal(result.result.status, 400);
  assert.deepEqual(result.result.body, { code: "invalid_request", message: "pluginId is required." });
  assert.equal(calls, 0);
});

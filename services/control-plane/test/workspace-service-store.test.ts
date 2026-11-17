import assert from "node:assert/strict";
import test from "node:test";
import {
  createWorkspaceService,
  getWorkspaceService,
  listAllWorkspaceServices,
  listWorkspaceServices,
  removeWorkspaceService,
  updateWorkspaceService,
} from "../src/workspace-service-store.js";
import { resetTestRoot } from "./helpers.js";

test("Workspace service store persists and lists session-scoped service records", () => {
  resetTestRoot();
  const record = createWorkspaceService({
    service_id: "svc_store_1",
    session_id: "session-a",
    workspace_id: "default",
    workspace_binding_id: "wsbind_store",
    container_name: "my-mate-service-store-a",
    command: "node",
    args: ["server.js"],
    cwd: "/workspace",
    env: { PORT: "3000" },
    host_port: 43100,
    container_port: 3000,
    allowed_origin: "http://127.0.0.1:43100",
    preview_session_id: "preview_store_1",
  });
  assert.equal(record.status, "starting");
  assert.ok(record.created_at);
  assert.equal(record.stopped_at, null);

  assert.equal(getWorkspaceService("svc_store_1")?.container_name, "my-mate-service-store-a");
  assert.equal(getWorkspaceService("svc_store_missing"), null);

  createWorkspaceService({
    service_id: "svc_store_2",
    session_id: "session-b",
    workspace_id: "default",
    workspace_binding_id: "wsbind_store",
    container_name: "my-mate-service-store-b",
    command: "npm",
    args: ["start"],
    cwd: "/workspace",
    env: {},
    host_port: 43101,
    container_port: 3001,
    allowed_origin: "http://127.0.0.1:43101",
    preview_session_id: null,
  });

  assert.equal(listWorkspaceServices("session-a").length, 1);
  assert.equal(listWorkspaceServices("session-a")[0].service_id, "svc_store_1");
  assert.equal(listAllWorkspaceServices().length, 2);

  const updated = updateWorkspaceService("svc_store_1", { status: "running" });
  assert.equal(updated?.status, "running");
  assert.ok((updated?.updated_at || "") >= (record.updated_at || ""));
  assert.equal(getWorkspaceService("svc_store_1")?.status, "running");

  const stopped = updateWorkspaceService("svc_store_1", { status: "stopped", stopped_at: "2026-08-15T00:00:00.000Z" });
  assert.equal(stopped?.status, "stopped");
  assert.equal(stopped?.stopped_at, "2026-08-15T00:00:00.000Z");
  assert.equal(updateWorkspaceService("svc_store_missing", { status: "stopped" }), null);

  assert.equal(removeWorkspaceService("svc_store_1"), true);
  assert.equal(removeWorkspaceService("svc_store_1"), false);
  assert.equal(getWorkspaceService("svc_store_1"), null);
  assert.equal(listAllWorkspaceServices().length, 1);
});

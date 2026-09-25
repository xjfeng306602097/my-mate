import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RUNTIME_WORKER_IMAGE } from "../src/config.js";
import { getBrowserPreview } from "../src/browser-preview-store.js";
import { listPendingServicePreviews } from "../src/browser-preview-store.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getWorkspaceService, listAllWorkspaceServices } from "../src/workspace-service-store.js";
import {
  startWorkspaceService,
  stopWorkspaceService,
  workspaceServiceStatus,
} from "../src/workspace-service-runner.js";
import { resetTestRoot } from "./helpers.js";

interface DockerCall {
  command: string;
  args: string[];
}

function dockerMock(initialState: { Running: boolean; ExitCode?: number }) {
  const calls: DockerCall[] = [];
  const state = { ...initialState };
  const execDocker = async (_bin: string, args: string[]) => {
    const command = args[0];
    calls.push({ command, args });
    if (command === "run") return { stdout: "container-id-123", stderr: "" };
    if (command === "inspect") return { stdout: JSON.stringify(state), stderr: "" };
    if (command === "logs") return { stdout: "service stdout", stderr: "service stderr" };
    if (command === "rm") return { stdout: "", stderr: "" };
    return { stdout: "", stderr: "" };
  };
  return { execDocker, calls };
}

function fixture() {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-service-"));
  fs.writeFileSync(path.join(root, "server.js"), "// test service\n", "utf8");
  const session = createSession({ initial_message: "Start a service", created_by: "test" });
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-service-test",
    capabilityId: "capability-service-test",
    rootPath: root,
    access: "sandbox-write",
    scope: "session",
  });
  return { root, session };
}

test("workspace_start_service runs a detached loopback container and registers an origin-only preview", async () => {
  const { session } = fixture();
  const { execDocker, calls } = dockerMock({ Running: true });
  const result = await startWorkspaceService({
    session,
    idempotencyKey: "serve-docs",
    command: "node",
    args: ["server.js", "--port", "3000"],
    port: 3000,
    env: { PORT: "3000" },
    execDocker,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "running");
  assert.match(String(result.service_id), /^svc_/u);
  assert.match(String(result.preview_session_id), /^preview_[A-Za-z0-9-]+$/u);
  assert.match(String(result.url), /^http:\/\/127\.0\.0\.1:\d+$/u);

  const runCall = calls.find((call) => call.command === "run");
  assert.ok(runCall, "a detached docker run was issued");
  assert.ok(runCall.args.includes("-d"));
  assert.ok(runCall.args.includes("--network"));
  assert.equal(runCall.args[runCall.args.indexOf("--network") + 1], "bridge");
  const portIndex = runCall.args.indexOf("-p");
  assert.ok(portIndex >= 0);
  assert.match(runCall.args[portIndex + 1], /^127\.0\.0\.1:\d+:3000$/u);
  assert.equal(runCall.args[runCall.args.indexOf("--entrypoint") + 1], "node");
  assert.ok(runCall.args.includes("server.js"));
  assert.ok(runCall.args.includes(RUNTIME_WORKER_IMAGE));

  const record = getWorkspaceService(String(result.service_id));
  assert.equal(record?.status, "running");
  assert.equal(record?.session_id, session.session_id);
  assert.equal(listPendingServicePreviews("desktop-service-test").length, 1);
});

test("workspace_start_service collects logs and removes the container when it exits before ready", async () => {
  const { session } = fixture();
  const { execDocker, calls } = dockerMock({ Running: false, ExitCode: 1 });
  await assert.rejects(
    () => startWorkspaceService({
      session,
      idempotencyKey: "crash-on-start",
      command: "node",
      args: ["crash.js"],
      port: 3001,
      execDocker,
    }),
    (error: Error & { code?: string }) => error?.code === "workspace_service_start_failed",
  );
  assert.ok(calls.some((call) => call.command === "logs"), "startup failure collected container logs");
  const rmCall = calls.find((call) => call.command === "rm");
  assert.ok(rmCall, "the failed container was removed");
  assert.ok(rmCall.args.includes("--force"));
  assert.equal(listAllWorkspaceServices().length, 0);
  assert.equal(listPendingServicePreviews("desktop-service-test").length, 0);
});

test("workspace_start_service reports an unconfirmed cleanup instead of hiding it", async () => {
  const { session } = fixture();
  const execDocker = async (_bin: string, args: string[]) => {
    if (args[0] === "run") return { stdout: "container-id-123", stderr: "" };
    if (args[0] === "inspect") return { stdout: JSON.stringify({ Running: false, ExitCode: 1 }), stderr: "" };
    if (args[0] === "logs") return { stdout: "service stdout", stderr: "service stderr" };
    if (args[0] === "rm") throw Object.assign(new Error("Docker control plane unavailable"), { code: "EPIPE" });
    return { stdout: "", stderr: "" };
  };
  await assert.rejects(
    () => startWorkspaceService({
      session,
      idempotencyKey: "crash-cleanup-failure",
      command: "node",
      args: ["crash.js"],
      port: 3006,
      execDocker,
    }),
    (error: Error & { code?: string }) => error?.code === "workspace_service_cleanup_failed",
  );
  assert.equal(listAllWorkspaceServices().length, 0);
  assert.equal(listPendingServicePreviews("desktop-service-test").length, 0);
});

test("workspace_stop_service removes the container and closes its preview", async () => {
  const { session } = fixture();
  const start = await startWorkspaceService({
    session,
    idempotencyKey: "stop-me",
    command: "node",
    args: ["server.js"],
    port: 3002,
    execDocker: dockerMock({ Running: true }).execDocker,
  });
  const serviceId = String(start.service_id);
  const record = getWorkspaceService(serviceId);
  assert.ok(record);

  const stopMock = dockerMock({ Running: true });
  const stopped = await stopWorkspaceService({ session, serviceId, execDocker: stopMock.execDocker });
  assert.equal(stopped.status, "stopped");
  assert.ok(stopMock.calls.some((call) => call.command === "rm" && call.args.includes(record.container_name)));
  assert.equal(getWorkspaceService(serviceId)?.status, "stopped");
  assert.equal(getBrowserPreview(record.session_id, String(record.preview_session_id))?.status, "closed");
});

test("workspace_stop_service leaves a recoverable error when Docker cleanup fails", async () => {
  const { session } = fixture();
  const start = await startWorkspaceService({
    session,
    idempotencyKey: "stop-cleanup-failure",
    command: "node",
    args: ["server.js"],
    port: 3005,
    execDocker: dockerMock({ Running: true }).execDocker,
  });
  const serviceId = String(start.service_id);
  const record = getWorkspaceService(serviceId);
  assert.ok(record);
  const removeFails = async (_bin: string, args: string[]) => {
    if (args[0] === "rm") throw Object.assign(new Error("Docker control plane unavailable"), { code: "EPIPE" });
    return { stdout: JSON.stringify({ Running: true }), stderr: "" };
  };

  await assert.rejects(
    () => stopWorkspaceService({ session, serviceId, execDocker: removeFails }),
    (error: Error & { code?: string }) => error?.code === "workspace_service_cleanup_failed",
  );
  assert.equal(getWorkspaceService(serviceId)?.status, "error");
  assert.notEqual(getBrowserPreview(record.session_id, String(record.preview_session_id))?.status, "closed");
});

test("workspace_service_status reports liveness and marks a vanished container crashed", async () => {
  const { session } = fixture();
  const start = await startWorkspaceService({
    session,
    idempotencyKey: "status-me",
    command: "node",
    args: ["server.js"],
    port: 3003,
    execDocker: dockerMock({ Running: true }).execDocker,
  });
  const serviceId = String(start.service_id);

  const live = await workspaceServiceStatus({
    session,
    execDocker: dockerMock({ Running: true }).execDocker,
  }) as { services: Array<{ status: string }> };
  assert.equal(live.services.length, 1);
  assert.equal(live.services[0].status, "running");

  const inspectMissing = async (_bin: string, args: string[]) => {
    if (args[0] === "inspect") throw new Error("no such container");
    return { stdout: "", stderr: "" };
  };
  const crashed = await workspaceServiceStatus({ session, execDocker: inspectMissing }) as {
    services: Array<{ status: string }>;
  };
  assert.equal(crashed.services[0].status, "crashed");
  assert.equal(getWorkspaceService(serviceId)?.status, "crashed");
});

test("service stop and status reject foreign-session service ids", async () => {
  const { session } = fixture();
  const start = await startWorkspaceService({
    session,
    idempotencyKey: "owned-service",
    command: "node",
    args: ["server.js"],
    port: 3004,
    execDocker: dockerMock({ Running: true }).execDocker,
  });
  const serviceId = String(start.service_id);

  const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-service-foreign-"));
  fs.writeFileSync(path.join(foreignRoot, "server.js"), "// foreign\n", "utf8");
  const foreign = createSession({ initial_message: "Foreign", created_by: "test" });
  registerWorkspaceBinding({
    workspaceId: foreign.workspace_id || "default",
    sessionId: foreign.session_id,
    desktopInstanceId: "desktop-service-test",
    capabilityId: "capability-service-foreign",
    rootPath: foreignRoot,
    access: "sandbox-write",
    scope: "session",
  });

  await assert.rejects(
    () => stopWorkspaceService({ session: foreign, serviceId, execDocker: dockerMock({ Running: true }).execDocker }),
    (error: Error & { code?: string }) => error?.code === "workspace_service_not_authorized",
  );

  const foreignStatus = await workspaceServiceStatus({ session: foreign, serviceId }) as {
    services: Array<{ service_id: string }>;
  };
  assert.equal(foreignStatus.services.length, 0);

  // The owning session still stops the service cleanly.
  const stopped = await stopWorkspaceService({ session, serviceId, execDocker: dockerMock({ Running: true }).execDocker });
  assert.equal(stopped.status, "stopped");
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { afterEach } from "node:test";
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
  reconcileWorkspaceServiceNetworks,
} from "../src/workspace-service-runner.js";
import { resetTestRoot } from "./helpers.js";

interface DockerCall {
  command: string;
  args: string[];
}

const serviceServers = new Set<http.Server>();
afterEach(async () => {
  await Promise.all([...serviceServers].map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
  serviceServers.clear();
});

function dockerMock(initialState: { Running: boolean; ExitCode?: number }, options: { readyOnInspect?: number; exitOnInspect?: number } = {}) {
  const calls: DockerCall[] = [];
  const state = { ...initialState };
  let hostPort = 0;
  let inspections = 0;
  let server: http.Server | undefined;
  const execDocker = async (_bin: string, args: string[]) => {
    const command = args[0];
    calls.push({ command, args });
    if (command === "run") {
      if (args.includes("-p")) hostPort = Number(args[args.indexOf("-p") + 1].split(":")[1]);
      return { stdout: "container-id-123", stderr: "" };
    }
    if (command === "inspect") {
      inspections += 1;
      if (options.exitOnInspect && inspections >= options.exitOnInspect) state.Running = false;
      if (hostPort && state.Running && !server && inspections >= (options.readyOnInspect || 1)) {
        server = http.createServer((_request, response) => response.end("ready"));
        serviceServers.add(server);
        await new Promise<void>((resolve) => server!.listen(hostPort, "127.0.0.1", resolve));
      }
      return { stdout: JSON.stringify(state), stderr: "" };
    }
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

test("restricted Service shares a confirmed namespace, publishes only on the keeper, and releases both on stop", async () => {
  const { session } = fixture(); const { execDocker, calls } = dockerMock({ Running: true });
  const oldProfile = process.env.MY_MATE_EXECUTION_PROFILE, oldAllowlist = process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST;
  process.env.MY_MATE_EXECUTION_PROFILE = "restricted"; process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST = "203.0.113.10:443";
  try {
    const result = await startWorkspaceService({ session, idempotencyKey: "restricted", command: "node", args: ["server.js"], port: 3000, execDocker });
    const launches = calls.filter(call => call.command === "run");
    assert.equal(launches.length, 2);
    const keeper = launches[0]!.args[launches[0]!.args.indexOf("--name") + 1]!;
    assert.ok(launches[0]!.args.includes("-p")); assert.ok(!launches[1]!.args.includes("-p"));
    assert.ok(launches[1]!.args.includes(`container:${keeper}`));
    assert.ok(!launches[1]!.args.includes("NET_ADMIN")); assert.ok(launches[1]!.args.includes("--read-only"));
    assert.equal(getWorkspaceService(String(result.service_id))?.network_keeper, keeper);
    reconcileWorkspaceServiceNetworks([keeper]);
    assert.equal(getWorkspaceService(String(result.service_id))?.status, "crashed");
    assert.equal(getBrowserPreview(session.session_id, String(result.preview_session_id))?.status, "closed");
    await stopWorkspaceService({ session, serviceId: String(result.service_id), execDocker });
    assert.ok(calls.some(call => call.command === "rm" && call.args.at(-1) === keeper));
  } finally {
    if (oldProfile === undefined) delete process.env.MY_MATE_EXECUTION_PROFILE; else process.env.MY_MATE_EXECUTION_PROFILE = oldProfile;
    if (oldAllowlist === undefined) delete process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST; else process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST = oldAllowlist;
  }
});

test("workspace_start_service runs a detached loopback container and registers an origin-only preview", async () => {
  const { session } = fixture();
  const { execDocker, calls } = dockerMock({ Running: true });
  const result = await startWorkspaceService({
    session,
    idempotencyKey: "serve-docs",
    command: "node",
    args: ["server.js", "--port", "3000"],
    port: 3000,
    env: { PORT: "3000", npm_config_include: "dev" },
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
  assert.ok(runCall.args.includes("npm_config_include=dev"));

  const record = getWorkspaceService(String(result.service_id));
  assert.equal(record?.status, "running");
  assert.equal(record?.session_id, session.session_id);
  assert.equal(listPendingServicePreviews("desktop-service-test").length, 1);
});

test("workspace_start_service waits for HTTP on the published port and accepts container-absolute cwd", async () => {
  const { session } = fixture();
  const { execDocker, calls } = dockerMock({ Running: true }, { readyOnInspect: 2 });
  const result = await startWorkspaceService({
    session, idempotencyKey: "delayed-http", command: "node", port: 3000, cwd: "/workspace/frontend", execDocker,
  });
  assert.equal(calls.filter((call) => call.command === "inspect").length, 2);
  const runArgs = calls.find((call) => call.command === "run")!.args;
  assert.equal(runArgs[runArgs.indexOf("--workdir") + 1], "/workspace/frontend");
  assert.equal((await fetch(String(result.url))).status, 200);
});

test("service readiness releases the response without waiting for body cancellation", async () => {
  const { session } = fixture();
  const { execDocker } = dockerMock({ Running: true });
  const originalFetch = globalThis.fetch;
  let requestSignal: AbortSignal | null | undefined;
  let releaseBody!: () => void;
  const bodyCancellation = new Promise<void>((resolve) => { releaseBody = resolve; });
  globalThis.fetch = async (_url, init) => {
    requestSignal = init?.signal;
    return new Response(new ReadableStream({ cancel: () => bodyCancellation }));
  };
  const operation = startWorkspaceService({ session, idempotencyKey: "stalled-response-body", command: "node", port: 3000, execDocker });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Readiness waited for response body cancellation.")), 1_500); }),
    ]);
    assert.equal(result.status, "running");
    assert.equal(requestSignal?.aborted, true, "the readiness request must release its response body");
  } finally {
    clearTimeout(timer);
    releaseBody();
    globalThis.fetch = originalFetch;
    await operation.catch(() => {});
  }
});

test("a process that exits after Running cannot publish or replace a Preview", async () => {
  const { session } = fixture();
  const previous = await startWorkspaceService({
    session, idempotencyKey: "previous", command: "node", port: 3000, cwd: "/workspace",
    execDocker: dockerMock({ Running: true }).execDocker,
  });
  const failing = dockerMock({ Running: true, ExitCode: 1 }, { readyOnInspect: 3, exitOnInspect: 2 });
  await assert.rejects(startWorkspaceService({
    session, idempotencyKey: "running-then-crash", command: "node", port: 3001, execDocker: failing.execDocker,
  }), (error: Error & { code?: string }) => error.code === "workspace_service_start_failed");
  assert.equal(listAllWorkspaceServices().length, 1);
  assert.equal(getBrowserPreview(session.session_id, String(previous.preview_session_id))?.status, "ready");
  assert.ok(failing.calls.some((call) => call.command === "rm"));
});

test("workspace_start_service rejects cwd outside the workspace before dispatch", async () => {
  const { session } = fixture();
  const { execDocker, calls } = dockerMock({ Running: true });
  for (const cwd of ["../outside", "/workspace/../outside", "/etc"]) {
    await assert.rejects(startWorkspaceService({
      session, idempotencyKey: "invalid-cwd", command: "node", port: 3000, cwd, execDocker,
    }), /cwd must stay inside/u);
  }
  assert.equal(calls.length, 0);
});

test("workspace_start_service rejects invalid environment names before dispatch", async () => {
  const { session } = fixture();
  const { execDocker, calls } = dockerMock({ Running: true });
  await assert.rejects(startWorkspaceService({
    session, idempotencyKey: "invalid-env", command: "node", port: 3000, env: { "BAD-NAME": "no" }, execDocker,
  }), /Service environment contains an invalid entry/u);
  assert.equal(calls.length, 0);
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
  assert.equal(getBrowserPreview(session.session_id, String(start.preview_session_id))?.status, "closed");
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

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
  EXECUTION_UNRESTRICTED_EGRESS_REASON,
  RUNTIME_DOCKER_BIN,
  RUNTIME_WORKER_IMAGE,
} from "./config.js";
import {
  ensureConversationCodingTransactionAsync,
  conversationWorkspaceSessionId,
} from "./conversation-coding-workspace.js";
import { closeBrowserPreview, registerServicePreview } from "./browser-preview-store.js";
import type { SessionRecord, WorkspaceServiceRecord } from "./types.js";
import {
  createWorkspaceService,
  listAllWorkspaceServices,
  getWorkspaceService,
  listWorkspaceServices,
  updateWorkspaceService,
} from "./workspace-service-store.js";
import { generateWorkspaceServiceId } from "./utils.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { forceRemoveDockerContainer } from "./docker-container-lifecycle.js";
import { buildExecutionPermissionContract, dockerExecutionSecurityArgs } from "./execution-permission-contract.js";
import { prepareExecutionNetwork, releaseExecutionNetwork } from "./execution-network.js";
import { dockerSandboxCommand } from "./execution-native-sandbox.js";

const execFileAsync = promisify(execFile);
type DockerExec = (executable: string, args: string[], options: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;

const SERVICE_START_POLL_INTERVAL_MS = 500;
const SERVICE_START_TIMEOUT_MS = 45_000;
const DOCKER_CONTROL_TIMEOUT_MS = 15_000;
const MAX_SERVICE_ENV_ENTRIES = 32;

interface DockerContainerState {
  Running?: boolean;
  ExitCode?: number;
  OOMKilled?: boolean;
  Error?: string;
}

function serviceError(message: string, detail: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), detail);
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(serviceError("No loopback port could be reserved.", { code: "workspace_service_port_unavailable" }))));
    });
  });
}

function boundedCommand(command: string): string {
  if (!/^[A-Za-z0-9._+-]{1,80}$/u.test(command)) {
    throw serviceError("Command must be one executable name without shell syntax.", { code: "invalid_arguments" });
  }
  return command;
}

function normalizedEnv(env: Record<string, string> | undefined): Record<string, string> {
  const entries = Object.entries(env || {});
  if (entries.length > MAX_SERVICE_ENV_ENTRIES) {
    throw serviceError(`A service is limited to ${MAX_SERVICE_ENV_ENTRIES} environment entries.`, { code: "invalid_arguments" });
  }
  const normalized: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(name) || value.length > 4_000) {
      throw serviceError("Service environment contains an invalid entry.", { code: "invalid_arguments" });
    }
    normalized[name] = value;
  }
  return normalized;
}

function serviceWorkingDirectory(value = "."): string {
  const relative = value.replace(/\\/gu, "/").replace(/^\/workspace(?:\/|$)/u, "");
  const cwd = path.posix.resolve("/workspace", relative);
  if (cwd !== "/workspace" && !cwd.startsWith("/workspace/")) {
    throw serviceError("Service cwd must stay inside /workspace.", { code: "invalid_arguments" });
  }
  return cwd;
}

async function serviceResponds(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "manual" });
    return response.status < 500;
  } catch {
    return false;
  } finally {
    // Headers establish readiness. Abort also disposes streaming bodies without
    // waiting indefinitely for the response stream's cancellation promise.
    controller.abort();
    clearTimeout(timer);
  }
}

async function inspectContainerState(execDocker: DockerExec, containerName: string): Promise<DockerContainerState | null> {
  try {
    const inspected = await execDocker(
      RUNTIME_DOCKER_BIN,
      ["inspect", "--format", "{{json .State}}", containerName],
      { timeout: DOCKER_CONTROL_TIMEOUT_MS },
    );
    return JSON.parse(inspected.stdout.trim()) as DockerContainerState;
  } catch {
    return null;
  }
}

export interface StartWorkspaceServiceInput {
  session: SessionRecord;
  idempotencyKey: string;
  command: string;
  args?: string[];
  cwd?: string;
  port: number;
  env?: Record<string, string>;
  execDocker?: DockerExec;
}

export async function startWorkspaceService(input: StartWorkspaceServiceInput): Promise<Record<string, unknown>> {
  const key = input.idempotencyKey.trim();
  if (!key || key.length > 160) throw serviceError("A bounded idempotency_key is required.", { code: "invalid_arguments" });
  const command = boundedCommand(input.command);
  const args = Array.isArray(input.args) ? input.args.map(String) : [];
  if (args.length > 200 || args.some((value) => value.length > 8_000)) {
    throw serviceError("Command arguments exceed the bounded schema.", { code: "invalid_arguments" });
  }
  const containerPort = Number(input.port);
  if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65_535) {
    throw serviceError("Service port must be an integer between 1 and 65535.", { code: "invalid_arguments" });
  }
  const env = normalizedEnv(input.env);
  const cwd = serviceWorkingDirectory(input.cwd);
  const execDocker = input.execDocker || execFileAsync as DockerExec;
  const ownerSessionId = conversationWorkspaceSessionId(input.session);
  const transaction = await ensureConversationCodingTransactionAsync(input.session);
  const binding = getActiveSessionWorkspaceBinding(ownerSessionId);
  if (!binding || binding.status !== "active" || binding.access !== "sandbox-write") {
    throw serviceError("A sandboxed Workspace binding is required to start a service.", { code: "workspace_write_not_authorized" });
  }

  const hostPort = await reserveLoopbackPort();
  const serviceId = generateWorkspaceServiceId();
  const containerName = `my-mate-service-${randomUUID()}`;
  const allowedOrigin = `http://127.0.0.1:${hostPort}`;
  const dependencyCache = path.join(path.dirname(transaction.sandbox_root), "dependency-cache", "npm");
  fs.mkdirSync(dependencyCache, { recursive: true });
  const network = await prepareExecutionNetwork({ network: "public", publish: { host: hostPort, container: containerPort }, execute: execDocker });
  let launchAttempted = false;
  try {
    const launch = dockerSandboxCommand(command, args);
    const contract = buildExecutionPermissionContract({
      ...network.permission,
      production: process.env.NODE_ENV === "production",
      allowUnrestrictedEgress: EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
      unrestrictedReason: EXECUTION_UNRESTRICTED_EGRESS_REASON,
      workspaceAccess: "scoped_write",
      nativeSandbox: launch.policy,
      temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
      cacheWritable: true,
      resources: { memory: "2g", cpus: "2", pids: "512" },
    });

    const dockerArgs = [
      "run",
      "-d",
      "--name",
      containerName,
      "--label",
      "my-mate.runtime=workspace-service",
      ...network.publicationArgs,
      ...dockerExecutionSecurityArgs(contract),
      ...network.dockerArgs,
      "--workdir",
      cwd,
      "--mount",
      `type=bind,source=${transaction.sandbox_root},target=/workspace`,
      "--mount",
      `type=bind,source=${dependencyCache},target=/root/.npm`,
    ];
    for (const [name, value] of Object.entries(env)) {
      dockerArgs.push("--env", `${name}=${value}`);
    }
    dockerArgs.push("--entrypoint", launch.entrypoint, RUNTIME_WORKER_IMAGE, ...launch.args);

    launchAttempted = true;
    await execDocker(RUNTIME_DOCKER_BIN, dockerArgs, { timeout: DOCKER_CONTROL_TIMEOUT_MS });

    // Docker Running only means the process exists. Require a response through
    // the published port before replacing a working Preview or reporting success.
    const deadline = Date.now() + SERVICE_START_TIMEOUT_MS;
    let running = false;
    let lastState: DockerContainerState | null = null;
    while (Date.now() < deadline) {
      lastState = await inspectContainerState(execDocker, containerName);
      if (lastState?.Running === true && await serviceResponds(allowedOrigin)) {
        running = true;
        break;
      }
      if (lastState && lastState.Running === false) break;
      await new Promise((resolve) => setTimeout(resolve, SERVICE_START_POLL_INTERVAL_MS));
    }
    if (!running) {
      let logs = { stdout: "", stderr: "" };
      try {
        logs = await execDocker(RUNTIME_DOCKER_BIN, ["logs", containerName], { timeout: DOCKER_CONTROL_TIMEOUT_MS });
      } catch {
        // Preserve the startup classification even when log collection fails.
      }
      try {
        await forceRemoveDockerContainer(execDocker, RUNTIME_DOCKER_BIN, containerName, { timeout: DOCKER_CONTROL_TIMEOUT_MS });
      } catch (cleanupError) {
        throw serviceError("The Workspace service failed to start and Docker could not confirm container cleanup.", {
          code: "workspace_service_cleanup_failed",
          stdout: logs.stdout.slice(-8_000),
          stderr: logs.stderr.slice(-8_000),
          cleanup_error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      throw serviceError(
        lastState?.OOMKilled ? "The Workspace service exceeded its container memory limit while starting."
          : lastState?.Running ? `The Workspace service did not respond at ${allowedOrigin}. Listen on 0.0.0.0:${containerPort} inside the container.`
            : "The Workspace service exited before becoming ready.",
        { code: "workspace_service_start_failed", stdout: logs.stdout.slice(-8_000), stderr: logs.stderr.slice(-8_000) },
      );
    }

    const preview = registerServicePreview({
      workspaceId: input.session.workspace_id || "default",
      sessionId: ownerSessionId,
      allowedOrigin,
      workspaceBindingId: binding.binding_id,
      rootFingerprint: binding.root_fingerprint,
      capabilityDigest: binding.capability_digest,
      desktopInstanceId: binding.desktop_instance_id,
    });

    createWorkspaceService({
      service_id: serviceId,
      session_id: ownerSessionId,
      workspace_id: input.session.workspace_id || "default",
      workspace_binding_id: binding.binding_id,
      container_name: containerName,
      network_keeper: network.keeper,
      command,
      args,
      cwd,
      env,
      host_port: hostPort,
      container_port: containerPort,
      allowed_origin: allowedOrigin,
      preview_session_id: preview.preview_session_id,
      status: "running",
    });

    return {
      ok: true,
      service_id: serviceId,
      container_name: containerName,
      preview_session_id: preview.preview_session_id,
      url: allowedOrigin,
      host_port: hostPort,
      container_port: containerPort,
      status: "running",
      effective_execution_contract: contract,
    };
  } catch (cause) {
    try {
      if (launchAttempted) await forceRemoveDockerContainer(execDocker, RUNTIME_DOCKER_BIN, containerName, { timeout: DOCKER_CONTROL_TIMEOUT_MS });
      await network.cleanup();
    } catch (cleanupError) { throw Object.assign(new AggregateError([cause, cleanupError], "Workspace service startup cleanup failed."), { code: "workspace_service_cleanup_failed" }); }
    throw cause;
  }

}

export interface StopWorkspaceServiceInput {
  session: SessionRecord;
  serviceId: string;
  execDocker?: DockerExec;
}

export function reconcileWorkspaceServiceNetworks(removedKeepers: string[]): void {
  for (const service of listAllWorkspaceServices()) {
    if (!service.network_keeper || !removedKeepers.includes(service.network_keeper)) continue;
    updateWorkspaceService(service.service_id, { status: "crashed", stopped_at: new Date().toISOString() });
    if (service.preview_session_id) closeBrowserPreview(service.session_id, service.preview_session_id, "service_interrupted");
  }
}

export async function stopWorkspaceService(input: StopWorkspaceServiceInput): Promise<Record<string, unknown>> {
  const record = getWorkspaceService(input.serviceId);
  if (!record) throw serviceError("Workspace service not found.", { code: "workspace_service_not_found" });
  if (record.session_id !== conversationWorkspaceSessionId(input.session)) {
    throw serviceError("The Workspace service does not belong to this session.", { code: "workspace_service_not_authorized" });
  }
  const execDocker = input.execDocker || execFileAsync as DockerExec;
  try {
    await forceRemoveDockerContainer(execDocker, RUNTIME_DOCKER_BIN, record.container_name, { timeout: DOCKER_CONTROL_TIMEOUT_MS });
    await releaseExecutionNetwork(record.network_keeper, execDocker);
  } catch (cleanupError) {
    updateWorkspaceService(record.service_id, { status: "error" });
    throw serviceError("Docker could not confirm Workspace service cleanup.", {
      code: "workspace_service_cleanup_failed",
      cleanup_error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    });
  }
  if (record.preview_session_id) {
    closeBrowserPreview(record.session_id, record.preview_session_id, "service_stopped");
  }
  const stopped = updateWorkspaceService(record.service_id, {
    status: "stopped",
    stopped_at: new Date().toISOString(),
  });
  return {
    ok: true,
    service_id: record.service_id,
    status: stopped?.status || "stopped",
  };
}

export interface WorkspaceServiceStatusInput {
  session: SessionRecord;
  serviceId?: string;
  execDocker?: DockerExec;
}

export async function workspaceServiceStatus(input: WorkspaceServiceStatusInput): Promise<Record<string, unknown>> {
  const execDocker = input.execDocker || execFileAsync as DockerExec;
  const ownerSessionId = conversationWorkspaceSessionId(input.session);
  const records = input.serviceId
    ? [getWorkspaceService(input.serviceId)]
        .filter((record): record is WorkspaceServiceRecord => Boolean(record))
        .filter((record) => record.session_id === ownerSessionId)
    : listWorkspaceServices(ownerSessionId);

  const services = await Promise.all(records.map(async (record) => {
    let status = record.status;
    if (["starting", "running"].includes(status)) {
      const state = await inspectContainerState(execDocker, record.container_name);
      if (state === null || state.Running === false) {
        status = "crashed";
        try { await releaseExecutionNetwork(record.network_keeper, execDocker); } catch { status = "error"; }
        updateWorkspaceService(record.service_id, { status, stopped_at: new Date().toISOString() });
        if (record.preview_session_id) closeBrowserPreview(record.session_id, record.preview_session_id, "service_crashed");
      }
    }
    return {
      service_id: record.service_id,
      status,
      url: record.allowed_origin,
      preview_session_id: record.preview_session_id,
      host_port: record.host_port,
      container_port: record.container_port,
      command: record.command,
      created_at: record.created_at,
      stopped_at: record.stopped_at,
    };
  }));

  return { ok: true, services };
}

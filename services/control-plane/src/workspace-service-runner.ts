import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import net from "node:net";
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
  getWorkspaceService,
  listWorkspaceServices,
  updateWorkspaceService,
} from "./workspace-service-store.js";
import { generateWorkspaceServiceId } from "./utils.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { forceRemoveDockerContainer } from "./docker-container-lifecycle.js";
import { buildExecutionPermissionContract } from "./execution-permission-contract.js";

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
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/u.test(name) || value.length > 4_000) {
      throw serviceError("Service environment contains an invalid entry.", { code: "invalid_arguments" });
    }
    normalized[name] = value;
  }
  return normalized;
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
  const execDocker = input.execDocker || execFileAsync as DockerExec;
  const contract = buildExecutionPermissionContract({
    network: "public",
    production: process.env.NODE_ENV === "production",
    allowUnrestrictedEgress: EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
    unrestrictedReason: EXECUTION_UNRESTRICTED_EGRESS_REASON,
    workspaceAccess: "scoped_write",
    temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
    cacheWritable: true,
    resources: { memory: "2g", cpus: "2", pids: "512" },
  });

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
  const cwd = !input.cwd || input.cwd === "." ? "/workspace" : `/workspace/${input.cwd.replace(/^\/+|\/+$/gu, "")}`;
  const dependencyCache = path.join(path.dirname(transaction.sandbox_root), "dependency-cache", "npm");
  const dockerArgs = [
    "run",
    "-d",
    "--name",
    containerName,
    "--label",
    "my-mate.runtime=workspace-service",
    "-p",
    `127.0.0.1:${hostPort}:${containerPort}`,
    "--network",
    contract.network.dockerNetwork,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--memory",
    "2g",
    "--cpus",
    "2",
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
  dockerArgs.push("--entrypoint", command, RUNTIME_WORKER_IMAGE, ...args);

  await execDocker(RUNTIME_DOCKER_BIN, dockerArgs, { timeout: DOCKER_CONTROL_TIMEOUT_MS });

  // Wait until the container is Running, or classify an early exit.
  const deadline = Date.now() + SERVICE_START_TIMEOUT_MS;
  let running = false;
  let lastState: DockerContainerState | null = null;
  while (Date.now() < deadline) {
    lastState = await inspectContainerState(execDocker, containerName);
    if (lastState?.Running === true) {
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
      lastState?.OOMKilled ? "The Workspace service exceeded its container memory limit while starting." : "The Workspace service exited before becoming ready.",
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
  };
}

export interface StopWorkspaceServiceInput {
  session: SessionRecord;
  serviceId: string;
  execDocker?: DockerExec;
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
        updateWorkspaceService(record.service_id, { status, stopped_at: new Date().toISOString() });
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

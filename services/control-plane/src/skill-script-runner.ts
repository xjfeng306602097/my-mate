import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
  EXECUTION_UNRESTRICTED_EGRESS_REASON,
  RUNTIME_WORKER_IMAGE,
} from "./config.js";
import { runDockerContainer, type DockerExec } from "./docker-container-lifecycle.js";
import { boundedExecutionOutput, captureDockerOutput } from "./execution-output.js";
import { dockerSandboxCommand } from "./execution-native-sandbox.js";
import { prepareExecutionNetwork, type PreparedExecutionNetwork } from "./execution-network.js";
import { buildExecutionPermissionContract, dockerExecutionSecurityArgs } from "./execution-permission-contract.js";
import { CapabilityToolError } from "./capability-registry.js";
import { hasCapabilityGrant } from "./capability-grant-store.js";
import { getSkillHost } from "./skill-host.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import {
  commandWorkspaceChanges,
  conversationWorkspaceRoot,
  ensureConversationCodingTransactionAsync,
  mergeScopedCommandChanges,
  prepareScopedCommandWorkspace,
} from "./conversation-coding-workspace.js";
import type { SessionRecord } from "./types.js";
import {
  normalizeWorkspacePathScope,
  workspacePathAllowed,
  type WorkspacePathScope,
} from "./workspace-scope-policy.js";

const execFileAsync = promisify(execFile);

function containerEntrypoint(runtime: "node" | "python" | "shell"): string {
  return runtime === "python" ? "python3" : runtime === "shell" ? "/bin/sh" : "node";
}

export async function runSkillScript(input: {
  session: SessionRecord;
  skillId: string;
  scriptId: string;
  arguments: Record<string, unknown>;
  idempotencyKey: string;
  workspaceScopes?: WorkspacePathScope[];
  signal?: AbortSignal;
}, dependencies: { execDocker?: DockerExec } = {}): Promise<Record<string, unknown>> {
  const idempotencyKey = input.idempotencyKey.trim();
  if (!idempotencyKey || idempotencyKey.length > 160) {
    throw new CapabilityToolError("idempotency_key_required", "Skill scripts require a bounded stable idempotency key.");
  }
  const workspaceId = input.session.workspace_id || "default";
  const resolved = getSkillHost().resolveActiveScript(workspaceId, input.session.session_id, input.skillId, input.scriptId);
  if (resolved.status.source !== "bundled" && !hasCapabilityGrant({
    workspace_id: workspaceId, subject_kind: "skill", subject_id: input.skillId,
    version: resolved.status.version, digest: resolved.packageDigest,
  }, resolved.status.permission_scopes)) {
    throw new CapabilityToolError("capability_permission_denied", `Skill ${input.skillId} requires an active reviewed permission grant.`);
  }
  const binding = getActiveSessionWorkspaceBinding(input.session.session_id);
  if (!binding || binding.status !== "active") {
    throw new CapabilityToolError("skill_script_workspace_unavailable", "The active Session has no authorized Task Workspace.");
  }
  if (resolved.script.workspace_access === "write" && binding.access !== "sandbox-write") {
    throw new CapabilityToolError("skill_script_workspace_write_not_authorized", "The Task Workspace is not authorized for sandboxed writes.");
  }
  const scopes = input.workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  const inputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-skill-input-"));
  const inputPath = path.join(inputRoot, "input.json");
  fs.writeFileSync(inputPath, JSON.stringify(input.arguments), { encoding: "utf-8", mode: 0o600 });
  const mountMode = resolved.script.workspace_access === "write" ? "" : ",readonly";
  const sourceWorkspaceRoot = resolved.script.workspace_access === "write"
    ? (await ensureConversationCodingTransactionAsync(input.session)).sandbox_root
    : conversationWorkspaceRoot(input.session.session_id, binding);
  const scopedWorkspace = prepareScopedCommandWorkspace(
    sourceWorkspaceRoot,
    scopes,
    resolved.script.workspace_access === "write",
  );
  let network: PreparedExecutionNetwork | undefined;
  try {
    const executeDocker = dependencies.execDocker || execFileAsync as DockerExec;
    network = await prepareExecutionNetwork({ network: resolved.script.network === "public" ? "public" : "none", execute: executeDocker, signal: input.signal });
    const launch = dockerSandboxCommand(containerEntrypoint(resolved.script.runtime), [`/skill/${resolved.script.entrypoint}`]);
    const contract = buildExecutionPermissionContract({
      ...network.permission,
      production: process.env.NODE_ENV === "production",
      allowUnrestrictedEgress: EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
      unrestrictedReason: EXECUTION_UNRESTRICTED_EGRESS_REASON,
      workspaceAccess: resolved.script.workspace_access === "write" ? "scoped_write" : "readonly",
      nativeSandbox: launch.policy,
      temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=128m",
      resources: { memory: "512m", cpus: "1", pids: "128" },
    });
    const args = [
      "run", "--rm", ...dockerExecutionSecurityArgs(contract), ...network.dockerArgs,
      "--mount", `type=bind,source=${resolved.packageRoot},target=/skill,readonly`,
      "--mount", `type=bind,source=${scopedWorkspace.root},target=/workspace${mountMode}`,
      "--mount", `type=bind,source=${inputPath},target=/input.json,readonly`,
      "--env", "MY_MATE_SKILL_INPUT_FILE=/input.json",
      "--env", "MY_MATE_SKILL_WORKSPACE=/workspace",
      "--env", `MY_MATE_IDEMPOTENCY_KEY=${idempotencyKey}`,
      "--workdir", "/workspace", "--entrypoint", launch.entrypoint,
      RUNTIME_WORKER_IMAGE, ...launch.args,
    ];
    const captured = await runDockerContainer({
      executable: "docker",
      args,
      timeoutMs: resolved.script.timeout_seconds * 1000,
      namePrefix: "my-mate-skill",
      execute: executeDocker,
      signal: input.signal,
      collectLogs: dependencies.execDocker ? undefined : (name, options) => captureDockerOutput(input.session.session_id, name, options),
      options: {
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: process.env,
      },
    });
    const result = boundedExecutionOutput(input.session.session_id, captured);
    const stdout = result.stdout.trim();
    let output: unknown = stdout;
    if (!result.stdout_ref) { try { output = stdout ? JSON.parse(stdout) : {}; } catch {} }
    const changes = commandWorkspaceChanges(scopedWorkspace.root, scopedWorkspace.before);
    if (resolved.script.workspace_access === "read" && changes.length) {
      throw new CapabilityToolError(
        "skill_script_workspace_read_only",
        "The read-only Skill script modified its scoped Workspace.",
      );
    }
    const deniedChanges = changes.filter((change) => !workspacePathAllowed(change.path, "write", scopes));
    if (deniedChanges.length) {
      throw new CapabilityToolError(
        "skill_script_workspace_scope_denied",
        `The Skill script attempted changes outside the authorized Agent Workspace: ${deniedChanges.slice(0, 10).map((change) => change.path).join(", ")}.`,
      );
    }
    if (resolved.script.workspace_access === "write") {
      mergeScopedCommandChanges(scopedWorkspace.root, sourceWorkspaceRoot, changes);
    }
    return {
      ok: true,
      skill_id: input.skillId,
      script_id: input.scriptId,
      runtime: resolved.script.runtime,
      network: resolved.script.network,
      effective_execution_contract: contract,
      workspace_access: resolved.script.workspace_access,
      changed_paths: changes.map((change) => change.path),
      output: output && typeof output === "object" ? output : { text: String(output), preview: !!result.stdout_ref },
      ...(result.stdout_ref ? { stdout_ref: result.stdout_ref, read_tool: "tool_result_read" } : {}),
      ...(result.stderr_ref ? { stderr_ref: result.stderr_ref, stderr_excerpt: result.stderr, read_tool: "tool_result_read" } : {}),
      stderr_present: !!result.stderr.trim(),
    };
  } catch (error) {
    if (error instanceof CapabilityToolError) throw error;
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "skill_script_failed";
    if (code === "docker_container_cleanup_failed") {
      throw new CapabilityToolError(
        "skill_script_cleanup_failed",
        "The Skill script stopped, but Docker could not confirm container cleanup. Check the local Docker runtime before retrying.",
      );
    }
    if (code === "workspace_scope_denied") {
      throw new CapabilityToolError(
        "skill_script_workspace_scope_denied",
        "The Skill script attempted to write through a denied Workspace path.",
      );
    }
    const detail = error && typeof error === "object" ? error as Record<string, unknown> : {};
    const output = boundedExecutionOutput(input.session.session_id, {
      stdout: String(detail.stdout || ""), stderr: String(detail.stderr || ""),
      ...(detail.stdout_ref ? { stdout_ref: detail.stdout_ref as import("@my-mate/execution-runtime/process-output").OutputReference } : {}),
      ...(detail.stderr_ref ? { stderr_ref: detail.stderr_ref as import("@my-mate/execution-runtime/process-output").OutputReference } : {}),
    });
    if (output.stdout_ref || output.stderr_ref) return {
      ok: false, error_code: "skill_script_execution_failed", error: "The sandboxed Skill script failed; stored output requires an authorized stream read.",
      skill_id: input.skillId, script_id: input.scriptId,
      ...(output.stdout_ref ? { stdout_ref: output.stdout_ref } : {}),
      ...(output.stderr_ref ? { stderr_ref: output.stderr_ref } : {}), read_tool: "tool_result_read",
    };
    throw new CapabilityToolError(
      code === "ENOENT" ? "skill_script_docker_unavailable" : "skill_script_execution_failed",
      code === "ENOENT"
        ? "Docker is unavailable, so the Skill script was not executed."
        : "The sandboxed Skill script failed without exposing private output.",
    );
  } finally {
    try { await network?.cleanup(); } finally {
      fs.rmSync(scopedWorkspace.root, { recursive: true, force: true });
      fs.rmSync(inputRoot, { recursive: true, force: true });
    }
  }
}

import type {
  DispatchEnvelope,
  NormalizedExecutionReport,
} from "./types.js";
import type {
  NodeHandoff as SharedNodeHandoff,
  RuntimeAgentRuntime as SharedRuntimeAgentRuntime,
  RuntimeExecutionPolicy as SharedRuntimeExecutionPolicy,
  RuntimeHarnessSpec as SharedRuntimeHarnessSpec,
  RuntimeTurnContract as SharedRuntimeTurnContract,
  RuntimeWorkerJob as SharedRuntimeWorkerJob,
  WorkerEvent as SharedWorkerEvent,
  WorkerEventKind as SharedWorkerEventKind,
  WorkerLease as SharedWorkerLease,
  WorkerProvisionSpec as SharedWorkerProvisionSpec,
  WorkerTargetKind as SharedWorkerTargetKind,
  WorkerWorkspaceSpec as SharedWorkerWorkspaceSpec,
  WorkerWorkspaceContext as SharedWorkerWorkspaceContext,
  WorkerWorkspaceContextFile as SharedWorkerWorkspaceContextFile,
} from "@my-mate/shared-types/runtime-protocol";
import { getProviderDescriptor } from "@my-mate/shared-types/provider-descriptor";
import { normalizeWorkspacePathScope } from "@my-mate/shared-types/workspace-path-scope";
import { activeLifecycleTraceCarrier } from "./lifecycle-tracing.js";

export {
  RUNTIME_PROTOCOL_VERSION,
  createRuntimeMessageBase,
  isRuntimeProtocolMessage,
  isTerminalWorkerEventKind,
  runtimeEventIdempotencyKey,
  CONVERSATION_TURN_PROTOCOL_VERSION,
  conversationTurnJobValidationError,
  conversationTurnMessageValidationError,
  isConversationTurnJob,
  isConversationTurnMessage,
  normalizeTerminalOutcome,
} from "@my-mate/shared-types/runtime-protocol";
export type {
  RuntimeWorkerToolCall,
  RuntimeWorkerToolResult,
  RuntimeWorkerToolExecutor,
  RuntimeWorkerToolBridgeManifest,
  WorkerToolRequestMessage,
  WorkerToolResultMessage,
  JobAckMessage,
  JobAckStatus,
  JobControlAckMessage,
  JobControlMessage,
  JobDispatchMessage,
  ManagerToWorkerMessage,
  ProtocolErrorMessage,
  RuntimeControlAction,
  RuntimeHumanGate,
  RuntimeSocketMessageBase,
  WorkerEvidence,
  WorkerEvidenceKind,
  WorkerEvidenceMessage,
  WorkerDurableMessageKind,
  WorkerHeartbeatMessage,
  WorkerMessageAckMessage,
  WorkerRegisterMessage,
  WorkerRegisteredMessage,
  WorkerReleaseMessage,
  WorkerToManagerMessage,
  ConversationTurnBindingSnapshot,
  ConversationTurnChannel,
  ConversationTurnCompletedMessage,
  ConversationTurnContentKind,
  ConversationTurnDispatchMessage,
  ConversationTurnDurableMessageKind,
  ConversationTurnExecutionFence,
  ConversationTurnFailedMessage,
  ConversationTurnJob,
  ConversationTurnMessage,
  ConversationTurnMessageBase,
  ConversationTurnProtocolVersion,
  ConversationTurnStartedMessage,
  ConversationTurnToolCallMessage,
  ConversationTurnToolManifest,
  ConversationTurnToolResultNeededMessage,
  ConversationTurnCheckpointMessage,
  ConversationTurnDeltaMessage,
  RedactedProviderRequest,
  TerminalOutcome,
  WaitingHumanReason,
} from "@my-mate/shared-types/runtime-protocol";

export type RuntimeAgentRuntime = SharedRuntimeAgentRuntime;
export type RuntimeExecutionPolicy = SharedRuntimeExecutionPolicy;
export type WorkerTargetKind = SharedWorkerTargetKind;
export type WorkerEventKind = SharedWorkerEventKind;
export type RuntimeHarnessSpec = SharedRuntimeHarnessSpec;
export type WorkerWorkspaceSpec = SharedWorkerWorkspaceSpec;
export type WorkerWorkspaceContext = SharedWorkerWorkspaceContext;
export type WorkerWorkspaceContextFile = SharedWorkerWorkspaceContextFile;
export type WorkerProvisionSpec = SharedWorkerProvisionSpec;
export type RuntimeWorkerJob = SharedRuntimeWorkerJob<DispatchEnvelope>;
export type RuntimeTurnContract = SharedRuntimeTurnContract;
export type WorkerLease = SharedWorkerLease;
export type NodeHandoff = SharedNodeHandoff;
export type WorkerEvent = SharedWorkerEvent<NormalizedExecutionReport>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => asNonEmptyString(item))
    .filter((item): item is string => item !== null);
}

function getNodeConfig(envelope: DispatchEnvelope): Record<string, unknown> {
  const nodeConfig = envelope.input_payload.node_config;
  return isRecord(nodeConfig) ? nodeConfig : {};
}

function inferAgentRuntime(envelope: DispatchEnvelope): RuntimeAgentRuntime {
  if (envelope.agent_binding_snapshot?.runtime_policy?.executor === "deepseek-harness") return "deepseek-harness";
  const explicit = asNonEmptyString(envelope.agent_runtime);
  if (explicit) {
    return explicit;
  }
  return asNonEmptyString(envelope.provider_connection?.agent_runtime) || "local";
}

const HIGH_RISK_TOOL_PATTERN = /(?:^|[-_.])(write|edit|patch|apply_patch|save|delete|remove|rename|move|shell|terminal|exec|command|bash|powershell|cmd|git)(?:$|[-_.])/i;

function requestedTargetKind(envelope: DispatchEnvelope): WorkerTargetKind | null {
  const nodeConfig = getNodeConfig(envelope);
  const explicitTarget = asNonEmptyString(nodeConfig.worker_target_kind);
  if (
    explicitTarget === "local" ||
    explicitTarget === "docker-worker" ||
    explicitTarget === "node-worker"
  ) {
    return explicitTarget;
  }

  return null;
}

function resolveExecutionPolicy(envelope: DispatchEnvelope): RuntimeExecutionPolicy {
  const requestedTarget = requestedTargetKind(envelope);
  const runtime = inferAgentRuntime(envelope);
  const projectLocalRepo = asNonEmptyString(envelope.input_payload.project_local_repo);
  const highRiskTools = envelope.allowed_tools.filter((tool) => HIGH_RISK_TOOL_PATTERN.test(tool));
  const hasMutableProjectAccess = !!projectLocalRepo && highRiskTools.length > 0;
  const reasons: string[] = [];

  let resolvedTarget: WorkerTargetKind;
  if (hasMutableProjectAccess) {
    resolvedTarget = "docker-worker";
    reasons.push(`Mutable project tools require sandbox execution: ${highRiskTools.join(", ")}.`);
    if (requestedTarget === "local") {
      reasons.push("The requested local target was overridden by workspace safety policy.");
    }
  } else if (projectLocalRepo) {
    resolvedTarget = "docker-worker";
    reasons.push("Live project paths are staged into a Docker sandbox even for declared read-only tools.");
  } else if (requestedTarget === "local" && runtime !== "local") {
    resolvedTarget = "docker-worker";
    reasons.push(`Runtime ${runtime} has no approved host harness and cannot use the local target.`);
  } else if (requestedTarget) {
    resolvedTarget = requestedTarget;
    reasons.push(`Using explicitly requested target ${requestedTarget}.`);
  } else {
    const configuredDefault = asNonEmptyString(
      process.env.MY_MATE_RUNTIME_DEFAULT_TARGET_KIND,
    );
    if (
      configuredDefault === "local" ||
      configuredDefault === "docker-worker" ||
      configuredDefault === "node-worker"
    ) {
      resolvedTarget = configuredDefault;
      reasons.push(`Using configured default target ${configuredDefault}.`);
    } else if (runtime === "local") {
      resolvedTarget = "local";
      reasons.push("Local deterministic runtime does not request mutable project access.");
    } else {
      resolvedTarget = "docker-worker";
      reasons.push(`Agent runtime ${runtime} defaults to an isolated Docker worker.`);
    }
  }

  return {
    risk_level: hasMutableProjectAccess ? "high" : projectLocalRepo ? "elevated" : "low",
    workspace_access: projectLocalRepo ? "sandbox-write" : "none",
    requires_change_approval: !!projectLocalRepo,
    requested_target_kind: requestedTarget,
    resolved_target_kind: resolvedTarget,
    reasons,
  };
}

function inferTargetKind(envelope: DispatchEnvelope): WorkerTargetKind {
  return resolveExecutionPolicy(envelope).resolved_target_kind;
}

function buildWorkspaceSpec(
  envelope: DispatchEnvelope,
  context?: WorkerWorkspaceContext | null,
): WorkerWorkspaceSpec {
  const projectSlug = asNonEmptyString(envelope.input_payload.project_slug);
  const projectLocalRepo = asNonEmptyString(envelope.input_payload.project_local_repo);
  const nodeConfig = getNodeConfig(envelope);
  const workspace = isRecord(nodeConfig.workspace) ? nodeConfig.workspace : {};
  const mode = asNonEmptyString(workspace.mode);
  const workspacePolicy = envelope.agent_binding_snapshot?.workspace_policy;
  const pathScope = workspacePolicy
    ? normalizeWorkspacePathScope(workspacePolicy, {
        read: workspacePolicy.read === true,
        write: workspacePolicy.write === true,
      })
    : null;

  return {
    workspace_id: envelope.workspace_id,
    mode:
      mode === "shared" || mode === "isolated" || mode === "external"
        ? mode
        : projectLocalRepo
          ? "shared"
          : "unknown",
    project_slug: projectSlug,
    project_local_repo: projectLocalRepo,
    context: context || null,
    path_scope: pathScope,
    metadata: workspace,
  };
}

const HARNESS_COMMAND_ENV_NAMES = [
  "MY_MATE_CODEX_COMMAND",
  "MY_MATE_CLAUDE_SDK_COMMAND",
  "MY_MATE_KIMI_COMMAND",
] as const;

function buildProvisionEnv(envelope: DispatchEnvelope): Record<string, string> {
  const runtime = inferAgentRuntime(envelope);
  const nodeConfig = getNodeConfig(envelope);
  const env: Record<string, string> = {
    AGENT_BACKEND: runtime,
    MY_MATE_RUN_ID: envelope.run_id,
    MY_MATE_NODE_RUN_ID: envelope.node_run_id,
    MY_MATE_WORKSPACE_ID: envelope.workspace_id,
  };
  const runtimeAgentRef = asNonEmptyString(envelope.runtime_agent_ref);
  if (runtimeAgentRef) {
    env.MY_MATE_RUNTIME_AGENT_REF = runtimeAgentRef;
  }
  // The DSH image owns its executable, profile and sandbox. Only the
  // credential of the frozen connection is injected by the provisioner.
  if (runtime === "deepseek-harness") return env;
  const connection = envelope.provider_connection;
  if (connection) {
    const model = connection.model || runtimeAgentRef;
    const descriptor = getProviderDescriptor(connection.agent_runtime);
    if (connection.base_url && descriptor?.base_url_env) env[descriptor.base_url_env] = connection.base_url;
    if (model && descriptor?.model_env) env[descriptor.model_env] = model;
  }
  const configuredEnv = isRecord(nodeConfig.worker_env)
    ? nodeConfig.worker_env
    : isRecord(nodeConfig.runtime_env)
      ? nodeConfig.runtime_env
      : {};
  for (const [key, value] of Object.entries(configuredEnv)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string") {
      env[key] = value;
    }
  }
  for (const name of HARNESS_COMMAND_ENV_NAMES) {
    if (!env[name] && process.env[name]) {
      env[name] = process.env[name] as string;
    }
  }
  return env;
}

function buildResourceLimits(
  nodeConfig: Record<string, unknown>,
): RuntimeWorkerJob["provision"]["resource_limits"] {
  const configured = isRecord(nodeConfig.resource_limits)
    ? nodeConfig.resource_limits
    : isRecord(nodeConfig.worker_resources)
      ? nodeConfig.worker_resources
      : {};
  const positiveNumber = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const cpus = positiveNumber(configured.cpus);
  const memoryMb = positiveNumber(configured.memory_mb);
  const pids = positiveNumber(configured.pids);
  if (cpus === null && memoryMb === null && pids === null) {
    return undefined;
  }
  return {
    cpus,
    memory_mb: memoryMb === null ? null : Math.floor(memoryMb),
    pids: pids === null ? null : Math.floor(pids),
  };
}

export function buildRuntimeWorkerJob(
  envelope: DispatchEnvelope,
  options?: {
    jobId?: string;
    dispatchSequence?: number;
    createdAt?: string;
    targetKind?: WorkerTargetKind;
    workspaceContext?: WorkerWorkspaceContext | null;
  },
): RuntimeWorkerJob {
  const nodeConfig = getNodeConfig(envelope);
  const executionPolicy = resolveExecutionPolicy(envelope);
  const targetOverride = options?.targetKind;
  const unsafeLocalOverride = targetOverride === "local" &&
    (executionPolicy.requires_change_approval || inferAgentRuntime(envelope) !== "local");
  const targetKind = targetOverride && !unsafeLocalOverride
    ? targetOverride
    : executionPolicy.resolved_target_kind;
  const dispatchSequence = Math.max(1, Math.floor(options?.dispatchSequence ?? 1));
  const dsh = inferAgentRuntime(envelope) === "deepseek-harness";
  if (dsh && (envelope.agent_binding_snapshot?.runtime_policy.executor !== "deepseek-harness" ||
      envelope.agent_binding_snapshot.provider_connection_id !== envelope.provider_connection?.connection_id ||
      envelope.agent_binding_snapshot.model !== envelope.provider_connection?.model)) {
    throw Object.assign(new Error("DeepSeek Harness requires the connection and model from its published Agent binding."), { code: "agent_model_route_changed" });
  }
  if (dsh && (envelope.allowed_tools.length || envelope.allowed_skills.length || !envelope.provider_connection?.model ||
      envelope.provider_connection.protocol !== "openai-compatible" || targetKind === "local" ||
      envelope.input_payload.project_local_repo || options?.workspaceContext?.files.length)) {
    throw Object.assign(new Error("DeepSeek Harness requires an isolated text task and a pinned Chat Completions model."), { code: "deepseek_harness_text_workflow_required" });
  }
  const image = dsh ? process.env.MY_MATE_DEEPSEEK_WORKER_IMAGE || "my-mate-runtime-worker:deepseek-harness" :
    asNonEmptyString(nodeConfig.worker_image) ||
    asNonEmptyString(nodeConfig.docker_image) ||
    asNonEmptyString(nodeConfig.image);

  return {
    job_id:
      options?.jobId ||
      `${envelope.run_id}:${envelope.node_run_id}:attempt-${envelope.retry_policy.attempt}:dispatch-${dispatchSequence}`,
    run_id: envelope.run_id,
    node_run_id: envelope.node_run_id,
    node_id: envelope.node_id,
    node_name: envelope.node_name,
    node_type: envelope.node_type,
    attempt: envelope.retry_policy.attempt,
    dispatch_sequence: dispatchSequence,
    envelope,
    harness: {
      agent_runtime: inferAgentRuntime(envelope),
      runtime_agent_ref: dsh ? envelope.provider_connection!.model : asNonEmptyString(envelope.runtime_agent_ref),
      harness_profile: asNonEmptyString(envelope.harness_profile),
      provider_connection: envelope.provider_connection,
      allowed_skills: [...envelope.allowed_skills],
      allowed_tools: [...envelope.allowed_tools],
    },
    provision: {
      required: targetKind === "docker-worker" || targetKind === "node-worker",
      target_kind: targetKind,
      execution_policy: {
        ...executionPolicy,
        resolved_target_kind: targetKind,
        reasons: targetOverride
          ? [
              ...executionPolicy.reasons,
              unsafeLocalOverride
                ? "An unsafe dispatcher local override was ignored."
                : `Dispatcher selected target ${targetKind}.`,
            ]
          : executionPolicy.reasons,
      },
      image,
      container_group: asNonEmptyString(nodeConfig.container_group),
      required_capabilities: asStringArray(nodeConfig.required_capabilities),
      env: buildProvisionEnv(envelope),
      workspace: buildWorkspaceSpec(envelope, options?.workspaceContext),
      resource_limits: buildResourceLimits(nodeConfig),
    },
    execution_boundary: "runtime-worker",
    turn_contract: {
      version: 1,
      stream_delta: true,
      reasoning_delta: true,
      tool_progress: true,
      checkpoint: true,
      completion_contract: true,
      desktop_capability: false,
    },
    trace_context: { ...envelope.trace_context, ...activeLifecycleTraceCarrier() },
    created_at: options?.createdAt || new Date().toISOString(),
  };
}

export function reportFromWorkerEvent(event: WorkerEvent): NormalizedExecutionReport | null {
  return "report" in event ? (event.report as NormalizedExecutionReport) : null;
}

import type { RunAction, WorkerTargetKind } from "./domain-lifecycle.js";
export type { WorkerTargetKind } from "./domain-lifecycle.js";

export const RUNTIME_PROTOCOL_VERSION = "my_mate_runtime_v1" as const;

export type RuntimeProtocolVersion = typeof RUNTIME_PROTOCOL_VERSION;

export type RuntimeAgentRuntime =
  | "local"
  | "codex"
  | "claude-sdk"
  | "deepseek-harness"
  | "kimi"
  | "glm"
  | (string & {});

export type RuntimeRiskLevel = "low" | "elevated" | "high";

/** Provider-neutral terminal outcome for a turn or worker execution.
 *
 * Providers use different vocabularies (for example `done`, `success`,
 * `interrupted`, or `cancelled`).  Keep the wire status backward compatible
 * while preserving the distinction between an incomplete turn and a failed
 * one for recovery and diagnostics.
 */
export type TerminalOutcome =
  | "completed"
  | "failed"
  | "cancelled"
  | "waiting_human"
  | "incomplete";

export function normalizeTerminalOutcome(value: unknown): TerminalOutcome | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replaceAll("-", "_");
  if (["completed", "complete", "success", "succeeded", "done", "finished", "ok"].includes(normalized)) return "completed";
  if (["failed", "failure", "error", "errored", "fault"].includes(normalized)) return "failed";
  if (["cancelled", "canceled", "interrupted", "aborted", "stopped"].includes(normalized)) return "cancelled";
  if (["waiting_human", "waiting", "blocked", "needs_approval", "needs_input"].includes(normalized)) return "waiting_human";
  if (["incomplete", "partial", "truncated", "timeout", "timed_out"].includes(normalized)) return "incomplete";
  return null;
}

export type BlockingReasonCode =
  | "approval_required"
  | "input_required"
  | "provider_configuration"
  | "workspace_authorization"
  | "budget_exhausted"
  | "completion_contract"
  | "retry_exhausted"
  | "runtime_unavailable"
  | "unknown";

/** Structured, actionable explanation for a non-terminal waiting state. */
export interface WaitingHumanReason {
  code: BlockingReasonCode;
  message: string;
  required_action: string;
  retryable: boolean;
  resume_token?: string | null;
  details?: Record<string, unknown>;
}

export interface RuntimeExecutionPolicy {
  risk_level: RuntimeRiskLevel;
  workspace_access: "none" | "snapshot-read" | "sandbox-write";
  requires_change_approval: boolean;
  requested_target_kind: WorkerTargetKind | null;
  resolved_target_kind: WorkerTargetKind;
  reasons: string[];
}

export type WorkerEventKind =
  | "worker.accepted"
  | "worker.progress"
  | "worker.waiting_human"
  | "worker.completed"
  | "worker.failed"
  | "worker.cancelled"
  | "worker.handoff"
  | "worker.provisioning_requested"
  | "worker.provisioning_completed"
  | "worker.provisioning_failed";

export type WorkerEvidenceKind =
  | "prompt"
  | "model_turn"
  | "model_text"
  | "thinking"
  | "tool_call"
  | "tool_result"
  | "handoff"
  | "artifact_ref"
  | "error"
  | "usage"
  | "log"
  | "degraded";

export interface MoneyAmount {
  currency: string;
  amount_decimal: string;
}

export interface EstimatedMoneyAmount extends MoneyAmount {
  catalog_id: string;
  catalog_version: string;
}

export interface UsageSummary {
  availability: "available" | "partial" | "unavailable";
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  duration_ms: number | null;
  turn_count: number | null;
  provider_reported_cost: MoneyAmount | null;
  estimated_cost: EstimatedMoneyAmount | null;
}

export interface WorkerEvidenceSource {
  provider: string | null;
  model: string | null;
  native_event_id: string | null;
  synthetic: boolean;
}

export interface WorkerEvidenceTrace {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  tool_call_id: string | null;
}

export interface HarnessEvidenceEvent {
  kind: WorkerEvidenceKind;
  summary: string;
  source?: Partial<WorkerEvidenceSource>;
  trace?: Partial<WorkerEvidenceTrace>;
  input_ref?: string | null;
  output_ref?: string | null;
  storage_uri?: string | null;
  inline_payload?: unknown;
  usage?: UsageSummary | null;
  redaction_status?: "not_required" | "redacted" | "blocked";
  sensitive_paths?: string[];
  created_at?: string;
}

export interface RuntimeHarnessSpec {
  agent_runtime: RuntimeAgentRuntime;
  runtime_agent_ref: string | null;
  harness_profile: string | null;
  provider_connection?: {
    max_output_tokens?: number;
    connection_id: string;
    agent_runtime: string;
    provider: string;
    protocol: "codex-appserver" | "anthropic-messages" | "openai-compatible" | "openai-responses";
    base_url: string | null;
    model: string | null;
    credential_source: "managed" | "environment";
    credential_env: string;
  } | null;
  allowed_skills: string[];
  allowed_tools: string[];
}

export interface WorkerWorkspaceContextFile {
  attachment_id: string;
  name: string;
  relative_path: string;
  mime_type: string | null;
  size_bytes: number;
  content_sha256: string;
  content: string;
}

export interface WorkerWorkspaceContext {
  schema_version: 1;
  mode: "snapshot";
  source_session_id: string;
  created_at: string;
  manifest_sha256: string;
  total_size_bytes: number;
  files: WorkerWorkspaceContextFile[];
}

export interface WorkerWorkspaceSpec {
  workspace_id: string;
  mode: "shared" | "isolated" | "external" | "unknown";
  project_slug: string | null;
  project_local_repo: string | null;
  container_path?: string | null;
  context?: WorkerWorkspaceContext | null;
  path_scope?: {
    read_globs: string[];
    write_globs: string[];
    deny_globs: string[];
  } | null;
  metadata: Record<string, unknown>;
}

export interface WorkerProvisionSpec {
  required: boolean;
  target_kind: WorkerTargetKind;
  execution_policy: RuntimeExecutionPolicy;
  image: string | null;
  container_group: string | null;
  required_capabilities: string[];
  env: Record<string, string>;
  workspace: WorkerWorkspaceSpec;
  resource_limits?: {
    cpus?: number | null;
    memory_mb?: number | null;
    pids?: number | null;
  };
}

export interface RuntimeTurnContract {
  version: 1;
  stream_delta: boolean;
  reasoning_delta: boolean;
  tool_progress: boolean;
  checkpoint: boolean;
  completion_contract: boolean;
  desktop_capability: boolean;
}

/** Versioned payload exchanged for a conversation turn at the Worker boundary. */
export const CONVERSATION_TURN_PROTOCOL_VERSION = 1 as const;
export type ConversationTurnProtocolVersion = typeof CONVERSATION_TURN_PROTOCOL_VERSION;

export interface ConversationTurnBindingSnapshot {
  agent_id: string;
  agent_version?: string | null;
  model?: string | null;
  provider_connection_id?: string | null;
  provider_id?: string | null;
  /** Additional immutable binding fields are preserved without interpreting them in Worker. */
  [key: string]: unknown;
}

export interface RedactedProviderRequest {
  protocol: "codex-appserver" | "anthropic-messages" | "openai-compatible" | "openai-responses" | (string & {});
  provider: string;
  model: string | null;
  endpoint_fingerprint: string;
  input: unknown;
  tools: unknown[];
  /** No credential or authority fields are allowed in this payload. */
  credential_ref?: null;
}

export interface ConversationTurnToolManifest {
  tool_id: string;
  name: string;
  description?: string | null;
  input_schema: Record<string, unknown>;
  risk_level: RuntimeRiskLevel;
  permission_scope: string;
  idempotency_required: boolean;
}

export interface ConversationTurnExecutionFence {
  authority_token: number;
  turn_lease_id: string;
}

export interface ConversationTurnJob {
  protocol_version: ConversationTurnProtocolVersion;
  job_id: string;
  turn_id: string;
  workflow_run_id: string;
  dag_id: string;
  node_id: string;
  attempt_id: string;
  session_id: string;
  binding_snapshot: ConversationTurnBindingSnapshot;
  provider_request: RedactedProviderRequest;
  tool_manifest: ConversationTurnToolManifest[];
  checkpoint_id: string | null;
  execution_fence: ConversationTurnExecutionFence;
  deadline_at: string;
}

export type ConversationTurnChannel = "conversation";
export type ConversationTurnContentKind = "text" | "thinking";

export interface ConversationTurnMessageBase extends RuntimeSocketMessageBase {
  worker_id: string;
  turn_protocol_version: ConversationTurnProtocolVersion;
  turn_id: string;
  job_id: string;
  channel: ConversationTurnChannel;
  sequence: number;
}

export interface ConversationTurnStartedMessage extends ConversationTurnMessageBase {
  kind: "turn.started";
  phase: "starting" | "responding";
}

export interface ConversationTurnDeltaMessage extends ConversationTurnMessageBase {
  kind: "turn.delta";
  content_kind: ConversationTurnContentKind;
  provider_item_id: string;
  delta: string;
}

export interface ConversationTurnToolCallMessage extends ConversationTurnMessageBase {
  kind: "turn.tool_call";
  tool_call_id: string;
  tool_name: string;
  input: unknown;
}

export interface ConversationTurnToolResultNeededMessage extends ConversationTurnMessageBase {
  kind: "turn.tool_result_needed";
  tool_call_id: string;
  tool_name: string;
  input: unknown;
  action_id: string;
}

export interface ConversationTurnCheckpointMessage extends ConversationTurnMessageBase {
  kind: "turn.checkpoint";
  checkpoint_id: string;
  content_digest: string | null;
}

export interface ConversationTurnCompletedMessage extends ConversationTurnMessageBase {
  kind: "turn.completed";
  content_digest: string;
  usage?: UsageSummary | null;
}

export interface ConversationTurnFailedMessage extends ConversationTurnMessageBase {
  kind: "turn.failed";
  code: string;
  message: string;
  retryable: boolean;
}

export type ConversationTurnMessage =
  | ConversationTurnStartedMessage
  | ConversationTurnDeltaMessage
  | ConversationTurnToolCallMessage
  | ConversationTurnToolResultNeededMessage
  | ConversationTurnCheckpointMessage
  | ConversationTurnCompletedMessage
  | ConversationTurnFailedMessage;

export interface ConversationTurnDispatchMessage<TJob extends ConversationTurnJob = ConversationTurnJob>
  extends RuntimeSocketMessageBase {
  kind: "turn.dispatch";
  job: TJob;
}

export interface RuntimeWorkerJob<TEnvelope = Record<string, unknown>> {
  job_id: string;
  run_id: string;
  node_run_id: string;
  node_id: string;
  node_name: string;
  node_type: string;
  attempt: number;
  dispatch_sequence: number;
  envelope: TEnvelope;
  harness: RuntimeHarnessSpec;
  provision: WorkerProvisionSpec;
  /** The worker is an explicit execution boundary, never an inferred one. */
  execution_boundary?: "runtime-worker";
  turn_contract?: RuntimeTurnContract;
  tool_bridge?: RuntimeWorkerToolBridgeManifest;
  trace_context: {
    run_id: string;
    node_run_id: string;
    requested_by: string;
    traceparent?: string;
    workspace_id?: string;
    session_id?: string;
    root_session_id?: string;
  };
  created_at: string;
}

export interface ProviderNeutralExecutionRef {
  job_id?: string | null;
  worker_id?: string | null;
  lease_id?: string | null;
  target_kind?: WorkerTargetKind | null;
  dispatch_id: string | null;
  provider_refs?: Record<string, string | null>;
}

export interface ExecutionArtifactRecord {
  artifact_id: string;
  type: string;
  name: string;
  storage_uri: string;
  mime_type: string;
  size_bytes: number;
}

export interface NormalizedExecutionReport {
  run_id: string;
  node_run_id: string;
  status:
    | "accepted"
    | "running"
    | "waiting_human"
    | "completed"
    | "failed"
    | "cancelled";
  progress: {
    percent: number;
    message: string;
  };
  artifacts: ExecutionArtifactRecord[];
  error: {
    code: string;
    message: string;
  } | null;
  /** Provider-neutral outcome; status remains the legacy lifecycle field. */
  terminal_outcome?: TerminalOutcome | null;
  blocking_reason?: WaitingHumanReason | null;
  raw_ref: ProviderNeutralExecutionRef;
  human_gate?: RuntimeHumanGate | null;
  created_at: string;
}

export interface RuntimeHumanGate {
  gate_id: string;
  kind: "approval" | "human_input";
  summary: string;
  input_schema: Record<string, unknown> | null;
  requested_at: string;
}

export interface WorkerLease {
  lease_id: string;
  worker_id: string;
  job_id?: string | null;
  target_kind: WorkerTargetKind;
  run_id: string;
  node_run_id: string;
  container_id: string | null;
  execution_ref: ProviderNeutralExecutionRef | null;
  acquired_at: string;
  last_heartbeat_at?: string | null;
  expires_at: string | null;
  released_at?: string | null;
  release_reason?: string | null;
  metadata: Record<string, unknown>;
}

export interface NodeHandoff {
  type: "node_handoff";
  handoff_id?: string;
  job_id?: string;
  run_id: string;
  node_run_id: string;
  node_id: string;
  port: string;
  content: unknown;
  content_ref?: string | null;
  summary: string | null;
  created_at: string;
}

export interface WorkerEvidence {
  evidence_schema_version?: 1 | 2;
  evidence_id: string;
  run_id: string;
  node_run_id: string;
  job_id: string;
  worker_id: string;
  orchestration_event_id?: string | null;
  sequence?: number;
  kind: WorkerEvidenceKind;
  source?: WorkerEvidenceSource;
  trace?: WorkerEvidenceTrace;
  summary: string;
  input_ref?: string | null;
  output_ref?: string | null;
  storage_uri: string | null;
  inline_payload: unknown;
  usage?: UsageSummary | null;
  redaction_status: "not_required" | "redacted" | "blocked";
  created_at: string;
}

export interface HarnessResult {
  reports: NormalizedExecutionReport[];
  handoffs?: NodeHandoff[];
}

export interface HarnessClient {
  execute(
    job: RuntimeWorkerJob,
    emit: (event: HarnessEvidenceEvent) => Promise<void>,
    signal: AbortSignal,
    context?: { executeTool: RuntimeWorkerToolExecutor },
  ): Promise<HarnessResult>;
}

export interface RuntimeWorkerToolCall {
  call_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
}

export interface RuntimeWorkerToolResult {
  content: Record<string, unknown>;
  is_error: boolean;
  action_id?: string;
  /** Transient, bounded screenshot bytes. Never persist in Worker evidence. */
  images?: Array<{ data: string; mime_type: string; attachment_id: string }>;
}

export type RuntimeWorkerToolExecutor = (call: RuntimeWorkerToolCall, signal: AbortSignal) => Promise<RuntimeWorkerToolResult>;

/** A scoped routing identity, never a Desktop credential. Authority stays in CP. */
export interface RuntimeWorkerToolBridgeManifest {
  bridge_id: string;
  session_id: string;
  workspace_id: string;
  tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
}

export interface WorkerToolRequestMessage extends RuntimeSocketMessageBase, RuntimeWorkerToolCall {
  kind: "worker.tool_request";
  worker_id: string;
  job_id: string;
  run_id: string;
  node_run_id: string;
  bridge_id: string;
  session_id: string;
  workspace_id: string;
}

export interface WorkerToolResultMessage extends RuntimeSocketMessageBase {
  kind: "worker.tool_result";
  worker_id: string;
  job_id: string;
  bridge_id: string;
  call_id: string;
  result: RuntimeWorkerToolResult;
}

export interface WorkerEventBase {
  event_id: string;
  idempotency_key: string;
  sequence: number;
  kind: WorkerEventKind;
  job_id: string;
  run_id: string;
  node_run_id: string;
  worker_id: string | null;
  created_at: string;
}

export type WorkerEvent<TReport = NormalizedExecutionReport> =
  | (WorkerEventBase & {
      kind:
        | "worker.accepted"
        | "worker.progress"
        | "worker.waiting_human"
        | "worker.completed"
        | "worker.failed"
        | "worker.cancelled";
      report: TReport;
    })
  | (WorkerEventBase & {
      kind: "worker.handoff";
      handoff: NodeHandoff;
    })
  | (WorkerEventBase & {
      kind: "worker.provisioning_requested";
      provision: WorkerProvisionSpec;
    })
  | (WorkerEventBase & {
      kind: "worker.provisioning_completed";
      lease: WorkerLease;
    })
  | (WorkerEventBase & {
      kind: "worker.provisioning_failed";
      reason: string;
      retryable: boolean;
    });

export type JobAckStatus =
  | "accepted"
  | "rejected"
  | "duplicate"
  | "worker_busy"
  | "lease_expired"
  | "unsupported_runtime"
  | "invalid_job";

export type RuntimeControlAction = RunAction;

export interface RuntimeSocketMessageBase {
  protocol: RuntimeProtocolVersion;
  message_id: string;
  sent_at: string;
}

export interface WorkerRegisterMessage extends RuntimeSocketMessageBase {
  kind: "worker.register";
  worker_id: string;
  token: string;
  version: string;
  capabilities: string[];
  supported_harnesses: RuntimeAgentRuntime[];
  harness_capabilities: Record<string, {
    controls: RuntimeControlAction[];
    native_human_gate: boolean;
    /** Whether this harness admits each tool before execution for bounded turns. */
    tool_budget_admission?: "pre_tool" | "unsupported";
  }>;
  metadata: Record<string, unknown>;
}

export interface WorkerHeartbeatMessage extends RuntimeSocketMessageBase {
  kind: "worker.heartbeat";
  worker_id: string;
  active_job_id: string | null;
}

export interface JobAckMessage extends RuntimeSocketMessageBase {
  kind: "job.ack";
  worker_id: string;
  job_id: string;
  status: JobAckStatus;
  reason: string | null;
}

export interface WorkerEventMessage<TReport = NormalizedExecutionReport>
  extends RuntimeSocketMessageBase {
  kind: "worker.event";
  worker_id: string;
  event: WorkerEvent<TReport>;
}

export interface WorkerEvidenceMessage extends RuntimeSocketMessageBase {
  kind: "worker.evidence";
  worker_id: string;
  evidence: WorkerEvidence;
}

export type ConversationTurnDurableMessageKind = ConversationTurnMessage["kind"];
export type WorkerDurableMessageKind =
  | "worker.event"
  | "worker.evidence"
  | ConversationTurnDurableMessageKind;

export interface WorkerMessageAckMessage extends RuntimeSocketMessageBase {
  kind: "worker.message_ack";
  worker_id: string;
  acknowledged_message_id: string;
  original_kind: WorkerDurableMessageKind;
  status: "durable" | "duplicate" | "rejected";
  reason: string | null;
}

export type WorkerToManagerMessage =
  | WorkerToolRequestMessage
  | WorkerRegisterMessage
  | WorkerHeartbeatMessage
  | JobAckMessage
  | JobControlAckMessage
  | WorkerEventMessage
  | WorkerEvidenceMessage
  | ConversationTurnMessage;

export interface WorkerRegisteredMessage extends RuntimeSocketMessageBase {
  kind: "worker.registered";
  worker_id: string;
  heartbeat_interval_ms: number;
  stale_after_ms: number;
}

export interface JobDispatchMessage<TEnvelope = Record<string, unknown>>
  extends RuntimeSocketMessageBase {
  kind: "job.dispatch";
  job: RuntimeWorkerJob<TEnvelope>;
}

export interface JobControlMessage extends RuntimeSocketMessageBase {
  kind: "job.control";
  control_id: string;
  job_id: string;
  action: RuntimeControlAction;
  gate_id: string | null;
  payload: Record<string, unknown> | null;
  reason: string | null;
}

export interface JobControlAckMessage extends RuntimeSocketMessageBase {
  kind: "job.control_ack";
  worker_id: string;
  control_id: string;
  job_id: string;
  action: RuntimeControlAction;
  gate_id: string | null;
  status: "applied" | "rejected";
  reason: string | null;
}

export interface WorkerReleaseMessage extends RuntimeSocketMessageBase {
  kind: "worker.release";
  worker_id: string;
  reason: string;
}

export interface ProtocolErrorMessage extends RuntimeSocketMessageBase {
  kind: "protocol.error";
  code: string;
  message: string;
  related_message_id: string | null;
}

export type ManagerToWorkerMessage<TEnvelope = Record<string, unknown>> =
  | WorkerToolResultMessage
  | WorkerRegisteredMessage
  | JobDispatchMessage<TEnvelope>
  | JobControlMessage
  | WorkerReleaseMessage
  | WorkerMessageAckMessage
  | ProtocolErrorMessage
  | ConversationTurnDispatchMessage;

export function createRuntimeMessageBase(input?: {
  messageId?: string;
  sentAt?: string;
}): RuntimeSocketMessageBase {
  return {
    protocol: RUNTIME_PROTOCOL_VERSION,
    message_id:
      input?.messageId ||
      `rtmsg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    sent_at: input?.sentAt || new Date().toISOString(),
  };
}

export function runtimeEventIdempotencyKey(input: {
  runId: string;
  nodeRunId: string;
  jobId: string;
  sequence: number;
  kind: WorkerEventKind;
}): string {
  return `${input.runId}:${input.nodeRunId}:${input.jobId}:${input.sequence}:${input.kind}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoDate(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * Validate the Worker turn envelope at the trust boundary. This deliberately
 * rejects credential-shaped provider fields instead of attempting to redact a
 * secret after it has crossed the process boundary.
 */
export function conversationTurnJobValidationError(value: unknown): string | null {
  if (!isRecord(value)) return "ConversationTurnJob must be an object.";
  if (value.protocol_version !== CONVERSATION_TURN_PROTOCOL_VERSION) return "Unsupported conversation turn protocol version.";
  for (const key of ["job_id", "turn_id", "workflow_run_id", "dag_id", "node_id", "attempt_id", "session_id"]) {
    if (!nonEmptyString(value[key])) return `ConversationTurnJob.${key} is required.`;
  }
  if (!isRecord(value.binding_snapshot) || !nonEmptyString(value.binding_snapshot.agent_id)) {
    return "ConversationTurnJob.binding_snapshot.agent_id is required.";
  }
  const provider = value.provider_request;
  if (!isRecord(provider)) return "ConversationTurnJob.provider_request is required.";
  if (!nonEmptyString(provider.protocol) || !nonEmptyString(provider.provider) ||
      (provider.model !== null && !nonEmptyString(provider.model)) ||
      !nonEmptyString(provider.endpoint_fingerprint) || !Array.isArray(provider.tools) ||
      !("input" in provider)) {
    return "ConversationTurnJob.provider_request is malformed.";
  }
  if (provider.credential_ref !== undefined && provider.credential_ref !== null) {
    return "ConversationTurnJob.provider_request must not carry credentials.";
  }
  for (const key of Object.keys(provider)) {
    if (/credential|secret|token|authorization|api[_-]?key|password/i.test(key)) {
      if (key !== "credential_ref") return "ConversationTurnJob.provider_request contains a credential-shaped field.";
    }
  }
  if (!Array.isArray(value.tool_manifest)) return "ConversationTurnJob.tool_manifest must be an array.";
  for (const [index, tool] of value.tool_manifest.entries()) {
    if (!isRecord(tool) || !nonEmptyString(tool.tool_id) || !nonEmptyString(tool.name) ||
        !isRecord(tool.input_schema) || !nonEmptyString(tool.permission_scope) ||
        typeof tool.idempotency_required !== "boolean" ||
        !["low", "elevated", "high"].includes(String(tool.risk_level))) {
      return `ConversationTurnJob.tool_manifest[${index}] is malformed.`;
    }
  }
  if (value.checkpoint_id !== null && !nonEmptyString(value.checkpoint_id)) return "ConversationTurnJob.checkpoint_id is invalid.";
  const executionFence = isRecord(value.execution_fence) ? value.execution_fence : null;
  if (!executionFence || !Number.isSafeInteger(executionFence.authority_token) ||
      Number(executionFence.authority_token) < 0 || !nonEmptyString(executionFence.turn_lease_id)) {
    return "ConversationTurnJob.execution_fence is malformed.";
  }
  if (!isIsoDate(value.deadline_at)) return "ConversationTurnJob.deadline_at must be an ISO timestamp.";
  return null;
}

export function isConversationTurnJob(value: unknown): value is ConversationTurnJob {
  return conversationTurnJobValidationError(value) === null;
}

export function conversationTurnMessageValidationError(value: unknown): string | null {
  if (!isRecord(value)) return "Conversation turn message must be an object.";
  if (!nonEmptyString(value.message_id) || !isIsoDate(value.sent_at)) return "Conversation turn message envelope is malformed.";
  if (!nonEmptyString(value.worker_id) || value.turn_protocol_version !== CONVERSATION_TURN_PROTOCOL_VERSION ||
      !nonEmptyString(value.turn_id) || !nonEmptyString(value.job_id) ||
      value.channel !== "conversation" || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1) {
    return "Conversation turn message identity or sequence is malformed.";
  }
  switch (value.kind) {
    case "turn.started":
      return value.phase === "starting" || value.phase === "responding" ? null : "turn.started.phase is invalid.";
    case "turn.delta":
      return (value.content_kind === "text" || value.content_kind === "thinking") &&
        nonEmptyString(value.provider_item_id) && typeof value.delta === "string"
        ? null : "turn.delta is malformed.";
    case "turn.tool_call":
      return nonEmptyString(value.tool_call_id) && nonEmptyString(value.tool_name) && "input" in value
        ? null : "turn.tool_call is malformed.";
    case "turn.tool_result_needed":
      return nonEmptyString(value.tool_call_id) && nonEmptyString(value.tool_name) &&
        nonEmptyString(value.action_id) && "input" in value
        ? null : "turn.tool_result_needed is malformed.";
    case "turn.checkpoint":
      return nonEmptyString(value.checkpoint_id) &&
        (value.content_digest === null || nonEmptyString(value.content_digest))
        ? null : "turn.checkpoint is malformed.";
    case "turn.completed":
      return nonEmptyString(value.content_digest) ? null : "turn.completed is malformed.";
    case "turn.failed":
      return nonEmptyString(value.code) && nonEmptyString(value.message) && typeof value.retryable === "boolean"
        ? null : "turn.failed is malformed.";
    default:
      return "Unknown conversation turn message kind.";
  }
}

export function isConversationTurnMessage(value: unknown): value is ConversationTurnMessage {
  return conversationTurnMessageValidationError(value) === null;
}

export function isTerminalWorkerEventKind(kind: WorkerEventKind): boolean {
  return (
    kind === "worker.completed" ||
    kind === "worker.failed" ||
    kind === "worker.cancelled"
  );
}

export function isRuntimeProtocolMessage(value: unknown): value is RuntimeSocketMessageBase & {
  kind: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.protocol === RUNTIME_PROTOCOL_VERSION &&
    typeof record.message_id === "string" &&
    typeof record.sent_at === "string" &&
    typeof record.kind === "string"
  );
}

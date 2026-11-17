import {
  CONVERSATION_TURN_PROTOCOL_VERSION,
  RUNTIME_PROTOCOL_VERSION,
  conversationTurnJobValidationError,
  conversationTurnMessageValidationError,
  type ConversationTurnJob,
  type ConversationTurnMessage,
} from "./runtime-protocol.js";

export const HARNESS_CONTRACT_VERSION = 1 as const;

export function workspaceCommandArguments(command: string, args: string[] = []): string[] {
  if (!["sh", "bash", "dash", "ash"].includes(command)) return [...args];
  const scriptFlag = args.findIndex((value) => /^-[A-Za-z]*c[A-Za-z]*$/u.test(value));
  if (scriptFlag < 0) return [...args];
  const result = [...args];
  if (!result[scriptFlag]!.includes("e")) result[scriptFlag] = `-e${result[scriptFlag]!.slice(1)}`;
  return command === "bash" ? ["-o", "pipefail", ...result] : result;
}

export type HarnessContractLifecycleStatus =
  | "queued"
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "cancelled";

export interface HarnessContractErrorDto {
  code: string;
  message: string;
  retryable: boolean;
  request_id: string | null;
}

export interface HarnessContractLifecycleDto {
  status: HarnessContractLifecycleStatus;
  operation_id: string;
  terminal: boolean;
  error: HarnessContractErrorDto | null;
}

export interface HarnessContractFixture {
  contract_version: typeof HARNESS_CONTRACT_VERSION;
  protocol: {
    runtime: typeof RUNTIME_PROTOCOL_VERSION;
    conversation_turn: typeof CONVERSATION_TURN_PROTOCOL_VERSION;
    supported_turn_messages: readonly ConversationTurnMessage["kind"][];
  };
  job: ConversationTurnJob;
  turn_messages: readonly ConversationTurnMessage[];
  lifecycle: readonly HarnessContractLifecycleDto[];
}

const base = {
  protocol: RUNTIME_PROTOCOL_VERSION,
  message_id: "contract-message-1",
  sent_at: "2026-09-05T00:00:00.000Z",
  turn_protocol_version: CONVERSATION_TURN_PROTOCOL_VERSION,
  turn_id: "turn-contract-1",
  job_id: "job-contract-1",
  worker_id: "worker-contract-1",
  channel: "conversation" as const,
};

export const HARNESS_CONTRACT_FIXTURE: HarnessContractFixture = {
  contract_version: HARNESS_CONTRACT_VERSION,
  protocol: {
    runtime: RUNTIME_PROTOCOL_VERSION,
    conversation_turn: CONVERSATION_TURN_PROTOCOL_VERSION,
    supported_turn_messages: [
      "turn.started",
      "turn.delta",
      "turn.tool_call",
      "turn.tool_result_needed",
      "turn.checkpoint",
      "turn.completed",
      "turn.failed",
    ],
  },
  job: {
    protocol_version: CONVERSATION_TURN_PROTOCOL_VERSION,
    job_id: "job-contract-1",
    turn_id: "turn-contract-1",
    workflow_run_id: "workflow-contract-1",
    dag_id: "dag-contract-1",
    node_id: "node-contract-1",
    attempt_id: "attempt-contract-1",
    session_id: "session-contract-1",
    binding_snapshot: {
      agent_id: "agent-contract-1",
      agent_version: "1",
      model: "contract-model",
      provider_connection_id: "connection-contract-1",
    },
    provider_request: {
      protocol: "openai-compatible",
      provider: "contract-provider",
      model: "contract-model",
      endpoint_fingerprint: "sha256:contract-endpoint",
      input: [{ role: "user", content: "contract probe" }],
      tools: [],
      credential_ref: null,
    },
    tool_manifest: [],
    checkpoint_id: null,
    execution_fence: { authority_token: 1, turn_lease_id: "lease-contract-1" },
    deadline_at: "2026-09-05T00:30:00.000Z",
  },
  turn_messages: [
    { ...base, kind: "turn.started", sequence: 1, phase: "starting" },
    { ...base, message_id: "contract-message-2", kind: "turn.delta", sequence: 2, content_kind: "text", provider_item_id: "item-1", delta: "contract" },
    { ...base, message_id: "contract-message-3", kind: "turn.completed", sequence: 3, content_digest: "sha256:contract-content", usage: null },
  ],
  lifecycle: [
    { status: "queued", operation_id: "operation-contract-1", terminal: false, error: null },
    { status: "running", operation_id: "operation-contract-1", terminal: false, error: null },
    { status: "completed", operation_id: "operation-contract-1", terminal: true, error: null },
    {
      status: "failed",
      operation_id: "operation-contract-error",
      terminal: true,
      error: { code: "provider_timeout", message: "Provider timed out.", retryable: true, request_id: "request-contract-error" },
    },
  ],
};

export function conversationTurnMessageIdempotencyKey(message: Pick<ConversationTurnMessage, "turn_id" | "channel" | "sequence">): string {
  return `${message.turn_id}:${message.channel}:${message.sequence}`;
}

export function validateHarnessContractFixture(fixture: HarnessContractFixture = HARNESS_CONTRACT_FIXTURE): string[] {
  const errors: string[] = [];
  if (fixture.contract_version !== HARNESS_CONTRACT_VERSION) errors.push("unsupported contract version");
  if (fixture.protocol.runtime !== RUNTIME_PROTOCOL_VERSION) errors.push("runtime protocol drift");
  if (fixture.protocol.conversation_turn !== CONVERSATION_TURN_PROTOCOL_VERSION) errors.push("conversation turn protocol drift");
  const jobError = conversationTurnJobValidationError(fixture.job);
  if (jobError) errors.push(jobError);
  const keys = new Set<string>();
  let previousSequence = 0;
  for (const [index, message] of fixture.turn_messages.entries()) {
    const messageError = conversationTurnMessageValidationError(message);
    if (messageError) errors.push(`turn_messages[${index}]: ${messageError}`);
    const key = conversationTurnMessageIdempotencyKey(message);
    if (keys.has(key)) errors.push(`duplicate turn message idempotency key: ${key}`);
    keys.add(key);
    if (message.sequence <= previousSequence) errors.push("turn message sequence is not strictly increasing");
    previousSequence = message.sequence;
  }
  for (const [index, lifecycle] of fixture.lifecycle.entries()) {
    if (!lifecycle.operation_id || !lifecycle.status) errors.push(`lifecycle[${index}] is incomplete`);
    if (lifecycle.terminal !== ["completed", "failed", "cancelled"].includes(lifecycle.status)) {
      errors.push(`lifecycle[${index}] terminal flag disagrees with status`);
    }
    if (lifecycle.status === "failed" && !lifecycle.error) errors.push(`lifecycle[${index}] failed status requires error`);
    if (lifecycle.status !== "failed" && lifecycle.error) errors.push(`lifecycle[${index}] non-failed status cannot carry error`);
  }
  return errors;
}

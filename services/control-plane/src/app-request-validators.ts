import { isPlainObject } from "./utils.js";
import type {
  CreateSessionAttachmentRequest, SessionInterventionKind, CreateSessionInterventionRequest,
  PlanSessionRequest, SessionDagDraftRequest, ReviseSessionPlanRequest, CreateRunFromSessionRequest,
  UpsertProviderConnectionRequest, ConfirmSessionPlanRequest, CreateDagProposalRequest,
  DagProposalAssignment, UpdateDagProposalAssignmentsRequest, ConfirmDagProposalRequest,
  RejectDagProposalRequest, SupersedeDagProposalRequest, RunValidationMode,
} from "./types.js";

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseRunValidationMode(value: unknown): RunValidationMode | null {
  if (value === undefined) return "strict";
  if (value === "warn" || value === "strict" || value === "bypass") return value;
  return null;
}

export function isCreateSessionAttachmentBody(value: unknown): value is CreateSessionAttachmentRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if (typeof value.storage_uri !== "string" || !value.storage_uri.trim()) {
    return false;
  }
  if ("name" in value && value.name !== undefined && typeof value.name !== "string") {
    return false;
  }
  if ("mime_type" in value && value.mime_type !== undefined && value.mime_type !== null && typeof value.mime_type !== "string") {
    return false;
  }
  if (
    "size_bytes" in value &&
    value.size_bytes !== undefined &&
    value.size_bytes !== null &&
    (typeof value.size_bytes !== "number" || !Number.isFinite(value.size_bytes) || value.size_bytes < 0)
  ) {
    return false;
  }
  if ("kind" in value && value.kind !== undefined && value.kind !== null && typeof value.kind !== "string") {
    return false;
  }
  if ("summary" in value && value.summary !== undefined && value.summary !== null && typeof value.summary !== "string") {
    return false;
  }
  if ("created_by" in value && value.created_by !== undefined && value.created_by !== null && typeof value.created_by !== "string") {
    return false;
  }
  if ("metadata" in value && value.metadata !== undefined && !isPlainObject(value.metadata)) {
    return false;
  }
  if (isPlainObject(value.metadata) && "uploaded_binary_content_base64" in value.metadata) {
    const binary = value.metadata.uploaded_binary_content_base64;
    const maxBase64Length = Math.ceil((8 * 1024 * 1024) / 3) * 4;
    if (
      typeof binary !== "string" ||
      binary.length > maxBase64Length ||
      binary.length % 4 !== 0 ||
      !/^[a-z0-9+/]*={0,2}$/iu.test(binary)
    ) return false;
    try {
      if (Buffer.from(binary, "base64").byteLength > 8 * 1024 * 1024) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function isSessionInterventionKind(value: unknown): value is SessionInterventionKind {
  return (
    value === "guidance" ||
    value === "change_request" ||
    value === "pause_request" ||
    value === "resume_request" ||
    value === "skip_request" ||
    value === "add_node_request" ||
    value === "parallelism_request"
  );
}

export function isCreateSessionInterventionBody(
  value: unknown,
): value is CreateSessionInterventionRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if (typeof value.content !== "string" || !value.content.trim()) {
    return false;
  }
  if ("kind" in value && value.kind !== undefined && !isSessionInterventionKind(value.kind)) {
    return false;
  }
  if (
    "target_run_id" in value &&
    value.target_run_id !== undefined &&
    typeof value.target_run_id !== "string"
  ) {
    return false;
  }
  if (
    "target_node_run_id" in value &&
    value.target_node_run_id !== undefined &&
    typeof value.target_node_run_id !== "string"
  ) {
    return false;
  }
  if ("metadata" in value && value.metadata !== undefined && !isPlainObject(value.metadata)) {
    return false;
  }
  return true;
}

export function isPlanSessionBody(value: unknown): value is PlanSessionRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("template_id" in value && value.template_id !== undefined && typeof value.template_id !== "string") {
    return false;
  }
  if (
    "draft_message_id" in value &&
    value.draft_message_id !== undefined &&
    typeof value.draft_message_id !== "string"
  ) {
    return false;
  }
  if ("inputs" in value && value.inputs !== undefined && !isPlainObject(value.inputs)) {
    return false;
  }
  return true;
}

export function isSessionDagDraftBody(value: unknown): value is SessionDagDraftRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("template_id" in value && value.template_id !== undefined && typeof value.template_id !== "string") {
    return false;
  }
  if ("inputs" in value && value.inputs !== undefined && !isPlainObject(value.inputs)) {
    return false;
  }
  if (
    "max_agent_nodes" in value &&
    value.max_agent_nodes !== undefined &&
    (typeof value.max_agent_nodes !== "number" || !Number.isFinite(value.max_agent_nodes))
  ) {
    return false;
  }
  return true;
}

export function isReviseSessionPlanBody(value: unknown): value is ReviseSessionPlanRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if (typeof value.instructions !== "string" || !value.instructions.trim()) {
    return false;
  }
  if (
    "revision" in value &&
    value.revision !== undefined &&
    (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 1)
  ) {
    return false;
  }
  if ("option" in value && value.option !== undefined && value.option !== "primary" && value.option !== "alternative") {
    return false;
  }
  return true;
}

export function isCreateRunFromSessionBody(value: unknown): value is CreateRunFromSessionRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("template_id" in value && value.template_id !== undefined && typeof value.template_id !== "string") {
    return false;
  }
  if ("inputs" in value && value.inputs !== undefined && !isPlainObject(value.inputs)) {
    return false;
  }
  if (
    "validation_mode" in value &&
    value.validation_mode !== undefined &&
    parseRunValidationMode(value.validation_mode) === null
  ) {
    return false;
  }
  if (
    "plan_revision" in value &&
    value.plan_revision !== undefined &&
    (typeof value.plan_revision !== "number" ||
      !Number.isInteger(value.plan_revision) ||
      value.plan_revision < 1)
  ) {
    return false;
  }
  if (
    "plan_option" in value &&
    value.plan_option !== undefined &&
    value.plan_option !== "primary" &&
    value.plan_option !== "alternative"
  ) {
    return false;
  }
  if ("proposal_id" in value && value.proposal_id !== undefined && typeof value.proposal_id !== "string") {
    return false;
  }
  return true;
}

export function isProviderConnectionBody(value: unknown): value is UpsertProviderConnectionRequest {
  if (!isPlainObject(value)) return false;
  const allowedFields = new Set([
    "connection_id", "name", "agent_runtime", "provider", "protocol", "base_url", "models", "default_model", "model_descriptors",
    "max_input_tokens", "max_output_tokens", "context_compression_enabled",
    "context_compression_threshold_percent", "max_continuation_rounds", "max_tool_rounds", "credential_source",
    "credential_env", "api_key", "status", "metadata",
  ]);
  if (Object.keys(value).some((key) => !allowedFields.has(key))) return false;
  if ("connection_id" in value && typeof value.connection_id !== "string") return false;
  if (typeof value.name !== "string" || !value.name.trim()) return false;
  if (typeof value.agent_runtime !== "string" || !value.agent_runtime.trim()) return false;
  if ("provider" in value && typeof value.provider !== "string") return false;
  if (
    "protocol" in value &&
    !["codex-appserver", "anthropic-messages", "openai-compatible", "openai-responses"].includes(String(value.protocol))
  ) return false;
  if ("base_url" in value && !isNullableString(value.base_url)) return false;
  if ("models" in value && !isStringArray(value.models)) return false;
  if ("default_model" in value && !isNullableString(value.default_model)) return false;
  if (
    "model_descriptors" in value &&
    (!Array.isArray(value.model_descriptors) || value.model_descriptors.some((descriptor) =>
      !isPlainObject(descriptor) ||
      typeof descriptor.model !== "string" || !descriptor.model.trim() ||
      typeof descriptor.context_window !== "number" || !Number.isInteger(descriptor.context_window) || descriptor.context_window < 4_096 || descriptor.context_window > 1_048_576 ||
      typeof descriptor.max_output_tokens !== "number" || !Number.isInteger(descriptor.max_output_tokens) || descriptor.max_output_tokens < 1_024 || descriptor.max_output_tokens > 131_072
    ))
  ) return false;
  if (
    "max_input_tokens" in value &&
    (typeof value.max_input_tokens !== "number" ||
      !Number.isInteger(value.max_input_tokens) ||
      value.max_input_tokens < 4_096 ||
      value.max_input_tokens > 1_048_576)
  ) return false;
  if (
    "max_output_tokens" in value &&
    (typeof value.max_output_tokens !== "number" ||
      !Number.isInteger(value.max_output_tokens) ||
      value.max_output_tokens < 1_024 ||
      value.max_output_tokens > 131_072)
  ) return false;
  if (
    "context_compression_enabled" in value &&
    typeof value.context_compression_enabled !== "boolean"
  ) return false;
  if (
    "context_compression_threshold_percent" in value &&
    (typeof value.context_compression_threshold_percent !== "number" ||
      !Number.isInteger(value.context_compression_threshold_percent) ||
      value.context_compression_threshold_percent < 50 ||
      value.context_compression_threshold_percent > 95)
  ) return false;
  if (
    "max_continuation_rounds" in value &&
    (typeof value.max_continuation_rounds !== "number" ||
      !Number.isInteger(value.max_continuation_rounds) ||
      value.max_continuation_rounds < 0 ||
      value.max_continuation_rounds > 32)
  ) return false;
  if (
    "max_tool_rounds" in value &&
    (typeof value.max_tool_rounds !== "number" ||
      !Number.isInteger(value.max_tool_rounds) ||
      value.max_tool_rounds < 1 ||
      value.max_tool_rounds > 128)
  ) return false;
  if (
    "credential_source" in value &&
    value.credential_source !== "managed" && value.credential_source !== "environment"
  ) return false;
  if ("credential_env" in value && (typeof value.credential_env !== "string" || !value.credential_env.trim())) return false;
  if ("api_key" in value && typeof value.api_key !== "string") return false;
  if ("status" in value && value.status !== "active" && value.status !== "disabled") return false;
  if ("metadata" in value && !isPlainObject(value.metadata)) return false;
  return true;
}

export function isConfirmSessionPlanBody(value: unknown): value is ConfirmSessionPlanRequest {
  return (
    isPlainObject(value) &&
    typeof value.revision === "number" &&
    Number.isInteger(value.revision) &&
    value.revision >= 1 &&
    (!("option" in value) ||
      value.option === undefined ||
      value.option === "primary" ||
      value.option === "alternative")
  );
}

export function isCreateDagProposalBody(value: unknown): value is CreateDagProposalRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("source_message_id" in value && value.source_message_id !== undefined && typeof value.source_message_id !== "string") {
    return false;
  }
  if (
    "source_revision" in value &&
    value.source_revision !== undefined &&
    (typeof value.source_revision !== "number" ||
      !Number.isInteger(value.source_revision) ||
      value.source_revision < 1)
  ) {
    return false;
  }
  if (
    "source_option" in value &&
    value.source_option !== undefined &&
    value.source_option !== "primary" &&
    value.source_option !== "alternative"
  ) {
    return false;
  }
  if ("template_id" in value && value.template_id !== undefined && typeof value.template_id !== "string") {
    return false;
  }
  if ("inputs" in value && value.inputs !== undefined && !isPlainObject(value.inputs)) {
    return false;
  }
  if (
    "source_kind" in value &&
    value.source_kind !== undefined &&
    value.source_kind !== "template" &&
    value.source_kind !== "model" &&
    value.source_kind !== "manual"
  ) {
    return false;
  }
  if ("orchestration_decision" in value && value.orchestration_decision !== undefined && !isPlainObject(value.orchestration_decision)) {
    return false;
  }
  if ("dag_definition" in value && value.dag_definition !== undefined && !isPlainObject(value.dag_definition)) {
    return false;
  }
  return true;
}

export function isDagProposalAssignment(value: unknown): value is DagProposalAssignment {
  if (!isPlainObject(value)) {
    return false;
  }
  if (typeof value.node_id !== "string" || !value.node_id.trim()) {
    return false;
  }
  const nullableStringFields = [
    "node_name",
    "agent_id",
    "provider",
    "model",
    "input_context",
    "output_contract",
  ];
  for (const field of nullableStringFields) {
    if (field in value && value[field] !== null && value[field] !== undefined && typeof value[field] !== "string") {
      return false;
    }
  }
  if (!Array.isArray(value.allowed_tools) || !value.allowed_tools.every((item) => typeof item === "string")) {
    return false;
  }
  if (!Array.isArray(value.allowed_skills) || !value.allowed_skills.every((item) => typeof item === "string")) {
    return false;
  }
  if ("metadata" in value && value.metadata !== undefined && !isPlainObject(value.metadata)) {
    return false;
  }
  if (
    isPlainObject(value.metadata) &&
    "uploaded_text_content" in value.metadata &&
    (typeof value.metadata.uploaded_text_content !== "string" || value.metadata.uploaded_text_content.length > 512 * 1024)
  ) {
    return false;
  }
  return true;
}

export function normalizeDagProposalAssignment(value: DagProposalAssignment): DagProposalAssignment {
  return {
    node_id: value.node_id.trim(),
    node_name: typeof value.node_name === "string" && value.node_name.trim() ? value.node_name.trim() : null,
    agent_id:
      typeof value.agent_id === "string" && value.agent_id.trim()
        ? value.agent_id.trim()
        : null,
    provider: typeof value.provider === "string" && value.provider.trim() ? value.provider.trim() : null,
    model: typeof value.model === "string" && value.model.trim() ? value.model.trim() : null,
    allowed_tools: value.allowed_tools.map((item) => item.trim()).filter(Boolean),
    allowed_skills: value.allowed_skills.map((item) => item.trim()).filter(Boolean),
    input_context:
      typeof value.input_context === "string" && value.input_context.trim() ? value.input_context.trim() : null,
    output_contract:
      typeof value.output_contract === "string" && value.output_contract.trim()
        ? value.output_contract.trim()
        : null,
    metadata: isPlainObject(value.metadata) ? value.metadata : {},
  };
}

export function isUpdateDagProposalAssignmentsBody(
  value: unknown,
): value is UpdateDagProposalAssignmentsRequest {
  return (
    isPlainObject(value) &&
    Array.isArray(value.assignments) &&
    value.assignments.every((item) => isDagProposalAssignment(item))
  );
}

export function isConfirmDagProposalBody(value: unknown): value is ConfirmDagProposalRequest {
  return (
    isPlainObject(value) &&
    (!("confirmed_by" in value) || value.confirmed_by === undefined || typeof value.confirmed_by === "string") &&
    (!("start" in value) || value.start === undefined || typeof value.start === "boolean")
  );
}

export function isRejectDagProposalBody(value: unknown): value is RejectDagProposalRequest {
  return (
    isPlainObject(value) &&
    (!("rejected_by" in value) || value.rejected_by === undefined || typeof value.rejected_by === "string") &&
    (!("reason" in value) || value.reason === undefined || typeof value.reason === "string")
  );
}

export function isSupersedeDagProposalBody(value: unknown): value is SupersedeDagProposalRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("source_message_id" in value && value.source_message_id !== undefined && typeof value.source_message_id !== "string") {
    return false;
  }
  if ("reason" in value && value.reason !== undefined && typeof value.reason !== "string") {
    return false;
  }
  if ("template_id" in value && value.template_id !== undefined && typeof value.template_id !== "string") {
    return false;
  }
  if ("inputs" in value && value.inputs !== undefined && !isPlainObject(value.inputs)) {
    return false;
  }
  return true;
}

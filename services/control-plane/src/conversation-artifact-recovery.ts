import { createHash } from "node:crypto";
import { conversationActionArgumentsDigest, listConversationActions } from "./conversation-action-store.js";
import type { AgentDagNode, AgentRunRecord, AgentTaskRecord, ConversationActionRecord } from "./types.js";
import { listSessionMessages } from "./session-message-store.js";
import { listSessionAttachments } from "./session-attachment-store.js";
import { conversationFileBinaryContent } from "./conversation-artifact-sources.js";
import { FILE_REGENERATION_ACTION_PATTERN, FILE_ARTIFACT_QUALITY_REPAIR_PATTERN } from "./conversation-artifact-naming.js";

/** Reuse verified bytes after current tool authorization, even if a model changes its key. */
export function completedArtifactReplay(input: {
  sessionId: string; actionId: string; extension: string; userText: string;
  outputName: string; title: string; content: string;
}): Record<string, unknown> | null {
  if (!["pdf", "docx"].includes(input.extension) || FILE_REGENERATION_ACTION_PATTERN.test(input.userText) ||
    FILE_ARTIFACT_QUALITY_REPAIR_PATTERN.test(input.userText)) return null;
  for (const previous of listConversationActions(input.sessionId)) {
    if (previous.status !== "succeeded" || previous.action_id === input.actionId ||
      previous.tool_name !== (input.extension === "pdf" ? "pdf_create" : "document_create") ||
      previous.arguments.output_name !== input.outputName || previous.arguments.title !== input.title ||
      previous.arguments.content_markdown !== input.content || previous.result?.ok !== true) continue;
    const artifact = listSessionAttachments(input.sessionId).find(item => item.attachment_id === previous.result?.artifact_id);
    const binary = artifact && conversationFileBinaryContent(input.sessionId, artifact);
    if (binary?.length && createHash("sha256").update(binary).digest("hex") === previous.result.sha256) {
      return { ...previous.result, idempotent_replay: true, original_action_id: previous.action_id };
    }
  }
  return null;
}

export const ARTIFACT_AUTHORIZATION_ERRORS = new Set([
  "desktop_client_required", "desktop_capability_timeout", "desktop_capability_unavailable",
  "desktop_approval_unavailable", "desktop_approval_unattested", "desktop_workspace_authorization_unavailable",
  "workspace_write_not_authorized",
]);

/** Deterministic pre-render Artifact Worker environment failures (no file side effect occurred). */
export const ARTIFACT_WORKER_UNAVAILABLE_ERRORS = new Set([
  "artifact_worker_docker_unavailable",
  "artifact_worker_image_unavailable",
  "artifact_worker_registry_unavailable",
]);

export function isArtifactWorkerUnavailableErrorCode(code: unknown): code is string {
  return typeof code === "string" && ARTIFACT_WORKER_UNAVAILABLE_ERRORS.has(code);
}

export function isArtifactWorkerUnavailableAction(action: ConversationActionRecord | null | undefined): boolean {
  return Boolean(action && action.status === "failed" && isArtifactWorkerUnavailableErrorCode(action.error_code));
}

/** Only failures before rendering are safe to retry without reconciling a file side effect. */
export function isUnexecutedArtifactAction(action: ConversationActionRecord): boolean {
  if (!["pdf_create", "document_create"].includes(action.tool_name) || action.status !== "failed") return false;
  const code = action.error_code || "";
  const preRenderAuthorizationFailure = ARTIFACT_AUTHORIZATION_ERRORS.has(code) &&
    !action.workspace_authorization && action.result?.approved !== true;
  const preRenderWorkerEnvironmentFailure = ARTIFACT_WORKER_UNAVAILABLE_ERRORS.has(code);
  if (!preRenderAuthorizationFailure && !preRenderWorkerEnvironmentFailure) return false;
  return typeof action.arguments.content_markdown === "string" && Boolean(action.arguments.content_markdown.trim()) &&
    conversationActionArgumentsDigest(action.arguments) === action.arguments_digest;
}

export function preparedArtifactAction(sessionId: string): ConversationActionRecord | null {
  // A newer pending/successful attempt supersedes an older failed one.
  const latest = listConversationActions(sessionId).filter(action => ["pdf_create", "document_create"].includes(action.tool_name)).at(-1);
  return latest && isUnexecutedArtifactAction(latest) ? latest : null;
}

export function artifactRecoveryContractDigest(task: AgentTaskRecord, node: AgentDagNode, steering = ""): string {
  const { completion_feedback: _feedback, workspace_recovery: _workspace,
    completion_limit_decision: _decision, max_completion_attempts: _attempts, ...context } = task.context;
  return createHash("sha256").update(JSON.stringify([task.objective, task.expected_output,
    task.acceptance_criteria, task.verification_steps, task.binding_snapshot.snapshot_digest,
    task.permission_ceiling, context, node.metadata.dependency_result_bindings || {}, node.rework || null, steering])).digest("hex");
}

export function canResumePreparedArtifact(input: {
  task: AgentTaskRecord; node: AgentDagNode; previousRun: AgentRunRecord; digest: string; action: ConversationActionRecord; steering?: string;
}): boolean {
  const { task, node, previousRun, action } = input;
  if (previousRun.session_id !== action.session_id || previousRun.workspace_id !== action.workspace_id ||
    action.workspace_id !== task.workspace_id || !task.permission_ceiling.allowed_tools.includes(action.tool_name) ||
    !isUnexecutedArtifactAction(action)) return false;
  if (typeof previousRun.metadata.artifact_recovery_contract_digest === "string") {
    return previousRun.metadata.artifact_recovery_contract_digest === input.digest;
  }
  // Legacy runs have no fingerprint. Reuse only a verifiable frozen assignment,
  // not a guessed relationship inferred from the report's prose.
  if (input.steering?.trim() || task.expected_output.type || task.expected_output.properties) return false;
  const source = listSessionMessages(action.session_id).find(message => message.role === "user")?.content.text;
  if (typeof source !== "string") return false;
  const encoded = /Node-local execution contract \(authoritative assignment\):\n([^\n]+)/u.exec(source)?.[1];
  if (!encoded) return false;
  try {
    const contract = JSON.parse(encoded);
    return contract.node_id === node.node_id && contract.objective === task.objective &&
      [...(task.acceptance_criteria || []), ...(task.verification_steps || [])].every(text => source.includes(text)) &&
      source.includes(String(action.arguments.output_name)) &&
      Object.values(node.metadata.dependency_result_bindings || {}).every(value => {
        const pin = value as { result_id?: string; result_digest?: string };
        return Boolean(pin.result_id && pin.result_digest && source.includes(pin.result_id) && source.includes(pin.result_digest));
      });
  } catch { return false; }
}

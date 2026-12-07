import type { ConversationToolResult } from "./conversation-tools.js";
import { ARTIFACT_WORKER_UNAVAILABLE_ERRORS } from "./conversation-artifact-recovery.js";

const TERMINAL_CODES = new Set([
  "workspace_command_timeout",
  "workspace_command_docker_unavailable", "workspace_command_execution_failed", "workspace_runtime_interrupted", "workspace_command_oom",
]);

const ARTIFACT_WORKER_TOOLS = new Set([
  "pdf_create", "document_create", "spreadsheet_create", "presentation_create",
]);

export function terminalWorkspaceInterruption(results: ConversationToolResult[]): ConversationToolResult | null {
  return results.find(result => {
    if (!result.is_error) return false;
    const code = String(result.content?.code || "");
    if (result.tool_name === "workspace_run_command") {
      return TERMINAL_CODES.has(code) || Number(result.content?.exit_code) === 137;
    }
    return ARTIFACT_WORKER_TOOLS.has(result.tool_name) && ARTIFACT_WORKER_UNAVAILABLE_ERRORS.has(code);
  }) || null;
}

export function workspaceInterruptionError(result: ConversationToolResult): Error {
  const workspaceCode = String(result.content?.code || "workspace_command_execution_failed");
  const isArtifactWorker = ARTIFACT_WORKER_UNAVAILABLE_ERRORS.has(workspaceCode);
  const message = isArtifactWorker
    ? workspaceCode === "artifact_worker_docker_unavailable"
      ? `The sandboxed Artifact Worker could not start because Docker Desktop is not running (${workspaceCode}). Start Docker Desktop, then retry.`
      : `The sandboxed Artifact Worker image is unavailable (${workspaceCode}). Build or install the configured image, then retry.`
    : `The isolated Workspace command was interrupted (${workspaceCode}). Explicitly continue from the persisted checkpoint after the runtime is available.`;
  return Object.assign(new Error(message), {
    code: "conversation_workspace_interrupted",
    workspace_error_code: workspaceCode,
    action_id: result.action_id,
    tool_name: result.tool_name,
  });
}

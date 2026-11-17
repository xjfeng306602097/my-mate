import type { ConversationToolResult } from "./conversation-tools.js";

const TERMINAL_CODES = new Set([
  "workspace_command_timeout",
  "workspace_command_docker_unavailable", "workspace_command_execution_failed", "workspace_runtime_interrupted", "workspace_command_oom",
]);

export function terminalWorkspaceInterruption(results: ConversationToolResult[]): ConversationToolResult | null {
  return results.find(result => result.tool_name === "workspace_run_command" && result.is_error &&
    (TERMINAL_CODES.has(String(result.content?.code || "")) || Number(result.content?.exit_code) === 137)) || null;
}

export function workspaceInterruptionError(result: ConversationToolResult): Error {
  const workspaceCode = String(result.content?.code || "workspace_command_execution_failed");
  return Object.assign(new Error(`The isolated Workspace command was interrupted (${workspaceCode}). Explicitly continue from the persisted checkpoint after the runtime is available.`), {
    code: "conversation_workspace_interrupted", workspace_error_code: workspaceCode, action_id: result.action_id,
  });
}

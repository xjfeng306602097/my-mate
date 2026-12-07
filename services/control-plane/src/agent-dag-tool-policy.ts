import { getAgentRun } from "./agent-runtime-store.js";
import { getConversationToolDefinitions } from "./conversation-tools.js";
import { textHarness } from "./agent-execution-route.js";
import { ALWAYS_BLOCKED_CHILD_TOOLS, DELEGATION_TOOLS, WRITE_TOOLS } from "./agent-dag-runtime-shared.js";
import type { AgentDagNode, AgentDagRecord, AgentTaskRecord } from "./types.js";

export function allowedTools(dag: AgentDagRecord, task: AgentTaskRecord, node: AgentDagNode): string[] {
  if (textHarness(task.binding_snapshot)) return [];
  const childSessionId = task.assigned_agent_run_id ? getAgentRun(task.assigned_agent_run_id)?.session_id : undefined;
  const registered = new Set(getConversationToolDefinitions(task.workspace_id, undefined, childSessionId || undefined).map((tool) => tool.name));
  const denied = new Set([...task.binding_snapshot.tool_policy.denied_tools, ...dag.orchestrator_binding.tool_policy.denied_tools]);
  // A dependency reader is a constrained Control Plane read, not an ambient
  // capability. Its own resolver verifies this exact task's direct upstream
  // relationship, workspace and field digest before returning a page.
  const dependencyReaderDenied = task.binding_snapshot.tool_policy.denied_tools.includes("agent_dependency_result_read");
  const permitted = new Set(task.permission_ceiling.allowed_tools);
  // The binding snapshot is the route contract captured at Proposal/Run time.
  // Permission ceilings can narrow it, but task text and inferred needs may
  // never expand it after execution has started.
  // Legacy bindings use an empty list to inherit the reviewed task ceiling.
  // Modern capability selections keep explicit [] as no tool authority.
  const bindingAllowed = new Set(!task.binding_snapshot.capability_selection && task.binding_snapshot.capability_policy?.delegation_tools === undefined && task.binding_snapshot.tool_policy.allowed_tools.length === 0
    ? task.permission_ceiling.allowed_tools : task.binding_snapshot.tool_policy.allowed_tools);
  const systemInjected = new Set([
    "request_human_input",
    ...(node.depends_on.length && !dependencyReaderDenied ? ["agent_dependency_result_read"] : []),
    ...(task.context.execution_context_snapshot && task.context.execution_context_inline !== true ? ["agent_task_context_read"] : []),
  ]);
  const declared = [...task.permission_ceiling.allowed_tools, ...systemInjected];
  return [...new Set(declared)].filter((tool) => {
    if (!registered.has(tool)) return false;
    if (!systemInjected.has(tool) && !bindingAllowed.has(tool)) return false;
    if (!systemInjected.has(tool) && !permitted.has(tool)) return false;
    if (denied.has(tool)) return false;
    if (ALWAYS_BLOCKED_CHILD_TOOLS.has(tool)) return false;
    if (!task.permission_ceiling.workspace_write && WRITE_TOOLS.has(tool)) return false;
    if (DELEGATION_TOOLS.has(tool)) {
      return node.role === "orchestrator" && task.depth < dag.policy.max_delegation_depth;
    }
    return true;
  });
}

export const CITATION_COMPLETION_ISSUES = new Set([
  "The current node collected usable Web evidence but its final response contains no verified source citation.",
  "The current node contains missing or unknown Web citations.",
]);

export function onlyCitationCompletionIssues(issues: readonly string[]): boolean {
  return issues.length > 0 && issues.every((issue) => CITATION_COMPLETION_ISSUES.has(issue));
}

import { createHash } from "node:crypto";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "./app.js";
import {
  appendAgentMessage,
  assertAgentDagGraphAcyclic,
  cancelAgentDag,
  createAgentDagGate,
  getAgentDag,
  getAgentTask,
  listAgentDagGates,
  listAgentResults,
  pauseAgentDag,
  recoverInterruptedAgentDags,
  resolveAgentDagGate,
  resumeAgentDag,
  saveAgentDag,
  saveAgentResult,
  saveAgentTask,
  retryAgentDag,
  verifyAgentTaskResult,
} from "./agent-orchestration-store.js";
import { createAgentRun, listAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { appendAgentRunEvent } from "./agent-run-event-store.js";
import { appendAgentDagEvent, appendAgentDagRouteDecision, listLatestAgentDagRouteEvents } from "./agent-dag-event-store.js";
import { captureAgentDagEvidence } from "./agent-dag-evidence-store.js";
import { getConversationToolDefinitions, type ConversationDesktopCapabilityRequest } from "./conversation-tools.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { listSessionAttachments } from "./session-attachment-store.js";
import { createSession, getSession, saveSession } from "./session-store.js";
import { getLatestTaskCheckpoint, getTaskCheckpointSessionAggregate } from "./task-checkpoint-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import type { AgentArtifactReference, AgentDagCondition, AgentDagEventRecord, AgentDagEventType, AgentDagLoopConfig, AgentDagNode, AgentDagRecord, AgentDagRouteDecision, AgentReviewerVerdict, AgentRunRecord, AgentTaskRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { expectedContractArtifacts, normalizeContractSchema } from "./dag-state-contract.js";
import {
  acquireAgentDagLease,
  assertAgentDagLeaseFence,
  DEFAULT_AGENT_DAG_LEASE_TTL_MS,
  releaseAgentDagLease,
  renewAgentDagLease,
  type AgentDagExecutionLease,
} from "./agent-dag-lease-store.js";
import { evaluateEdgeCondition, routingPortsMatch, type EdgeConditionContext, type EdgeConditionEvaluation } from "./runtime/edge-condition.js";
import { estimateUsageCost } from "./evaluation/pricing/estimator.js";
import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";
import { completionContractForReply } from "./conversation-provider.js";
import { reviewerOutputContract } from "./agent-reviewer-contract.js";
import { computeFrontier } from "./agent-dag-frontier.js";

type TurnHandler = (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;

const ALWAYS_BLOCKED_CHILD_TOOLS = new Set([
  "schedule_create", "schedule_update", "schedule_delete",
  "memory_remember", "memory_forget",
  "desktop_application_open",
]);
const DELEGATION_TOOLS = new Set(["dag_create", "dag_add_task", "dag_run", "dag_cancel", "delegate_task"]);
const WRITE_TOOLS = new Set(["workspace_apply_operations", "workspace_run_command"]);
const WORKSPACE_AUTHORIZATION_GATE_CATEGORY = "workspace_authorization";
const WORKSPACE_RUNTIME_GATE_CATEGORY = "workspace_runtime";
const WORKSPACE_AUTHORIZATION_ERROR_CODES = new Set([
  "desktop_workspace_authorization_unavailable",
  "workspace_write_not_authorized",
  "workspace_not_bound",
  "desktop_capability_timeout",
]);
const RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES = new Set([
  "workspace_command_docker_unavailable",
]);
const activeLeaseByDagId = new Map<string, AgentDagExecutionLease>();

/**
 * Number of consecutive failed lease renewals before a Runner concludes its
 * lease is genuinely lost. A single "unreadable" result (transient I/O) must
 * not abort a healthy DAG; a "mismatch" (fenced by a newer owner) aborts
 * immediately regardless of this threshold.
 */
const MAX_RENEW_FAILURES = 3;

function isManualPauseSignal(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason as { code?: unknown } | undefined)?.code === "agent_dag_manual_pause";
}

function signalCode(signal: AbortSignal): string {
  return signal.aborted && typeof (signal.reason as { code?: unknown } | undefined)?.code === "string"
    ? String((signal.reason as { code: string }).code)
    : "";
}

function activeLeaseFence(dagId: string): { lease_id: string; fencing_token: number } | undefined {
  const lease = activeLeaseByDagId.get(dagId);
  return lease ? { lease_id: lease.lease_id, fencing_token: lease.fencing_token } : undefined;
}

function assertCurrentDagLease(dagId: string): void {
  const lease = activeLeaseByDagId.get(dagId);
  if (!lease || !assertAgentDagLeaseFence(lease)) {
    throw Object.assign(new Error("Agent DAG execution lease was lost."), {
      code: "agent_dag_lease_lost",
      recoverable: true,
    });
  }
}

function resultText(result: ConversationStreamTurnResult): string {
  const content = result.assistantMessage.content || {};
  return String(content.text || content.narrative_reply || content.summary || "Sub Agent completed without a textual summary.").trim();
}

function assertChildTurnDidNotFail(
  result: ConversationStreamTurnResult,
  sessionId: string,
  workspaceId: string,
): void {
  const completionStatus = result.providerEvidence?.completion_contract?.status;
  if (!completionStatus || completionStatus === "satisfied") return;
  const checkpoint = getLatestTaskCheckpoint(sessionId, workspaceId);
  if (checkpoint?.status !== "failed" || !checkpoint.last_error_message) return;
  throw Object.assign(new Error(checkpoint.last_error_message), {
    code: checkpoint.last_error_code || "conversation_provider_failed",
    checkpoint_id: checkpoint.checkpoint_id,
    checkpoint_reason: checkpoint.reason,
  });
}

function updateSubAgentSessionLifecycle(input: {
  sessionId: string;
  status: "running" | "waiting_human" | "completed" | "failed" | "cancelled";
  objective: string;
  summary?: string;
  taskStatus: AgentTaskRecord["status"];
}): void {
  const session = getSession(input.sessionId);
  if (!session) return;
  const timestamp = nowIso();
  session.status = input.status;
  session.current_goal = session.current_goal || input.objective;
  session.current_plan_summary = input.summary?.trim().slice(0, 2_000) || session.current_plan_summary;
  session.updated_at = timestamp;
  session.metadata = {
    ...(session.metadata || {}),
    working_goal: session.current_goal,
    pending_decision: input.status === "waiting_human" ? "Review the Agent result and provide the requested revision." : null,
    latest_orchestrator_intent: input.status === "running" ? "execute_delegated_task" : "report_delegated_task_result",
    agent_task_status: input.taskStatus,
    agent_task_status_updated_at: timestamp,
  };
  saveSession(session);
}

function artifactReferences(sessionId: string, producerAgentRunId: string): AgentArtifactReference[] {
  return listSessionAttachments(sessionId).filter((item) => {
    const source = item.metadata?.source;
    return source === "conversation_generated_output" || source === "runtime_artifact";
  }).map((item) => ({
    artifact_id: item.attachment_id,
    kind: item.kind,
    name: item.name,
    uri: item.storage_uri || null,
    mime_type: item.mime_type || null,
    sha256: typeof item.metadata?.sha256 === "string" ? item.metadata.sha256 : null,
    size_bytes: item.size_bytes,
    producer_agent_run_id: producerAgentRunId,
    metadata: item.metadata || {},
  }));
}

function allowedTools(dag: AgentDagRecord, task: AgentTaskRecord, node: AgentDagNode): string[] {
  const registered = new Set(getConversationToolDefinitions(task.workspace_id).map((tool) => tool.name));
  const declared = task.permission_ceiling.allowed_tools;
  return [...new Set(declared)].filter((tool) => {
    if (!registered.has(tool)) return false;
    if (ALWAYS_BLOCKED_CHILD_TOOLS.has(tool)) return false;
    if (!task.permission_ceiling.workspace_write && WRITE_TOOLS.has(tool)) return false;
    if (DELEGATION_TOOLS.has(tool)) {
      return node.role === "orchestrator" && task.depth < dag.policy.max_delegation_depth;
    }
    return true;
  });
}

function runtimeCapabilityPrompt(dag: AgentDagRecord, task: AgentTaskRecord, node: AgentDagNode): string {
  const tools = allowedTools(dag, task, node);
  const workspaceWrite = tools.some((tool) => WRITE_TOOLS.has(tool));
  return [
    "Runtime capabilities (authoritative for this execution attempt):",
    `- Callable tools: ${tools.length ? tools.join(", ") : "none"}.`,
    `- Workspace write access: ${workspaceWrite ? "enabled" : "disabled"}.`,
    "The callable tools above are present in this request as function definitions. They supersede any prior Agent narrative.",
    "Do not claim a listed tool is unavailable without first attempting the appropriate tool call. Do not treat free-form text from an earlier attempt as execution evidence.",
  ].join("\n");
}

function completionFeedbackPrompt(feedback: unknown): string {
  if (!isPlainObject(feedback)) return "";
  // Previous model prose is untrusted narrative. Preserve only the Control
  // Plane's structured completion assessment for the next attempt.
  const structured = {
    attempt: typeof feedback.attempt === "number" ? feedback.attempt : null,
    max_attempts: typeof feedback.max_attempts === "number" ? feedback.max_attempts : null,
    issues: Array.isArray(feedback.issues) ? feedback.issues.filter((item): item is string => typeof item === "string") : [],
    missing_artifacts: Array.isArray(feedback.missing_artifacts)
      ? feedback.missing_artifacts.filter((item): item is string => typeof item === "string")
      : [],
  };
  return `\n\nCompletion contract feedback from the previous attempt (authoritative structured assessment; previous Agent prose is intentionally excluded):\n${JSON.stringify(structured, null, 2)}\nContinue the actual work now. Resolve every missing item before returning; do not merely announce what you will do.`;
}

function workspaceOwnerSessionIdForDag(dag: AgentDagRecord): string {
  const owner = getSession(dag.session_id)?.metadata?.coding_workspace_owner_session_id;
  return typeof owner === "string" && owner.trim() ? owner.trim() : dag.session_id;
}

/**
 * Mirrors the governed-Workspace authorization check in conversation-tools:
 * sandboxed writes require an active Desktop-authorized binding with
 * sandbox-write access for the Workspace-owning Session.
 */
function workspaceWriteAuthorizedForDag(dag: AgentDagRecord): boolean {
  const binding = getActiveSessionWorkspaceBinding(workspaceOwnerSessionIdForDag(dag));
  return Boolean(binding && binding.status === "active" && binding.access === "sandbox-write");
}

function nodeNeedsWorkspaceAuthorization(dag: AgentDagRecord, node: AgentDagNode): boolean {
  const task = getAgentTask(dag.workspace_id, node.task_id);
  if (!task) return false;
  if (task.permission_ceiling.autonomy_mode === "review_first") return false;
  return allowedTools(dag, task, node).some((tool) => WRITE_TOOLS.has(tool));
}

function pathParts(path: string): string[] {
  return path
    .trim()
    .replace(/^\$\.?/u, "")
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
}

function valueAtPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of pathParts(path)) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function assignAtPath(target: Record<string, unknown>, path: string, value: unknown, reducer: "replace" | "merge" | "append" = "replace"): void {
  const parts = pathParts(path);
  if (!parts.length) return;
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (!next || typeof next !== "object" || Array.isArray(next)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  const key = parts.at(-1)!;
  if (reducer === "append") {
    const existing = Array.isArray(current[key]) ? current[key] as unknown[] : [];
    current[key] = [...existing, ...(Array.isArray(value) ? value : [value])];
  } else if (reducer === "merge" && value && typeof value === "object" && !Array.isArray(value)) {
    const existing = current[key] && typeof current[key] === "object" && !Array.isArray(current[key]) ? current[key] as Record<string, unknown> : {};
    current[key] = { ...existing, ...(value as Record<string, unknown>) };
  } else {
    current[key] = value;
  }
}

function stateOutputValue(output: Record<string, unknown>, sourcePath: string): unknown {
  const direct = valueAtPath(output, sourcePath);
  if (direct !== undefined) return direct;
  const parts = pathParts(sourcePath);
  const outputIndex = parts.indexOf("output");
  if (outputIndex < 0) return undefined;
  const relativePath = parts.slice(outputIndex + 1).join(".");
  return relativePath ? valueAtPath(output, relativePath) : output;
}

function stateSchemaAllowsTopLevelAlias(dag: AgentDagRecord, key: string): boolean {
  if (!isPlainObject(dag.state_schema) || dag.state_schema.type !== "object") return true;
  const properties = isPlainObject(dag.state_schema.properties) ? dag.state_schema.properties : {};
  return Object.prototype.hasOwnProperty.call(properties, key) || dag.state_schema.additionalProperties !== false;
}

function projectNodeStateOutput(dag: AgentDagRecord, node: AgentDagNode, output: Record<string, unknown>, missingOnly = false): boolean {
  // session_id belongs to the runtime handoff envelope, not the Agent's
  // declared business output. Projecting it through a whole-output (`$`)
  // mapping can violate an otherwise valid additionalProperties=false state
  // contract.
  const { session_id: _sessionId, ...businessOutput } = output;
  let changed = false;
  for (const mapping of node.state_output) {
    if (missingOnly && valueAtPath(dag.state, mapping.target_path) !== undefined) continue;
    const value = stateOutputValue(businessOutput, mapping.source_path);
    if (value === undefined) continue;
    assignAtPath(dag.state, mapping.target_path, value, mapping.reducer);
    changed = true;
  }
  return changed;
}

function reconcileCompletedNodeState(dag: AgentDagRecord): boolean {
  let changed = false;
  for (const node of dag.nodes.filter((item) => item.status === "completed" && item.state_output.length)) {
    const task = getAgentTask(dag.workspace_id, node.task_id);
    let output = valueAtPath(dag.state, `nodes.${node.node_id}.output`);
    const hasMissingTarget = node.state_output.some((mapping) => valueAtPath(dag.state, mapping.target_path) === undefined);
    if (hasMissingTarget && task) {
      const result = listAgentResults(task.task_id).at(-1) || null;
      const repaired = result ? parseJsonObject(result.summary) || parseExpectedOutput(result.summary, task.expected_output) : null;
      if (repaired) {
        const current = output && typeof output === "object" && !Array.isArray(output) ? output as Record<string, unknown> : {};
        output = { ...current, ...repaired };
        assignAtPath(dag.state, `nodes.${node.node_id}.output`, output);
        changed = true;
      }
    }
    if (!output || typeof output !== "object" || Array.isArray(output)) continue;
    changed = projectNodeStateOutput(dag, node, output as Record<string, unknown>, true) || changed;
  }
  if (changed) dag.state_revision += 1;
  return changed;
}

function evaluateCondition(condition: AgentDagCondition | null, state: Record<string, unknown>): boolean {
  if (!condition) return true;
  const actual = valueAtPath(state, condition.path);
  if (condition.operator === "exists") return actual !== undefined && actual !== null;
  if (condition.operator === "truthy") return Boolean(actual);
  if (condition.operator === "equals") return JSON.stringify(actual) === JSON.stringify(condition.value);
  if (condition.operator === "not_equals") return JSON.stringify(actual) !== JSON.stringify(condition.value);
  if (condition.operator === "contains") {
    if (Array.isArray(actual)) return actual.some((item) => JSON.stringify(item) === JSON.stringify(condition.value));
    return typeof actual === "string" && actual.includes(String(condition.value ?? ""));
  }
  return false;
}

function edgeConditionEvaluation(
  condition: Record<string, unknown> | null,
  context: EdgeConditionContext,
): EdgeConditionEvaluation {
  if (!condition || !("operator" in condition)) return evaluateEdgeCondition(condition, context);
  const path = typeof condition.path === "string" ? condition.path.trim().replace(/^\$\.?/u, "") : "";
  const operator = typeof condition.operator === "string" ? condition.operator : "";
  if (!path || !["exists", "truthy", "equals", "not_equals", "contains"].includes(operator)) {
    return { matched: false, valid: false, reason: "invalid_legacy_condition", observed_path: null, observed_value: null };
  }
  const contextPath = /^(?:outcome|handoff|error|source|run)\./u.test(path) ? path : `handoff.content.${path}`;
  if (operator === "truthy") {
    const observed = valueAtPath(context, contextPath);
    return { matched: Boolean(observed), valid: true, reason: "legacy_predicate:truthy", observed_path: contextPath, observed_value: observed ?? null };
  }
  return evaluateEdgeCondition({
    path: contextPath,
    op: operator === "equals" ? "eq" : operator === "not_equals" ? "neq" : operator,
    ...(Object.hasOwn(condition, "value") ? { value: condition.value } : {}),
  }, context);
}

function terminalRouteStatus(status: AgentDagNode["status"]): boolean {
  return status === "completed" || status === "blocked" || status === "failed" || status === "skipped" || status === "cancelled";
}

function routeObservedValue(value: unknown): unknown {
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}...[truncated]` : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return `[array:${value.length}]`;
  return "[object]";
}

function sourceRoutingPort(dag: AgentDagRecord, node: AgentDagNode): string {
  if (node.status === "failed") return "failure";
  if (node.status === "skipped") return "skipped";
  if (node.status === "cancelled") return "cancelled";
  // Reviewer verdict is the canonical acceptance signal. A rejected review
  // must never escape through a model-defined output field such as
  // `outcome: success` and accidentally unlock a success-only successor.
  if (node.role === "reviewer" && node.metadata.review_verdict === "rejected") return "blocked";
  const outgoingPorts = dag.edges
    .filter((edge) => edge.from_node_id === node.node_id)
    .map((edge) => edge.from_port.trim().toLowerCase());
  const output = valueAtPath(dag.state, `nodes.${node.node_id}.output`);
  const configuredOutcomePath = typeof node.metadata.outcome_path === "string"
    ? node.metadata.outcome_path.trim()
    : "";
  const outcomePaths = [configuredOutcomePath, "outcome", "route", "decision", "verdict"].filter(Boolean);
  for (const path of outcomePaths) {
    const value = valueAtPath(output, path);
    if (typeof value !== "string") continue;
    const port = value.trim().toLowerCase();
    if (outgoingPorts.includes(port)) return port;
  }
  if (node.status === "blocked") return "blocked";
  if (node.kind === "condition" || node.kind === "branch") {
    const passed = Boolean((node.metadata.control_output as { passed?: unknown } | undefined)?.passed);
    if (!passed) return "false";
    if (outgoingPorts.includes("true")) return "true";
  }
  return "success";
}

function routeDecisionForSource(dag: AgentDagRecord, node: AgentDagNode): AgentDagRouteDecision | null {
  const outgoing = dag.edges.filter((edge) => edge.from_node_id === node.node_id).sort((left, right) => left.priority - right.priority);
  if (!outgoing.length || !terminalRouteStatus(node.status)) return null;
  const sourcePort = sourceRoutingPort(dag, node);
  const content = valueAtPath(dag.state, `nodes.${node.node_id}.output`) ?? node.metadata.control_output ?? null;
  const context: EdgeConditionContext = {
    outcome: {
      status: node.status === "failed"
        ? "failed"
        : node.status === "blocked"
          ? "blocked"
          : node.status === "cancelled"
            ? "cancelled"
            : "completed",
    },
    handoff: { port: sourcePort, content, content_ref: null, summary: null },
    error: node.status === "failed" ? { code: node.metadata.error_code || "agent_node_failed", message: node.metadata.error_message || null } : null,
    source: { node_id: node.node_id, node_run_id: node.node_id, name: node.name, attempt: Number(node.metadata.attempt || 0) },
    run: { run_id: dag.dag_id, status: dag.status },
  };
  const candidates = outgoing.map((edge) => {
    const portMatched = routingPortsMatch(edge.from_port, sourcePort);
    const evaluated = !edge.condition && node.status === "failed" && edge.from_port === "failure"
      ? { matched: true, valid: true, reason: "default_on_failure_port", observed_path: "outcome.status", observed_value: "failed" }
      : edgeConditionEvaluation(edge.condition, context);
    return {
      edge_id: edge.edge_id,
      from_node_id: edge.from_node_id,
      to_node_id: edge.to_node_id,
      from_port: edge.from_port,
      to_port: edge.to_port,
      port_matched: portMatched,
      condition_matched: evaluated.matched,
      condition_valid: evaluated.valid,
      selected: portMatched && evaluated.valid && evaluated.matched,
      reason: !portMatched ? "port_mismatch" : evaluated.reason,
      observed_path: evaluated.observed_path,
      observed_value: routeObservedValue(evaluated.observed_value),
    };
  });
  const selectedEdgeIds = candidates.filter((candidate) => candidate.selected).map((candidate) => candidate.edge_id);
  return {
    source_node_id: node.node_id,
    source_status: node.status,
    source_execution_generation: Number(node.metadata.execution_generation || 0),
    source_port: sourcePort,
    state_revision: dag.state_revision,
    candidates,
    selected_edge_ids: selectedEdgeIds,
    reason: selectedEdgeIds.length ? "route_selected" : "no_matching_edge",
  };
}

function latestRouteEvents(dag: AgentDagRecord): Map<string, AgentDagEventRecord<AgentDagRouteDecision>> {
  const result = new Map<string, AgentDagEventRecord<AgentDagRouteDecision>>();
  for (const event of listLatestAgentDagRouteEvents({ workspaceId: dag.workspace_id, dagId: dag.dag_id })) {
    result.set(event.node_id, event);
  }
  return result;
}

function persistResolvedRoutes(dag: AgentDagRecord): Map<string, AgentDagEventRecord<AgentDagRouteDecision>> {
  const latest = latestRouteEvents(dag);
  for (const node of dag.nodes) {
    const decision = routeDecisionForSource(dag, node);
    if (!decision) continue;
    const existing = latest.get(node.node_id);
    if (existing?.payload.source_status === decision.source_status
      && existing.payload.source_execution_generation === decision.source_execution_generation) continue;
    const event = appendAgentDagRouteDecision({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      decision,
      idempotencyKey: `route:${node.node_id}:${decision.source_execution_generation}:${decision.source_status}`,
      fence: activeLeaseFence(dag.dag_id),
    });
    latest.set(node.node_id, event);
    if (decision.selected_edge_ids.length && (node.status === "failed" || node.status === "blocked")) {
      node.metadata = node.status === "failed"
        ? { ...node.metadata, failure_routed: true, failure_route_event_id: event.event_id }
        : { ...node.metadata, block_routed: true, block_route_event_id: event.event_id };
    }
  }
  return latest;
}

function explicitRouteState(
  dag: AgentDagRecord,
  node: AgentDagNode,
  routeEvents: Map<string, AgentDagEventRecord<AgentDagRouteDecision>>,
): { explicit: boolean; satisfied: boolean; resolved: boolean } {
  const incoming = dag.edges.filter((edge) => edge.to_node_id === node.node_id);
  if (!incoming.length) return { explicit: false, satisfied: false, resolved: false };
  const sourceIds = [...new Set(incoming.map((edge) => edge.from_node_id))];
  const dependencies = new Set(node.depends_on);
  if (sourceIds.length !== dependencies.size || sourceIds.some((sourceId) => !dependencies.has(sourceId))) {
    // Fanout currently expands depends_on before all conditional edges can be
    // materialized. Keep the legacy fallback visible until fanout clones the
    // complete edge topology.
    appendAgentDagEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: node.node_id,
      stateRevision: dag.state_revision,
      type: "route.degraded",
      payload: {
        reason: "explicit_edges_do_not_match_dependencies",
        edge_source_node_ids: sourceIds,
        dependency_node_ids: [...dependencies],
      },
      idempotencyKey: `route.degraded:${node.node_id}:${dag.state_revision}:${[...dependencies].sort().join(",")}`,
      fence: activeLeaseFence(dag.dag_id),
    });
    return { explicit: false, satisfied: false, resolved: false };
  }
  const resolved = sourceIds.every((sourceId) => {
    const event = routeEvents.get(sourceId);
    if (!event) return false;
    // A blocked source without a matching blocked route is waiting for
    // intervention, not terminally routed. Keep its successors queued so a
    // Human Gate or other recovery can later publish the real outcome port.
    return event.payload.source_status !== "blocked" || event.payload.selected_edge_ids.length > 0;
  });
  const selected = incoming.filter((edge) => routeEvents.get(edge.from_node_id)?.payload.selected_edge_ids.includes(edge.edge_id));
  const selectedSources = new Set(selected.map((edge) => edge.from_node_id));
  const satisfied = node.join_policy === "any"
    ? selected.length >= 1
    : node.join_policy === "quorum"
      ? selectedSources.size >= (node.join_quorum || sourceIds.length)
      : resolved && selectedSources.size === sourceIds.length;
  return { explicit: true, satisfied, resolved };
}

function retryNotBefore(node: AgentDagNode): number {
  const value = typeof node.metadata.retry_not_before === "string"
    ? Date.parse(node.metadata.retry_not_before)
    : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

function isRetryableNodeFailure(errorCode: string): boolean {
  if (!errorCode) return true;
  if (/cancel|abort|rejected/iu.test(errorCode)) return false;
  if (/budget|contract|schema|permission|unauthori[sz]ed|forbidden|invalid|missing|not_found|unavailable_tool|role_binding/iu.test(errorCode)) return false;
  return true;
}

const PROVIDER_CONFIGURATION_BLOCK_CODES = new Set([
  "conversation_provider_unavailable",
  "agent_provider_unavailable",
  "agent_provider_unverified",
  "agent_provider_credential_missing",
  "agent_model_required",
  "agent_model_unavailable",
  "agent_binding_drift",
  "provider_connection_not_ready",
  "provider_usage_blocked",
]);

const PROVIDER_ACCESS_BLOCK_PATTERN = /(?:access_terminated_error|insufficient_quota|usage limit|billing cycle|quota (?:is )?(?:exhausted|depleted)|purchase extra usage|upgrade your plan)/iu;

function isProviderUsageBlock(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  return PROVIDER_ACCESS_BLOCK_PATTERN.test(message);
}

export function isProviderConfigurationBlock(error: unknown): boolean {
  const code = typeof (error as { code?: unknown } | null)?.code === "string"
    ? String((error as { code: string }).code)
    : "";
  return PROVIDER_CONFIGURATION_BLOCK_CODES.has(code) || isProviderUsageBlock(error);
}

export function classifyAgentDagExecutionFailure(input: {
  cancelled: boolean;
  workspaceRuntimeErrorCode?: string | null;
  timedOut: boolean;
  error: unknown;
}): {
  errorCode: string;
  disposition: "cancelled" | "lease_lost" | "workspace_runtime" | "timeout" | "provider_configuration" | "failed";
} {
  if (input.cancelled) return { errorCode: "agent_dag_cancelled", disposition: "cancelled" };
  if ((input.error as { code?: unknown } | null)?.code === "agent_dag_lease_lost") {
    return { errorCode: "agent_dag_lease_lost", disposition: "lease_lost" };
  }
  if (input.workspaceRuntimeErrorCode) {
    return { errorCode: input.workspaceRuntimeErrorCode, disposition: "workspace_runtime" };
  }
  if (input.timedOut) return { errorCode: "agent_task_timeout", disposition: "timeout" };
  const rawErrorCode = typeof (input.error as { code?: unknown } | null)?.code === "string"
    ? String((input.error as { code: string }).code)
    : "subagent_execution_failed";
  const providerUsageBlocked = isProviderUsageBlock(input.error);
  return {
    errorCode: providerUsageBlocked ? "provider_usage_blocked" : rawErrorCode,
    disposition: isProviderConfigurationBlock(input.error) ? "provider_configuration" : "failed",
  };
}

async function waitForRetryWindow(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason || new Error("Agent DAG was cancelled."));
      return;
    }
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason || new Error("Agent DAG was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const candidates = [text.trim(), ...(text.match(/```(?:json)?\s*([\s\S]*?)```/giu) || []).map((block) => block.replace(/^```(?:json)?\s*/iu, "").replace(/```$/u, "").trim())];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Continue to the next structured candidate.
    }
  }
  const objectMatch = text.match(/\{[\s\S]*\}/u)?.[0];
  if (!objectMatch) return null;
  try {
    const parsed = JSON.parse(objectMatch) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function parseStrictJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function parseExpectedOutput(text: string, expectedOutput: Record<string, unknown>): Record<string, unknown> | null {
  const keys = Object.keys(expectedOutput);
  if (keys.length !== 1) return null;
  const key = keys[0]!;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const candidates = [
    ...(text.match(/```(?:json)?\s*([\s\S]*?)```/giu) || []).map((block) => block.replace(/^```(?:json)?\s*/iu, "").replace(/```$/u, "").trim()),
    text.trim(),
  ];
  const pattern = new RegExp(`"${escapedKey}"\\s*:\\s*"([\\s\\S]*)"\\s*\\}\\s*$`, "u");
  for (const candidate of candidates) {
    const match = candidate.match(pattern);
    if (!match) continue;
    const value = match[1]!
      .replace(/\\n/gu, "\n")
      .replace(/\\r/gu, "\r")
      .replace(/\\t/gu, "\t")
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, "\\");
    if (value.trim()) return { [key]: value };
  }
  return null;
}

function parseReviewerOutput(summary: string): { output: Record<string, unknown>; verdict: AgentReviewerVerdict } | null {
  const trimmed = summary.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu)?.[1]?.trim() || null;
  const parsed = parseStrictJsonObject(trimmed) || (fenced ? parseStrictJsonObject(fenced) : null);
  if (!parsed || (parsed.verdict !== "accepted" && parsed.verdict !== "rejected")) return null;
  if (!Array.isArray(parsed.criteria) || !Array.isArray(parsed.issues) || !Array.isArray(parsed.required_revisions)) return null;
  const criteria = parsed.criteria.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (typeof row.name !== "string" || typeof row.passed !== "boolean" || typeof row.detail !== "string") return [];
    return [{ name: row.name, passed: row.passed, detail: row.detail }];
  });
  if (criteria.length !== parsed.criteria.length || parsed.issues.some((item) => typeof item !== "string") || parsed.required_revisions.some((item) => typeof item !== "string")) return null;
  return {
    output: parsed,
    verdict: {
      verdict: parsed.verdict,
      criteria,
      issues: parsed.issues as string[],
      required_revisions: parsed.required_revisions as string[],
    },
  };
}

function successfulDependencyStatus(status: AgentDagNode["status"]): boolean {
  return status === "completed";
}

function assertExecutionEvidence(task: AgentTaskRecord, sessionId: string, output: Record<string, unknown>): void {
  const allowed = new Set(task.permission_ceiling.allowed_tools);
  const actions = listConversationActions(sessionId);
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { code: "agent_execution_evidence_missing" });
  };

  if (allowed.has("workspace_apply_operations") && Array.isArray(output.files)) {
    if (!output.files.length) {
      fail(`Node ${task.title} declared file output but returned no files.`);
    }
    const wroteWorkspace = actions.some((action) => action.tool_name === "workspace_apply_operations" && action.status === "succeeded");
    if (!wroteWorkspace) {
      fail(`Node ${task.title} reported files without a successful workspace_apply_operations action.`);
    }
  }

  const requiresCommandEvidence = allowed.has("workspace_run_command")
    && [...(task.acceptance_criteria || []), ...(task.verification_steps || [])].some((item) => /\b(?:run|command|execute)\b/iu.test(item));
  if (requiresCommandEvidence) {
    const ranCommand = actions.some((action) =>
      action.tool_name === "workspace_run_command" &&
      action.status === "succeeded" &&
      action.result?.ok === true &&
      action.result?.exit_code === 0,
    );
    if (!ranCommand) {
      fail(`Node ${task.title} requires command evidence but no workspace_run_command action succeeded.`);
    }
  }
}

interface NodeCompletionAssessment {
  satisfied: boolean;
  blocked: boolean;
  failed: boolean;
  issues: string[];
  expected_artifacts: string[];
  missing_artifacts: string[];
}

function semanticResultFailure(value: unknown, summary: string): { status: "blocked" | "failed"; reason: string } | null {
  const records: Record<string, unknown>[] = [];
  const visit = (candidate: unknown, depth = 0): void => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || depth > 3) return;
    const record = candidate as Record<string, unknown>;
    records.push(record);
    for (const key of ["verification", "result", "outcome", "completion", "assessment"]) {
      visit(record[key], depth + 1);
    }
  };
  visit(value);
  for (const record of records) {
    if (record.blocked === true) return { status: "blocked", reason: "Worker returned blocked=true." };
    const explicitStatus = [record.status, record.outcome, record.result_status, record.verification_status]
      .find((item): item is string => typeof item === "string" && item.trim().length > 0)
      ?.trim().toLowerCase();
    if (explicitStatus && ["blocked", "waiting", "waiting_human", "cannot_complete"].includes(explicitStatus)) {
      return { status: "blocked", reason: `Worker returned status=${explicitStatus}.` };
    }
    if (explicitStatus && ["failed", "failure", "error", "rejected"].includes(explicitStatus)) {
      return { status: "failed", reason: `Worker returned status=${explicitStatus}.` };
    }
    if (record.success === false || record.ok === false) {
      return { status: "failed", reason: "Worker returned an explicit unsuccessful result." };
    }
  }
  const fallbackTextEnvelope = records.length === 1
    && Object.keys(records[0]!).every((key) => key === "text")
    && records[0]!.text === summary;
  // A schema-valid structured result may discuss blockers, missing evidence,
  // or work it could not validate as findings. Those narrative fields are not
  // control signals. Only use prose heuristics for the legacy text envelope;
  // structured workers must declare status/outcome/blocked/success explicitly.
  if (records.length > 0 && !fallbackTextEnvelope) return null;
  const text = summary.replace(/\s+/gu, " ").trim();
  if (/\b(?:status|outcome)\s*[:=\-]\s*failed\b/iu.test(text)) {
    return { status: "failed", reason: "Worker narrative explicitly reports a failed outcome." };
  }
  if (
    /\b(?:status|outcome)\s*[:=\-]\s*blocked\b/iu.test(text) ||
    /\b(?:verification|validation|task|execution)(?:\s+is|\s+was)?\s+(?:complete\s+and\s+)?blocked\b/iu.test(text) ||
    /\b(?:cannot|unable\s+to)\s+(?:validate|verify|complete|proceed)\b/iu.test(text) ||
    /\brequired\b.{0,120}\b(?:is|are)\s+not\s+(?:present|available)\b/iu.test(text) ||
    /\bunavailable\b.{0,120}\bprevent(?:s|ed|ing)?\b/iu.test(text)
  ) {
    return { status: "blocked", reason: "Worker narrative explicitly reports a blocked outcome." };
  }
  return null;
}

function normalizedDeliverableName(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/\.(?:pdf|docx?|xlsx?|pptx?|csv|md|txt|json|zip)$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function artifactMatchesDeliverable(artifact: AgentArtifactReference, expected: string): boolean {
  const expectedName = normalizedDeliverableName(expected);
  const artifactName = normalizedDeliverableName(artifact.name || "");
  if (expectedName && artifactName && (artifactName.includes(expectedName) || expectedName.includes(artifactName))) return true;
  const lowered = expected.toLocaleLowerCase();
  const extension = String(artifact.name || "").toLocaleLowerCase().match(/\.([a-z0-9]+)$/u)?.[1] || "";
  const mimeType = String(artifact.mime_type || "").toLocaleLowerCase();
  if (/\bpdf\b/u.test(lowered)) return extension === "pdf" || mimeType.includes("pdf");
  if (/\b(?:excel|xlsx?|spreadsheet)\b/u.test(lowered)) return ["xls", "xlsx", "csv"].includes(extension) || mimeType.includes("spreadsheet") || mimeType.includes("excel") || mimeType.includes("csv");
  if (/\b(?:word|docx?|document)\b/u.test(lowered)) return ["doc", "docx"].includes(extension) || mimeType.includes("wordprocessingml") || mimeType.includes("msword");
  if (/\b(?:powerpoint|pptx?|slides?)\b/u.test(lowered)) return ["ppt", "pptx"].includes(extension) || mimeType.includes("presentation");
  return false;
}

function missingExpectedArtifacts(expected: string[], artifacts: AgentArtifactReference[]): string[] {
  const available = [...artifacts];
  const missing: string[] = [];
  for (const deliverable of expected) {
    const index = available.findIndex((artifact) => artifactMatchesDeliverable(artifact, deliverable));
    if (index >= 0) available.splice(index, 1);
    else missing.push(deliverable);
  }
  return missing;
}

function completionAttemptLimit(dag: AgentDagRecord, node: AgentDagNode, task: AgentTaskRecord): number {
  const configured = Number(node.metadata.max_completion_attempts ?? task.context.max_completion_attempts);
  if (Number.isInteger(configured) && configured > 0) return Math.max(1, Math.min(12, configured));
  const budgetDerived = Math.ceil(task.budget.max_tool_rounds / 4);
  return Math.max(2, Math.min(8, budgetDerived, dag.policy.max_total_agent_runs));
}

function assessNodeCompletion(input: {
  result: ConversationStreamTurnResult;
  task: AgentTaskRecord;
  summary: string;
  structuredOutput: unknown;
  artifacts: AgentArtifactReference[];
  sessionId: string;
}): NodeCompletionAssessment {
  // Legacy/in-process turn handlers may only return the response envelope.
  // Reconstruct the same completion contract used by the Provider so a child
  // turn that merely announces future work is continued instead of being
  // recorded as a terminal result.
  const completionContract = input.result.providerEvidence?.completion_contract || completionContractForReply({
    text: input.summary,
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
    durableOrchestrationContext: false,
  });
  const expectedArtifacts = expectedContractArtifacts(input.task.expected_output);
  const missingArtifacts = missingExpectedArtifacts(expectedArtifacts, input.artifacts);
  const issues: string[] = [];
  const semanticFailure = semanticResultFailure(input.structuredOutput, input.summary);
  if (semanticFailure) issues.push(semanticFailure.reason);
  if (completionContract && completionContract.status !== "satisfied") issues.push(completionContract.reason);
  if (missingArtifacts.length) issues.push(`Missing required deliverables: ${missingArtifacts.join(", ")}.`);

  const allowed = new Set(input.task.permission_ceiling.allowed_tools);
  const objective = `${input.task.title}\n${input.task.objective}\n${(input.task.acceptance_criteria || []).join("\n")}`;
  const requiresWebEvidence = /(?:research|investigate|compare|survey|latest|current|调研|研究|搜索|检索|竞品|最新)/iu.test(objective)
    && ["web_search", "web_fetch", "browser_navigate", "browser_snapshot"].some((tool) => allowed.has(tool));
  if (requiresWebEvidence) {
    const webActions = listConversationActions(input.sessionId).filter((action) =>
      ["web_search", "web_fetch", "browser_navigate", "browser_snapshot"].includes(action.tool_name) && action.status === "succeeded",
    );
    if (!webActions.length) issues.push("The task requires web research, but no successful web evidence was recorded.");
  }

  return {
    satisfied: issues.length === 0,
    blocked: completionContract?.status === "blocked" || semanticFailure?.status === "blocked",
    failed: semanticFailure?.status === "failed",
    issues,
    expected_artifacts: expectedArtifacts,
    missing_artifacts: missingArtifacts,
  };
}

function compactEvidenceValue(value: unknown, depth = 0): unknown {
  if (depth >= 6) return "[depth limit]";
  if (typeof value === "string") return value.length > 8_000 ? `${value.slice(0, 8_000)}\n...[truncated]` : value;
  if (Array.isArray(value)) return value.slice(0, 80).map((item) => compactEvidenceValue(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 100).map(([key, child]) => [key, compactEvidenceValue(child, depth + 1)]));
}

function actionArgumentsForEvidence(action: ReturnType<typeof listConversationActions>[number]): Record<string, unknown> {
  if (action.tool_name === "workspace_apply_operations") {
    const operations = Array.isArray(action.arguments.operations) ? action.arguments.operations : [];
    return {
      idempotency_key: action.arguments.idempotency_key || null,
      operations: operations.map((operation) => {
        if (!operation || typeof operation !== "object" || Array.isArray(operation)) return operation;
        const row = operation as Record<string, unknown>;
        return {
          kind: row.kind || null,
          path: row.path || null,
          from: row.from || null,
          to: row.to || null,
          content_bytes: typeof row.content === "string" ? Buffer.byteLength(row.content, "utf8") : null,
        };
      }),
    };
  }
  if (action.tool_name === "workspace_run_command") {
    return {
      idempotency_key: action.arguments.idempotency_key || null,
      command: action.arguments.command || null,
      args: action.arguments.args || [],
      cwd: action.arguments.cwd || ".",
      timeout_seconds: action.arguments.timeout_seconds || null,
      network: action.arguments.network || null,
    };
  }
  return compactEvidenceValue(action.arguments) as Record<string, unknown>;
}

interface WorkspaceRecoveryEvidence {
  failed_action: {
    action_id: string;
    tool_name: string;
    error_code: string;
  };
  successful_actions: Array<{
    action_id: string;
    tool_name: string;
    idempotency_key: string | null;
    arguments: Record<string, unknown>;
  }>;
}

function workspaceFailureForSession(
  sessionId: string,
  errorCodes: ReadonlySet<string>,
): WorkspaceRecoveryEvidence | null {
  const actions = listConversationActions(sessionId);
  const failedAction = [...actions].reverse().find((action) =>
    typeof action.error_code === "string" && errorCodes.has(action.error_code)
  );
  if (!failedAction || !failedAction.error_code) return null;
  return {
    failed_action: {
      action_id: failedAction.action_id,
      tool_name: failedAction.tool_name,
      error_code: failedAction.error_code,
    },
    successful_actions: actions.filter((action) =>
      action.status === "succeeded" && WRITE_TOOLS.has(action.tool_name)
    ).map((action) => ({
      action_id: action.action_id,
      tool_name: action.tool_name,
      idempotency_key: action.idempotency_key || null,
      arguments: actionArgumentsForEvidence(action),
    })),
  };
}

function workspaceRuntimeFailureForSession(sessionId: string): WorkspaceRecoveryEvidence | null {
  return workspaceFailureForSession(sessionId, RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES);
}

function latestWorkspaceRuntimeFailureForTask(taskId: string): WorkspaceRecoveryEvidence | null {
  for (const result of [...listAgentResults(taskId)].reverse()) {
    const sessionId = typeof result.output.session_id === "string" ? result.output.session_id : null;
    if (!sessionId) continue;
    const failure = workspaceRuntimeFailureForSession(sessionId);
    if (failure) return failure;
  }
  return null;
}

function executionEvidenceForSession(sessionId: string): Record<string, unknown> {
  const actions = listConversationActions(sessionId);
  return {
    session_id: sessionId,
    action_count: actions.length,
    actions: actions.map((action) => ({
      action_id: action.action_id,
      tool_name: action.tool_name,
      status: action.status,
      executor: action.executor,
      risk_level: action.risk_level,
      arguments: actionArgumentsForEvidence(action),
      result: compactEvidenceValue(action.result),
      error_code: action.error_code,
      completed_at: action.completed_at,
    })),
  };
}

function upstreamNodes(dag: AgentDagRecord, node: AgentDagNode): AgentDagNode[] {
  const collected = new Map<string, AgentDagNode>();
  const visit = (candidate: AgentDagNode): void => {
    for (const dependencyId of candidate.depends_on) {
      const dependency = dag.nodes.find((item) => item.node_id === dependencyId);
      if (!dependency || collected.has(dependency.node_id)) continue;
      visit(dependency);
      collected.set(dependency.node_id, dependency);
    }
  };
  visit(node);
  return [...collected.values()];
}

function reviewerEvidenceBundle(dag: AgentDagRecord, node: AgentDagNode): Record<string, unknown> {
  return {
    dag_id: dag.dag_id,
    evidence_snapshot_revision: dag.state_revision,
    revision_semantics: "This revision identifies when the evidence bundle was assembled. It naturally advances after upstream nodes complete; an upstream result may cite an earlier revision without being stale or invalid.",
    upstream_nodes: upstreamNodes(dag, node).map((upstream) => {
      const upstreamTask = getAgentTask(dag.workspace_id, upstream.task_id);
      const result = upstreamTask ? listAgentResults(upstreamTask.task_id).at(-1) || null : null;
      const sessionId = typeof result?.output.session_id === "string" ? result.output.session_id : null;
      const controlResult = upstream.metadata.control_output
        ? {
            result_id: `control:${upstream.node_id}`,
            status: upstream.status,
            summary: `${upstream.kind} control step completed.`,
            output: compactEvidenceValue(upstream.metadata.control_output),
            artifact_refs: [],
            verification: { status: "control_plane_verified" },
          }
        : null;
      return {
        node_id: upstream.node_id,
        node_name: upstream.name,
        node_status: upstream.status,
        task_id: upstream.task_id,
        task_status: upstreamTask?.status || null,
        acceptance_criteria: upstreamTask?.acceptance_criteria || [],
        verification_steps: upstreamTask?.verification_steps || [],
        result: result ? {
          result_id: result.result_id,
          status: result.status,
          summary: compactEvidenceValue(result.summary),
          output: compactEvidenceValue(result.output),
          artifact_refs: compactEvidenceValue(result.artifact_refs),
          verification: compactEvidenceValue(result.verification),
        } : controlResult,
        execution: sessionId ? executionEvidenceForSession(sessionId) : null,
      };
    }),
  };
}

function dependencyResultBundle(dag: AgentDagRecord, node: AgentDagNode): Record<string, unknown> {
  return {
    dag_id: dag.dag_id,
    state_revision: dag.state_revision,
    dependencies: node.depends_on.map((dependencyId) => {
      const dependency = dag.nodes.find((candidate) => candidate.node_id === dependencyId) || null;
      const task = dependency ? getAgentTask(dag.workspace_id, dependency.task_id) : null;
      const result = task ? listAgentResults(task.task_id).at(-1) || null : null;
      return {
        node_id: dependencyId,
        node_name: dependency?.name || null,
        node_status: dependency?.status || null,
        result: result ? {
          result_id: result.result_id,
          status: result.status,
          summary: compactEvidenceValue(result.summary),
          output: compactEvidenceValue(result.output),
          artifact_refs: compactEvidenceValue(result.artifact_refs),
        } : dependency?.metadata.control_output
          ? { status: dependency.status, output: compactEvidenceValue(dependency.metadata.control_output) }
          : null,
      };
    }),
  };
}

function reviewedTaskIds(task: AgentTaskRecord | null | undefined): string[] {
  if (!task) return [];
  const multiple = Array.isArray(task.context.review_task_ids)
    ? task.context.review_task_ids.filter((taskId): taskId is string => typeof taskId === "string" && Boolean(taskId.trim()))
    : [];
  const legacy = typeof task.context.review_task_id === "string" && task.context.review_task_id.trim()
    ? [task.context.review_task_id]
    : [];
  return [...new Set([...multiple, ...legacy])];
}

type AgentEvidenceMode = "simulated" | "live_verified" | "mixed";

function agentEvidenceMode(value: unknown): AgentEvidenceMode {
  return value === "simulated" || value === "live_verified" ? value : "mixed";
}

function dagCompletionIssues(dag: AgentDagRecord): string[] {
  const issues: string[] = [];
  const allArtifacts: AgentArtifactReference[] = [];
  for (const node of dag.nodes.filter((candidate) => requiresAgentExecution(candidate) && candidate.status === "completed")) {
    if (node.metadata.completion_partial_accepted === true || node.metadata.loop_partial_accepted === true) continue;
    const result = listAgentResults(node.task_id).at(-1) || null;
    if (!result) {
      issues.push(`${node.name} has no persisted AgentResult.`);
      continue;
    }
    allArtifacts.push(...result.artifact_refs);
    if (result.status !== "completed") issues.push(`${node.name} returned ${result.status}, not a completed result.`);
    if (result.verification.status === "rejected") issues.push(`${node.name} failed its completion verification.`);
    if (node.reviewer_node_id && result.verification.status !== "verified") issues.push(`${node.name} has not been accepted by its Reviewer.`);
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const expectedArtifacts = task ? expectedContractArtifacts(task.expected_output) : [];
    const missingArtifacts = missingExpectedArtifacts(expectedArtifacts, result.artifact_refs);
    if (missingArtifacts.length) issues.push(`${node.name} is missing required deliverables: ${missingArtifacts.join(", ")}.`);
  }
  const missionDeliverables = dag.execution_contract?.deliverables || [];
  const missingMissionDeliverables = missingExpectedArtifacts(missionDeliverables, allArtifacts);
  if (missingMissionDeliverables.length) issues.push(`The Mission is missing required deliverables: ${missingMissionDeliverables.join(", ")}.`);
  return [...new Set(issues)];
}

function appendDagNodeEvent(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  type: AgentDagEventType;
  payload?: Record<string, unknown>;
  idempotencySuffix?: string;
}): AgentDagEventRecord {
  const generation = Number(input.node.metadata.execution_generation || 0);
  return appendAgentDagEvent({
    workspaceId: input.dag.workspace_id,
    dagId: input.dag.dag_id,
    nodeId: input.node.node_id,
    stateRevision: input.dag.state_revision,
    type: input.type,
    payload: { execution_generation: generation, ...(input.payload || {}) },
    idempotencyKey: `${input.type}:${input.node.node_id}:${generation}${input.idempotencySuffix ? `:${input.idempotencySuffix}` : ""}`,
    fence: activeLeaseFence(input.dag.dag_id),
  });
}

function nodeExecutionInput(dag: AgentDagRecord, node: AgentDagNode, task: AgentTaskRecord): Record<string, unknown> {
  return {
    state_revision: dag.state_revision,
    state_input: Object.fromEntries(Object.entries(node.state_input).map(([name, statePath]) => [name, valueAtPath(dag.state, statePath)])),
    mission_inputs: isPlainObject(task.context.mission_inputs) ? task.context.mission_inputs : {},
    dependency_results: node.depends_on.length ? dependencyResultBundle(dag, node) : { dag_id: dag.dag_id, state_revision: dag.state_revision, dependencies: [] },
    human_gate_response: valueAtPath(dag.state, `human_gates.${node.node_id}`) ?? null,
  };
}

function captureDagNodeEvidence(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  kind: "input" | "output";
  value: unknown;
}): AgentDagEventRecord {
  const evidence = captureAgentDagEvidence({
    workspaceId: input.dag.workspace_id,
    dagId: input.dag.dag_id,
    nodeId: input.node.node_id,
    kind: input.kind,
    value: input.value,
  });
  return appendDagNodeEvent({
    dag: input.dag,
    node: input.node,
    type: input.kind === "input" ? "node.input.captured" : "node.output.captured",
    payload: { evidence },
  });
}

function resolvedDependencyStatus(status: AgentDagNode["status"]): boolean {
  // An unrouted blocked node is still waiting for intervention and must not
  // resolve ordinary dependency joins. Explicit blocked/outcome edges are
  // resolved through explicitRouteState instead.
  return status === "completed" || status === "skipped" || status === "failed" || status === "cancelled";
}

function dependenciesSatisfied(dag: AgentDagRecord, node: AgentDagNode): boolean {
  if (!node.depends_on.length) return true;
  const dependencies = node.depends_on.map((dependency) => dag.nodes.find((candidate) => candidate.node_id === dependency)).filter(Boolean) as AgentDagNode[];
  const completed = dependencies.filter((dependency) => successfulDependencyStatus(dependency.status)).length;
  if (node.join_policy === "any") return completed >= 1;
  if (node.join_policy === "quorum") return completed >= (node.join_quorum || dependencies.length);
  return completed === dependencies.length;
}

function dependenciesResolved(dag: AgentDagRecord, node: AgentDagNode): boolean {
  if (!node.depends_on.length) return true;
  const dependencies = node.depends_on
    .map((dependency) => dag.nodes.find((candidate) => candidate.node_id === dependency))
    .filter(Boolean) as AgentDagNode[];
  return dependencies.length === node.depends_on.length
    && dependencies.every((dependency) => resolvedDependencyStatus(dependency.status));
}

function requiresAgentExecution(node: AgentDagNode): boolean {
  return node.kind === "agent_task" || node.kind === "reviewer" || node.kind === "repeat_until" || node.kind === "review_loop" || node.kind === "subworkflow";
}

interface ControlledLoopRuntimeState {
  iteration: number;
  tokens: number;
  estimated_cost_usd: number;
  runtime_seconds: number;
  tool_rounds: number;
  no_progress_count: number;
  repeated_tool_call_count: number;
  last_output_digest: string | null;
  action_signature_counts: Record<string, number>;
  limit_reason: string | null;
}

function controlledLoopConfig(node: AgentDagNode): AgentDagLoopConfig | null {
  return node.kind === "repeat_until" || node.kind === "review_loop" ? node.loop : null;
}

function controlledLoopState(node: AgentDagNode): ControlledLoopRuntimeState {
  const raw = node.metadata.controlled_loop;
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const counts = value.action_signature_counts && typeof value.action_signature_counts === "object" && !Array.isArray(value.action_signature_counts)
    ? value.action_signature_counts as Record<string, number>
    : {};
  return {
    iteration: Math.max(0, Number(value.iteration || 0)),
    tokens: Math.max(0, Number(value.tokens || 0)),
    estimated_cost_usd: Math.max(0, Number(value.estimated_cost_usd || 0)),
    runtime_seconds: Math.max(0, Number(value.runtime_seconds || 0)),
    tool_rounds: Math.max(0, Number(value.tool_rounds || 0)),
    no_progress_count: Math.max(0, Number(value.no_progress_count || 0)),
    repeated_tool_call_count: Math.max(0, Number(value.repeated_tool_call_count || 0)),
    last_output_digest: typeof value.last_output_digest === "string" ? value.last_output_digest : null,
    action_signature_counts: { ...counts },
    limit_reason: typeof value.limit_reason === "string" ? value.limit_reason : null,
  };
}

function loopUsage(result: ConversationStreamTurnResult, content: string, summary: string, task: AgentTaskRecord): { tokens: number; estimatedCostUsd: number } {
  const evidence = result.providerEvidence;
  const reportedInput = evidence?.usage.input_tokens;
  const reportedOutput = evidence?.usage.output_tokens;
  const inputTokens = typeof reportedInput === "number" ? reportedInput : Math.ceil(content.length / 4);
  const outputTokens = typeof reportedOutput === "number" ? reportedOutput : Math.ceil(summary.length / 4);
  const usage: UsageSummary = {
    availability: evidence ? "partial" : "unavailable",
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    total_tokens: inputTokens + outputTokens,
    duration_ms: null,
    turn_count: 1,
    provider_reported_cost: null,
    estimated_cost: null,
  };
  const estimated = estimateUsageCost(usage, evidence?.provider || task.binding_snapshot.provider_id, evidence?.model || task.binding_snapshot.model);
  return {
    tokens: inputTokens + outputTokens,
    estimatedCostUsd: estimated?.currency.toUpperCase() === "USD" ? Math.max(0, Number(estimated.amount_decimal)) : 0,
  };
}

interface AgentRunUsageProjection {
  source: "session_checkpoint_aggregate" | "provider_evidence_fallback";
  input_tokens: number;
  reported_input_tokens: number;
  estimated_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  tool_rounds: number;
  input_token_accounting: "reported" | "estimated" | "mixed" | "unavailable";
  estimated_cost_usd: number | null;
  cost_status: "complete" | "unavailable";
}

function projectedAgentRunUsage(run: AgentRunRecord): AgentRunUsageProjection | null {
  const aggregate = run.session_id ? getTaskCheckpointSessionAggregate(run.session_id, run.workspace_id) : null;
  if (aggregate) {
    const usage: UsageSummary = {
      availability: aggregate.input_token_accounting === "unavailable" ? "unavailable" : "partial",
      input_tokens: aggregate.cumulative_input_tokens,
      output_tokens: aggregate.cumulative_output_tokens,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      total_tokens: aggregate.cumulative_total_tokens,
      duration_ms: null,
      turn_count: aggregate.turn_attempts,
      provider_reported_cost: null,
      estimated_cost: null,
    };
    const estimated = estimateUsageCost(usage, run.binding_snapshot.provider_id, run.binding_snapshot.model);
    const estimatedCostUsd = estimated?.currency.toUpperCase() === "USD"
      ? Math.max(0, Number(estimated.amount_decimal))
      : null;
    return {
      source: "session_checkpoint_aggregate",
      input_tokens: aggregate.cumulative_input_tokens,
      reported_input_tokens: aggregate.cumulative_reported_input_tokens,
      estimated_input_tokens: aggregate.cumulative_estimated_input_tokens,
      output_tokens: aggregate.cumulative_output_tokens,
      total_tokens: aggregate.cumulative_total_tokens,
      tool_rounds: aggregate.tool_rounds,
      input_token_accounting: aggregate.input_token_accounting,
      estimated_cost_usd: estimatedCostUsd,
      cost_status: estimatedCostUsd === null ? "unavailable" : "complete",
    };
  }
  const fallback = run.metadata.usage_summary;
  if (!fallback || typeof fallback !== "object" || Array.isArray(fallback)) return null;
  const value = fallback as Record<string, unknown>;
  return {
    source: "provider_evidence_fallback",
    input_tokens: Math.max(0, Number(value.input_tokens || 0)),
    reported_input_tokens: Math.max(0, Number(value.reported_input_tokens || 0)),
    estimated_input_tokens: Math.max(0, Number(value.estimated_input_tokens || 0)),
    output_tokens: Math.max(0, Number(value.output_tokens || 0)),
    total_tokens: Math.max(0, Number(value.total_tokens || 0)),
    tool_rounds: Math.max(0, Number(value.tool_rounds || 0)),
    input_token_accounting: value.input_token_accounting === "reported" || value.input_token_accounting === "estimated" || value.input_token_accounting === "mixed"
      ? value.input_token_accounting
      : "unavailable",
    estimated_cost_usd: typeof value.estimated_cost_usd === "number" ? Math.max(0, value.estimated_cost_usd) : null,
    cost_status: value.cost_status === "complete" ? "complete" : "unavailable",
  };
}

function reconcileAgentDagUsage(dag: AgentDagRecord): void {
  const nodeIds = new Set(dag.nodes.map((node) => node.node_id));
  const runs = listAgentRuns(dag.workspace_id).filter((run) =>
    run.workflow_run_id === dag.dag_id && Boolean(run.node_run_id) && nodeIds.has(run.node_run_id!),
  );
  let tokens = 0;
  let toolRounds = 0;
  let estimatedCostUsd = 0;
  let pricedRuns = 0;
  let usageRuns = 0;
  for (const run of runs) {
    const usage = projectedAgentRunUsage(run);
    if (!usage) continue;
    usageRuns += 1;
    tokens += usage.total_tokens;
    const persistedActions = run.session_id ? listConversationActions(run.session_id).length : 0;
    toolRounds += Math.max(usage.tool_rounds, persistedActions);
    if (usage.estimated_cost_usd !== null) {
      estimatedCostUsd += usage.estimated_cost_usd;
      pricedRuns += 1;
    }
    const prior = run.metadata.usage_summary;
    if (JSON.stringify(prior) !== JSON.stringify(usage)) {
      run.metadata = { ...run.metadata, usage_summary: usage };
      saveAgentRun(run, { recovery: run.status !== "running" });
    }
  }
  dag.budget_usage.agent_runs = Math.max(dag.budget_usage.agent_runs, runs.length);
  dag.budget_usage.tokens = tokens;
  dag.budget_usage.tool_rounds = toolRounds;
  dag.budget_usage.estimated_cost_usd = Number(estimatedCostUsd.toFixed(8));
  dag.budget_usage.cost_status = usageRuns > 0 && pricedRuns === usageRuns
    ? "complete"
    : pricedRuns > 0
      ? "partial"
      : "unavailable";
}

function controlledLoopLimit(config: AgentDagLoopConfig, state: ControlledLoopRuntimeState): string | null {
  if (state.iteration >= config.max_iterations) return "max_iterations";
  if (state.tokens >= config.max_tokens) return "max_tokens";
  if (state.estimated_cost_usd >= config.max_cost_usd) return "max_cost";
  if (state.runtime_seconds >= config.max_runtime_seconds) return "max_runtime";
  if (state.tool_rounds >= config.max_tool_rounds) return "max_tool_rounds";
  if (state.no_progress_count >= config.no_progress_limit) return "no_progress";
  if (state.repeated_tool_call_count >= config.repeated_tool_call_limit) return "repeated_tool_call";
  return null;
}

function extendControlledLoopBudget(config: AgentDagLoopConfig, state: ControlledLoopRuntimeState, response: Record<string, unknown>): AgentDagLoopConfig {
  const next = structuredClone(config);
  const requestedIterations = Number(response.max_iterations || 0);
  next.max_iterations = Math.min(100, Math.max(next.max_iterations + 1, Number.isInteger(requestedIterations) ? requestedIterations : 0));
  next.max_tokens = Math.max(next.max_tokens + 1_000, state.tokens + 1_000);
  next.max_cost_usd = Math.max(next.max_cost_usd + 0.01, state.estimated_cost_usd + 0.01);
  next.max_runtime_seconds = Math.min(604_800, Math.max(next.max_runtime_seconds + 60, state.runtime_seconds + 60));
  next.max_tool_rounds = Math.min(100_000, Math.max(next.max_tool_rounds + 4, state.tool_rounds + 4));
  next.no_progress_limit = Math.min(20, Math.max(next.no_progress_limit + 1, state.no_progress_count + 1));
  next.repeated_tool_call_limit = Math.min(20, Math.max(next.repeated_tool_call_limit + 1, state.repeated_tool_call_count + 1));
  return next;
}

interface AgentDagFanoutConfig {
  itemsPath: string;
  itemKey: string;
  indexKey: string;
  maxIterations: number;
  concurrency: number;
}

function fanoutConfig(node: AgentDagNode): AgentDagFanoutConfig | null {
  const workflowConfig = node.metadata.workflow_config && typeof node.metadata.workflow_config === "object"
    ? node.metadata.workflow_config as Record<string, unknown>
    : {};
  const loop = workflowConfig.loop && typeof workflowConfig.loop === "object" && !Array.isArray(workflowConfig.loop)
    ? workflowConfig.loop as Record<string, unknown>
    : null;
  if (!loop) return null;
  const positiveInteger = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return {
    itemsPath: typeof loop.items_path === "string" && loop.items_path.trim() ? loop.items_path.trim() : "items",
    itemKey: typeof loop.item_key === "string" && loop.item_key.trim() ? loop.item_key.trim() : "item",
    indexKey: typeof loop.index_key === "string" && loop.index_key.trim() ? loop.index_key.trim() : "index",
    maxIterations: positiveInteger(loop.max_iterations, 10),
    concurrency: positiveInteger(loop.concurrency, 1),
  };
}

function materializeAgentDagFanout(input: {
  dag: AgentDagRecord;
  sourceNode: AgentDagNode;
  sourceTask: AgentTaskRecord;
  config: AgentDagFanoutConfig;
}): { itemCount: number; generatedNodeCount: number; branchCount: number } {
  const { dag, sourceNode, sourceTask, config } = input;
  const alreadyMaterialized = sourceNode.metadata.dynamic_fanout;
  if (alreadyMaterialized && typeof alreadyMaterialized === "object" && !Array.isArray(alreadyMaterialized)) {
    const record = alreadyMaterialized as Record<string, unknown>;
    return {
      itemCount: Number(record.item_count || 0),
      generatedNodeCount: Number(record.generated_node_count || 0),
      branchCount: Number(record.branch_count || 0),
    };
  }
  const items = valueAtPath(dag.state, config.itemsPath);
  if (!Array.isArray(items)) {
    throw Object.assign(
      new Error(`Loop items path ${config.itemsPath} did not resolve to an array.`),
      { code: "agent_dag_fanout_items_invalid" },
    );
  }
  if (items.length > config.maxIterations) {
    throw Object.assign(
      new Error(`Loop produced ${items.length} items, exceeding max_iterations ${config.maxIterations}.`),
      { code: "agent_dag_fanout_limit_exceeded" },
    );
  }
  const branchRoots = dag.nodes.filter((candidate) => candidate.depends_on.includes(sourceNode.node_id));
  const rootIds = new Set(branchRoots.map((candidate) => candidate.node_id));
  if (branchRoots.some((root) => root.depends_on.some((dependency) => rootIds.has(dependency)))) {
    throw Object.assign(
      new Error("Loop downstream branch roots cannot depend on one another."),
      { code: "agent_dag_fanout_branch_ambiguous" },
    );
  }
  const branchTasks = new Map(branchRoots.map((root) => [root.node_id, getAgentTask(dag.workspace_id, root.task_id)]));
  const missingBranch = branchRoots.find((root) => !branchTasks.get(root.node_id));
  if (missingBranch) {
    throw Object.assign(new Error(`Loop branch task ${missingBranch.task_id} was not found.`), { code: "agent_dag_fanout_task_missing" });
  }
  const additionalAgentRuns = Math.max(0, items.length - 1) * branchRoots.filter(requiresAgentExecution).length;
  const existingAgentRuns = dag.nodes.filter(requiresAgentExecution).length;
  if (existingAgentRuns + additionalAgentRuns > dag.policy.max_total_agent_runs) {
    throw Object.assign(
      new Error(`Loop requires ${existingAgentRuns + additionalAgentRuns} Agent runs, exceeding max_total_agent_runs ${dag.policy.max_total_agent_runs}.`),
      { code: "agent_dag_fanout_budget_exceeded" },
    );
  }

  const fanoutStateBase = `fanout.${sourceNode.node_id}`;
  assignAtPath(dag.state, `${fanoutStateBase}.items`, Object.fromEntries(items.map((item, index) => [`item_${String(index + 1).padStart(3, "0")}`, item])));
  assignAtPath(dag.state, `${fanoutStateBase}.indexes`, Object.fromEntries(items.map((_item, index) => [`index_${String(index + 1).padStart(3, "0")}`, index])));
  const createdAt = nowIso();
  let generatedNodeCount = 0;

  for (const root of branchRoots) {
    const templateTask = branchTasks.get(root.node_id)!;
    const downstream = dag.nodes.filter((candidate) => !rootIds.has(candidate.node_id) && candidate.depends_on.includes(root.node_id));
    if (items.length === 0) {
      root.status = "skipped";
      root.metadata = {
        ...root.metadata,
        skipped_reason: "fanout_empty",
        skipped_at: createdAt,
        dynamic_fanout: { source_node_id: sourceNode.node_id, item_count: 0, item_index: null, concurrency: config.concurrency },
      };
      templateTask.status = "skipped";
      templateTask.context = { ...templateTask.context, fanout_source_node_id: sourceNode.node_id, fanout_item_count: 0 };
      saveAgentTask(templateTask);
      appendAgentMessage({
        workspaceId: dag.workspace_id,
        dagId: dag.dag_id,
        taskId: templateTask.task_id,
        messageType: "task.progress",
        correlationId: templateTask.task_id,
        idempotencyKey: `task.skipped:${root.node_id}:fanout-empty`,
        payload: { state: "skipped", reason: "fanout_empty", source_node_id: sourceNode.node_id },
        artifactRefs: [],
      });
      for (const candidate of downstream) {
        candidate.depends_on = [...new Set(candidate.depends_on.flatMap((dependency) => dependency === root.node_id ? [sourceNode.node_id] : [dependency]))];
      }
      continue;
    }

    const materializedNodeIds: string[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const suffix = String(index + 1).padStart(3, "0");
      const itemPath = `${fanoutStateBase}.items.item_${suffix}`;
      const indexPath = `${fanoutStateBase}.indexes.index_${suffix}`;
      if (index === 0) {
        root.name = `${templateTask.title} 1/${items.length}`;
        root.state_input = { ...root.state_input, [config.itemKey]: itemPath, [config.indexKey]: indexPath };
        root.metadata = {
          ...root.metadata,
          dynamic_fanout: {
            source_node_id: sourceNode.node_id,
            template_node_id: root.node_id,
            item_index: index,
            item_count: items.length,
            concurrency: config.concurrency,
          },
        };
        templateTask.title = root.name;
        templateTask.context = {
          ...templateTask.context,
          fanout_source_node_id: sourceNode.node_id,
          fanout_item: items[index],
          fanout_index: index,
          fanout_item_count: items.length,
        };
        saveAgentTask(templateTask);
        materializedNodeIds.push(root.node_id);
        generatedNodeCount += 1;
        continue;
      }
      const cloneNodeId = `${root.node_id}__fanout_${suffix}`;
      const cloneTaskId = `${templateTask.task_id}__fanout_${suffix}`;
      const cloneTask: AgentTaskRecord = {
        ...structuredClone(templateTask),
        task_id: cloneTaskId,
        node_id: cloneNodeId,
        status: "queued",
        title: `${templateTask.title.replace(/ 1\/\d+$/u, "")} ${index + 1}/${items.length}`,
        context: {
          ...templateTask.context,
          fanout_source_node_id: sourceNode.node_id,
          fanout_item: items[index],
          fanout_index: index,
          fanout_item_count: items.length,
        },
        assigned_agent_run_id: null,
        idempotency_key: `${templateTask.idempotency_key}:fanout:${suffix}`,
        created_at: createdAt,
        updated_at: createdAt,
      };
      const cloneNode: AgentDagNode = {
        ...structuredClone(root),
        node_id: cloneNodeId,
        task_id: cloneTaskId,
        name: cloneTask.title,
        status: "queued",
        state_input: { ...root.state_input, [config.itemKey]: itemPath, [config.indexKey]: indexPath },
        metadata: {
          ...root.metadata,
          dynamic_fanout: {
            source_node_id: sourceNode.node_id,
            template_node_id: root.node_id,
            item_index: index,
            item_count: items.length,
            concurrency: config.concurrency,
          },
        },
      };
      saveAgentTask(cloneTask);
      appendAgentMessage({
        workspaceId: dag.workspace_id,
        dagId: dag.dag_id,
        taskId: cloneTask.task_id,
        messageType: "task.request",
        correlationId: cloneTask.task_id,
        idempotencyKey: `task.request:${cloneTask.idempotency_key}`,
        payload: { title: cloneTask.title, objective: cloneTask.objective, node_id: cloneNode.node_id, fanout_index: index },
        artifactRefs: [],
      });
      dag.nodes.push(cloneNode);
      materializedNodeIds.push(cloneNodeId);
      generatedNodeCount += 1;
    }
    for (const candidate of downstream) {
      candidate.depends_on = [...new Set(candidate.depends_on.flatMap((dependency) => dependency === root.node_id ? materializedNodeIds : [dependency]))];
      if (candidate.join_policy === "quorum" && candidate.join_quorum) {
        candidate.join_quorum = Math.min(candidate.depends_on.length, Math.max(candidate.join_quorum, materializedNodeIds.length));
      }
    }
  }
  sourceNode.metadata = {
    ...sourceNode.metadata,
    dynamic_fanout: {
      items_path: config.itemsPath,
      item_count: items.length,
      generated_node_count: generatedNodeCount,
      branch_count: branchRoots.length,
      concurrency: config.concurrency,
      materialized_at: createdAt,
    },
  };
  sourceTask.context = {
    ...sourceTask.context,
    fanout_items_path: config.itemsPath,
    fanout_item_count: items.length,
    fanout_generated_node_count: generatedNodeCount,
  };
  dag.revision += 1;
  return { itemCount: items.length, generatedNodeCount, branchCount: branchRoots.length };
}

function fanoutConcurrency(node: AgentDagNode): { sourceNodeId: string; limit: number } | null {
  const raw = node.metadata.dynamic_fanout;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.source_node_id !== "string") return null;
  const limit = typeof record.concurrency === "number" && Number.isFinite(record.concurrency)
    ? Math.max(1, Math.floor(record.concurrency))
    : 1;
  return { sourceNodeId: record.source_node_id, limit };
}

function latestMainAgentRun(dag: AgentDagRecord): AgentRunRecord | null {
  return listAgentRuns(dag.workspace_id).find((run) =>
    run.session_id === dag.session_id &&
    run.workflow_run_id === dag.dag_id &&
    run.node_run_id === null &&
    run.binding_snapshot.agent_role === "orchestrator",
  ) || null;
}

function rootSessionIdForDag(dag: AgentDagRecord): string {
  const owner = getSession(dag.session_id);
  return typeof owner?.metadata?.coding_workspace_owner_session_id === "string"
    ? owner.metadata.coding_workspace_owner_session_id
    : dag.session_id;
}

export class AgentDagRunner {
  private readonly running = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly resumeAfterStop = new Set<string>();
  private readonly ownerId: string;
  private readonly leaseTtlMs: number;

  private saveDag(dag: AgentDagRecord, options: { recovery?: boolean; fork?: boolean } = {}): AgentDagRecord {
    const controller = this.controllers.get(dag.dag_id);
    // A pause checkpoint is authoritative.  A late completion/failure callback
    // from the aborted turn must never write its stale in-memory DAG over that
    // checkpoint (or over a quick subsequent resume).
    if (controller?.signal.aborted) {
      const persisted = getAgentDag(dag.workspace_id, dag.dag_id);
      if (persisted && (persisted.status === "paused" || persisted.status === "cancelled")) {
        Object.assign(dag, persisted);
        return persisted;
      }
    }
    const fence = activeLeaseFence(dag.dag_id);
    const saved = saveAgentDag(dag, fence ? { ...options, fence } : options);
    dag.lease_fencing_token = saved.lease_fencing_token;
    return saved;
  }

  /**
   * Resume is deliberately fire-and-forget for the HTTP/control-action path,
   * but a rejected background promise is still an operational failure.  Keep
   * it observable rather than silently discarding lease, contract, or
   * provider errors.
   */
  private reportBackgroundRunError(error: unknown, input: { workspaceId: string; dagId: string }): void {
    if (this.options.onError) {
      this.options.onError(error, input);
      return;
    }
    console.error(`Agent DAG background run failed for ${input.workspaceId}/${input.dagId}:`, error);
  }

  private resumeInBackground(input: { workspaceId: string; dagId: string }): void {
    void this.run(input).catch((error) => this.reportBackgroundRunError(error, input));
  }

  constructor(private readonly options: {
    turnHandler: TurnHandler;
    onNodeCompleted?: (input: { sessionId: string; dagId: string; nodeId: string; summary: string; reviewerAccepted: boolean }) => void | Promise<void>;
    onNodeActivity?: (input: {
      parentSessionId: string;
      dagId: string;
      parentDagId: string | null;
      nodeId: string;
      taskId: string;
      agentRunId: string | null;
      childSessionId: string | null;
      status: "started" | "waiting_human" | "completed" | "failed" | "cancelled";
      summary: string;
      agentName: string;
      role: string;
      model: string;
    }) => void | Promise<void>;
    onDagFinished?: (input: { workspaceId: string; sessionId: string; dagId: string; status: AgentDagRecord["status"] }) => void | Promise<void>;
    /**
     * Routes Desktop capability requests (e.g. workspace.authorize) raised by
     * background DAG turns to a connected My Mate Desktop. Session ids are
     * rewritten to the Workspace-owning Session before invocation.
     */
    desktopCapabilityHandler?: (request: ConversationDesktopCapabilityRequest) => void | Promise<void>;
    /** Receives errors from asynchronous resume requests that callers cannot await. */
    onError?: (error: unknown, input: { workspaceId: string; dagId: string }) => void;
    ownerId?: string;
    leaseTtlMs?: number;
  }) {
    this.ownerId = options.ownerId || `agent-dag-runner:${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
    this.leaseTtlMs = Math.max(100, options.leaseTtlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
  }

  private async emitNodeActivity(
    dag: AgentDagRecord,
    node: AgentDagNode,
    task: AgentTaskRecord,
    input: {
      agentRunId?: string | null;
      childSessionId?: string | null;
      status: "started" | "waiting_human" | "completed" | "failed" | "cancelled";
      summary: string;
    },
  ): Promise<void> {
    try {
      await this.options.onNodeActivity?.({
        parentSessionId: rootSessionIdForDag(dag),
        dagId: dag.dag_id,
        parentDagId: dag.parent_dag_id,
        nodeId: node.node_id,
        taskId: task.task_id,
        agentRunId: input.agentRunId || null,
        childSessionId: input.childSessionId || null,
        status: input.status,
        summary: input.summary,
        agentName: task.binding_snapshot.agent_name,
        role: node.role,
        model: task.binding_snapshot.model,
      });
    } catch {
      // Activity projection is observational and must not change DAG execution.
    }
  }

  cancel(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    this.controllers.get(input.dagId)?.abort(Object.assign(new Error(input.reason), {
      code: "agent_dag_cancelled",
    }));
    return cancelAgentDag(input.workspaceId, input.dagId, input.reason, { fenceForDag: activeLeaseFence });
  }

  pause(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    const dag = pauseAgentDag(input.workspaceId, input.dagId, input.reason, { fence: activeLeaseFence(input.dagId) });
    appendAgentDagEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: dag.state_revision,
      type: "run.paused",
      payload: { reason: input.reason, resumable: true },
      idempotencyKey: `run.paused:${dag.revision}`,
      fence: activeLeaseFence(dag.dag_id),
    });
    this.controllers.get(input.dagId)?.abort(Object.assign(new Error(input.reason), {
      code: "agent_dag_manual_pause",
    }));
    return dag;
  }

  resume(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    const dag = resumeAgentDag(input.workspaceId, input.dagId, input.reason);
    appendAgentDagEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: dag.state_revision,
      type: "run.resumed",
      payload: { reason: input.reason },
      idempotencyKey: `run.resumed:${dag.revision}`,
    });
    if (this.running.has(input.dagId)) {
      this.resumeAfterStop.add(input.dagId);
    } else {
      this.resumeInBackground({ workspaceId: input.workspaceId, dagId: input.dagId });
    }
    return dag;
  }

  retry(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    return retryAgentDag(input.workspaceId, input.dagId, input.reason);
  }

  async run(input: { workspaceId: string; dagId: string }): Promise<Record<string, unknown>> {
    const dag = getAgentDag(input.workspaceId, input.dagId);
    if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
    if (this.running.has(dag.dag_id)) return { ok: true, dag_id: dag.dag_id, status: dag.status, already_running: true };
    if (["completed", "failed", "cancelled"].includes(dag.status)) return { ok: true, dag_id: dag.dag_id, status: dag.status, terminal: true };
    if (dag.status === "paused") return { ok: true, dag_id: dag.dag_id, status: dag.status, paused: true };
    const lease = acquireAgentDagLease({ workspaceId: input.workspaceId, dagId: input.dagId, ownerId: this.ownerId, ttlMs: this.leaseTtlMs });
    if (!lease) {
      return { ok: true, dag_id: dag.dag_id, status: "running", already_running: true, lease_held: true };
    }
    this.running.add(dag.dag_id);
    const controller = new AbortController();
    this.controllers.set(dag.dag_id, controller);
    let activeLease: AgentDagExecutionLease | null = lease;
    activeLeaseByDagId.set(dag.dag_id, activeLease);
    let renewFailures = 0;
    const heartbeat = setInterval(() => {
      if (!activeLease) return;
      const renewed = renewAgentDagLease(activeLease, this.leaseTtlMs);
      if (renewed.ok) {
        activeLease = renewed.lease;
        renewFailures = 0;
        activeLeaseByDagId.set(dag.dag_id, activeLease);
      } else if (renewed.reason === "mismatch") {
        // A newer owner fenced or released this lease. Fatal: abort the run
        // (and any in-flight provider round) without waiting for more ticks.
        renewFailures = MAX_RENEW_FAILURES;
      } else {
        // The lease file could not be read (transient I/O). A single miss is
        // not proof of loss — only abort after consecutive failures.
        renewFailures += 1;
      }
      if (activeLease?.cancel_requested_at && !controller.signal.aborted) {
        const reason = activeLease.cancel_reason || "Agent DAG cancellation requested.";
        const cancelled = cancelAgentDag(dag.workspace_id, dag.dag_id, reason, {
          fenceForDag: (dagId) => dagId === dag.dag_id && activeLease
            ? { lease_id: activeLease.lease_id, fencing_token: activeLease.fencing_token }
            : undefined,
        });
        Object.assign(dag, cancelled);
        controller.abort(Object.assign(new Error(reason), { code: "agent_dag_cancelled" }));
      }
      if (renewFailures >= MAX_RENEW_FAILURES && !controller.signal.aborted) {
        controller.abort(Object.assign(new Error("Agent DAG execution lease was lost."), {
          code: "agent_dag_lease_lost",
          recoverable: true,
        }));
      }
    }, Math.max(50, Math.floor(this.leaseTtlMs / 3)));
    heartbeat.unref?.();
    try {
      // Existing persisted records may predate durable graph validation. Fail
      // them once rather than repeatedly releasing the lease with no frontier.
      assertAgentDagGraphAcyclic(dag);
      reconcileCompletedNodeState(dag);
      reconcileAgentDagUsage(dag);
      runJsonStorageTransaction(() => {
        let mainAgentRun = latestMainAgentRun(dag);
        if (!mainAgentRun) {
          mainAgentRun = createAgentRun({
            workspaceId: dag.workspace_id,
            kind: "conversation",
            bindingSnapshot: dag.orchestrator_binding,
            sessionId: dag.session_id,
            workflowRunId: dag.dag_id,
            nodeRunId: null,
            parentAgentRunId: null,
            metadata: {
              agent_dag_id: dag.dag_id,
              root_orchestrator: true,
              delegation_depth: dag.delegation_depth,
            },
          });
        } else if (mainAgentRun.status === "waiting_human" || mainAgentRun.status === "failed") {
          const recovery = mainAgentRun.status === "failed";
          mainAgentRun.status = "running";
          mainAgentRun.finished_at = null;
          mainAgentRun.error_code = null;
          mainAgentRun.error_message = null;
          saveAgentRun(mainAgentRun, { recovery });
        }
        dag.status = "running";
        dag.updated_at = nowIso();
        this.saveDag(dag);
      });
      let budgetLimitReason: string | null = null;
      let deadlockReason: string | null = null;
      const dagDeadlineMs = Date.now() + Math.max(
        0,
        dag.policy.max_runtime_seconds - dag.budget_usage.runtime_seconds,
      ) * 1_000;
      while (true) {
        if (controller.signal.aborted) {
          const interrupted = getAgentDag(dag.workspace_id, dag.dag_id);
          if (interrupted?.status === "paused" || interrupted?.status === "cancelled") {
            Object.assign(dag, interrupted);
            break;
          }
          throw controller.signal.reason;
        }
        this.applyResolvedHumanGates(dag);
        if (Date.now() >= dagDeadlineMs) {
          budgetLimitReason = "The DAG exhausted its runtime budget before all required work completed.";
          break;
        }
        const routeEvents = persistResolvedRoutes(dag);
        const frontier = computeFrontier({
          nodes: dag.nodes,
          now: Date.now(),
          routeState: (node) => explicitRouteState(dag, node, routeEvents),
          dependenciesResolved: (node) => dependenciesResolved(dag, node),
          dependenciesSatisfied: (node) => dependenciesSatisfied(dag, node),
          retryNotBefore,
        });
        const dependencySkipped = frontier.dependencySkipped;
        for (const node of dependencySkipped) {
          const task = getAgentTask(dag.workspace_id, node.task_id);
          node.status = "skipped";
          node.metadata = { ...node.metadata, skipped_reason: "dependency_not_satisfied", skipped_at: nowIso() };
          if (task) { task.status = "skipped"; saveAgentTask(task); }
          appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: node.task_id, messageType: "task.progress", correlationId: node.task_id, idempotencyKey: `task.skipped:${node.node_id}`, payload: { state: "skipped", reason: "dependency_not_satisfied" }, artifactRefs: [] });
          appendDagNodeEvent({ dag, node, type: "node.skipped", payload: { reason: "dependency_not_satisfied" }, idempotencySuffix: String(dag.state_revision) });
        }
        const candidates = frontier.candidates;
        const waitingForRetry = frontier.waitingForRetry;
        const availableCandidates = frontier.availableCandidates;
        const skipped = availableCandidates.filter((candidate) => candidate.kind !== "condition" && candidate.kind !== "branch" && !evaluateCondition(candidate.condition, dag.state));
        for (const node of skipped) {
          const task = getAgentTask(dag.workspace_id, node.task_id);
          node.status = "skipped";
          node.metadata = { ...node.metadata, skipped_reason: "condition_false", skipped_at: nowIso() };
          if (task) { task.status = "skipped"; saveAgentTask(task); }
          appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: node.task_id, messageType: "task.progress", correlationId: node.task_id, idempotencyKey: `task.skipped:${node.node_id}`, payload: { state: "skipped", reason: "condition_false" }, artifactRefs: [] });
          appendDagNodeEvent({ dag, node, type: "node.skipped", payload: { reason: "condition_false" }, idempotencySuffix: String(dag.state_revision) });
        }
        const ready = availableCandidates.filter((node) => node.status === "queued");
        if (!ready.length) {
          if (skipped.length || dependencySkipped.length) continue;
          if (waitingForRetry.length) {
            const nextRetryAt = Math.min(...waitingForRetry.map(retryNotBefore));
            try {
              await waitForRetryWindow(Math.max(0, nextRetryAt - Date.now()), controller.signal);
            } catch (error) {
              const refreshed = getAgentDag(dag.workspace_id, dag.dag_id);
              if (refreshed?.status === "cancelled" || refreshed?.status === "paused") {
                Object.assign(dag, refreshed);
                break;
              }
              throw error;
            }
            continue;
          }
          // A blocked node with a durable pending human gate deliberately
          // prevents its dependants from entering the frontier.  That is a
          // waiting state, not a scheduler deadlock: failing the dependants
          // here used to turn every human-gated DAG into a terminal failure
          // before the user could answer the gate.
          const hasPendingGate = listAgentDagGates(dag.workspace_id, dag.dag_id)
            .some((gate) => gate.status === "pending");
          const hasUnroutedBlock = dag.nodes.some((node) =>
            node.status === "blocked" && node.metadata.block_routed !== true,
          );
          if (hasPendingGate || hasUnroutedBlock) break;
          const stranded = dag.nodes.filter((node) => node.status === "queued");
          if (stranded.length) {
            deadlockReason = `No schedulable frontier remains for queued node(s): ${stranded.map((node) => node.node_id).join(", ")}.`;
            for (const node of stranded) {
              node.status = "failed";
              node.metadata = { ...node.metadata, failure_code: "agent_dag_deadlock", failure_message: deadlockReason, failed_at: nowIso() };
              const task = getAgentTask(dag.workspace_id, node.task_id);
              if (task && !["completed", "failed", "cancelled"].includes(task.status)) {
                task.status = "failed";
                saveAgentTask(task);
              }
            }
          }
          break;
        }
        // Workspace write pre-flight: hold ready nodes that need sandboxed
        // writes while the Workspace-owning Session lacks a sandbox-write
        // binding. A pending workspace_authorization Gate keeps the hold
        // resolvable; the DAG drops into waiting_human when the whole frontier
        // is held instead of burning a doomed execution turn.
        let runnable = ready;
        if (this.workspaceAuthorizationHoldApplies(dag)) {
          const held = ready.filter((node) => nodeNeedsWorkspaceAuthorization(dag, node));
          if (held.length) {
            for (const node of held) {
              const task = getAgentTask(dag.workspace_id, node.task_id);
              if (!task) continue;
              const alreadyPending = listAgentDagGates(dag.workspace_id, dag.dag_id).some((gate) =>
                gate.node_id === node.node_id && gate.status === "pending" && gate.category === WORKSPACE_AUTHORIZATION_GATE_CATEGORY
              );
              if (!alreadyPending) this.ensureWorkspaceAuthorizationGate(dag, node, task, "write_frontier");
            }
            runJsonStorageTransaction(() => {
              dag.updated_at = nowIso();
              this.saveDag(dag);
            });
            runnable = ready.filter((node) => !held.includes(node));
            if (!runnable.length) break;
          }
        }
        const remainingRuns = dag.policy.max_total_agent_runs - dag.budget_usage.agent_runs;
        const remainingToolRounds = dag.policy.max_total_tool_rounds - dag.budget_usage.tool_rounds;
        const batch: AgentDagNode[] = [];
        const fanoutBatchCounts = new Map<string, number>();
        let batchToolRounds = remainingToolRounds;
        for (const node of runnable) {
          const requiresAgent = requiresAgentExecution(node);
          if (requiresAgent && batch.filter(requiresAgentExecution).length >= Math.max(0, Math.min(dag.policy.max_concurrency, remainingRuns))) break;
          const fanout = fanoutConcurrency(node);
          if (fanout && (fanoutBatchCounts.get(fanout.sourceNodeId) || 0) >= fanout.limit) continue;
          const reserved = requiresAgent ? getAgentTask(dag.workspace_id, node.task_id)?.budget.max_tool_rounds || 0 : 0;
          if (reserved > batchToolRounds) continue;
          batch.push(node);
          if (fanout) fanoutBatchCounts.set(fanout.sourceNodeId, (fanoutBatchCounts.get(fanout.sourceNodeId) || 0) + 1);
          batchToolRounds -= reserved;
        }
        if (!batch.length) {
          budgetLimitReason = remainingRuns <= 0
            ? "The DAG exhausted its AgentRun budget before all required work completed."
            : remainingToolRounds <= 0
              ? "The DAG exhausted its tool-round budget before all required work completed."
              : "No queued node fits within the remaining DAG execution budget.";
          break;
        }
        await Promise.all(batch.map((node) => this.executeNode(dag, node, controller.signal, dagDeadlineMs)));
        const retried = runJsonStorageTransaction(() => {
          const changed = this.requeueRetryableFailures(dag);
          if (changed) {
            dag.updated_at = nowIso();
            this.saveDag(dag, { recovery: true });
          }
          return changed;
        });
        if (retried) continue;
        const reworked = runJsonStorageTransaction(() => {
          const changed = this.requeueRejectedReviews(dag);
          if (changed) {
            dag.updated_at = nowIso();
            this.saveDag(dag, { recovery: true });
          }
          return changed;
        });
        if (reworked) continue;
        const refreshed = getAgentDag(dag.workspace_id, dag.dag_id);
        if (refreshed?.status === "cancelled" || refreshed?.status === "paused") { Object.assign(dag, refreshed); break; }
        if (dag.budget_usage.agent_runs >= dag.policy.max_total_agent_runs || dag.budget_usage.tool_rounds >= dag.policy.max_total_tool_rounds || dag.budget_usage.runtime_seconds >= dag.policy.max_runtime_seconds) {
          budgetLimitReason = dag.budget_usage.agent_runs >= dag.policy.max_total_agent_runs
            ? "The DAG exhausted its AgentRun budget before all required work completed."
            : dag.budget_usage.tool_rounds >= dag.policy.max_total_tool_rounds
              ? "The DAG exhausted its tool-round budget before all required work completed."
              : "The DAG exhausted its runtime budget before all required work completed.";
          break;
        }
      }
      persistResolvedRoutes(dag);
      const hasFailed = dag.nodes.some((node) => node.status === "failed" && node.metadata.failure_routed !== true);
      const allTerminal = dag.nodes.length > 0 && dag.nodes.every((node) => ["completed", "skipped", "failed", "cancelled", "blocked"].includes(node.status));
      const hasBlocked = dag.nodes.some((node) => node.status === "blocked" && node.metadata.block_routed !== true);
      const hasPendingHumanGate = listAgentDagGates(dag.workspace_id, dag.dag_id).some((gate) => gate.status === "pending");
      const reviewerNodes = dag.nodes.filter((node) => node.role === "reviewer");
      const reviewerSatisfied = reviewerNodes.length
        ? reviewerNodes.every((node) => node.status === "completed" && node.metadata.review_verdict === "accepted")
        : !dag.policy.require_reviewer;
      const completionIssues = allTerminal && !hasFailed && !hasBlocked && !hasPendingHumanGate
        ? dagCompletionIssues(dag)
        : [];
      if (budgetLimitReason) {
        assignAtPath(dag.state, "_control.budget_limit", {
          status: "waiting_human",
          reason: budgetLimitReason,
          usage: dag.budget_usage,
          policy: dag.policy,
          checked_at: nowIso(),
        });
        dag.state_revision += 1;
        appendAgentMessage({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          taskId: dag.dag_id,
          messageType: "task.blocked",
          correlationId: dag.dag_id,
          idempotencyKey: `dag.budget_limit:${dag.budget_usage.agent_runs}:${dag.budget_usage.tool_rounds}:${dag.budget_usage.runtime_seconds}`,
          payload: { code: "agent_dag_budget_exhausted", reason: budgetLimitReason, budget_usage: dag.budget_usage },
          artifactRefs: [],
        });
      }
      if (deadlockReason) {
        appendAgentMessage({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          taskId: dag.dag_id,
          messageType: "task.failed",
          correlationId: dag.dag_id,
          idempotencyKey: `dag.deadlock:${dag.revision}`,
          payload: { code: "agent_dag_deadlock", message: deadlockReason },
          artifactRefs: [],
        });
      }
      if (completionIssues.length) {
        assignAtPath(dag.state, "_control.completion_contract", {
          status: "blocked",
          issues: completionIssues,
          checked_at: nowIso(),
        });
        dag.state_revision += 1;
        appendAgentMessage({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          taskId: dag.dag_id,
          messageType: "task.blocked",
          correlationId: dag.dag_id,
          idempotencyKey: `dag.completion_contract_blocked:${dag.revision}:${completionIssues.join("|")}`,
          payload: { code: "agent_dag_completion_contract_incomplete", issues: completionIssues },
          artifactRefs: [],
        });
      }
      if (!(["cancelled", "paused"] as const).includes(dag.status as "cancelled" | "paused")) {
        dag.status = deadlockReason || hasFailed
          ? "failed"
          : hasPendingHumanGate || hasBlocked || completionIssues.length || budgetLimitReason || (allTerminal && !reviewerSatisfied)
            ? "waiting_human"
            : allTerminal && reviewerSatisfied ? "completed" : "running";
      }
      runJsonStorageTransaction(() => {
        dag.updated_at = nowIso();
        this.saveDag(dag);
        const terminalMainAgentRun = latestMainAgentRun(dag);
        if (terminalMainAgentRun) {
          const finalDagStatus = dag.status as AgentDagRecord["status"];
          terminalMainAgentRun.status = finalDagStatus === "waiting_human"
            ? "waiting_human"
            : finalDagStatus === "completed"
              ? "completed"
            : finalDagStatus === "cancelled"
                ? "cancelled"
                : finalDagStatus === "paused"
                  ? "waiting_human"
                : finalDagStatus === "failed"
                  ? "failed"
                  : "running";
          terminalMainAgentRun.finished_at = ["completed", "failed", "cancelled"].includes(terminalMainAgentRun.status)
            ? nowIso()
            : null;
          saveAgentRun(terminalMainAgentRun);
        }
      });
      if (["completed", "failed", "cancelled"].includes(dag.status)) {
        const terminalEventType = dag.status === "completed"
          ? "run.completed"
          : dag.status === "failed"
            ? "run.failed"
            : "run.cancelled";
        appendAgentDagEvent({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          nodeId: dag.dag_id,
          stateRevision: dag.state_revision,
          type: terminalEventType,
          payload: { status: dag.status, budget_usage: dag.budget_usage, node_count: dag.nodes.length },
          idempotencyKey: `${terminalEventType}:${dag.revision}:${dag.state_revision}`,
          fence: activeLeaseFence(dag.dag_id),
        });
        await this.options.onDagFinished?.({
          workspaceId: dag.workspace_id,
          sessionId: rootSessionIdForDag(dag),
          dagId: dag.dag_id,
          status: dag.status,
        });
      }
      return { ok: true, dag_id: dag.dag_id, status: dag.status, nodes: dag.nodes, state: dag.state, state_revision: dag.state_revision, budget_usage: dag.budget_usage };
    } catch (error) {
      const errorCode = typeof (error as { code?: unknown })?.code === "string"
        ? String((error as { code: string }).code)
        : "";
      if (signalCode(controller.signal) !== "agent_dag_lease_lost" && errorCode !== "agent_dag_lease_fenced") throw error;
      recoverInterruptedAgentDags(input.workspaceId);
      const recovered = getAgentDag(input.workspaceId, input.dagId);
      return {
        ok: true,
        dag_id: dag.dag_id,
        status: recovered?.status || "running",
        lease_lost: true,
        recovery_pending: recovered?.status === "ready" || recovered?.status === "running",
      };
    } finally {
      clearInterval(heartbeat);
      activeLeaseByDagId.delete(dag.dag_id);
      if (activeLease) releaseAgentDagLease(activeLease);
      this.running.delete(dag.dag_id);
      this.controllers.delete(dag.dag_id);
      if (this.resumeAfterStop.delete(dag.dag_id)) {
        const latest = getAgentDag(input.workspaceId, input.dagId);
        if (latest?.status === "ready") {
          this.resumeInBackground({ workspaceId: input.workspaceId, dagId: input.dagId });
        }
      }
    }
  }

  /**
   * Whether the workspace write pre-flight may hold ready nodes. Production
   * wiring (a Desktop capability handler) always holds unauthorized runs to
   * prevent doomed turns. Without that channel, a hold only applies when the
   * Workspace-owning Session is actually bound but read-only; fully unbound
   * Sessions fall through to the in-turn authorization fallback instead.
   */
  private workspaceAuthorizationHoldApplies(dag: AgentDagRecord): boolean {
    if (workspaceWriteAuthorizedForDag(dag)) return false;
    if (this.options.desktopCapabilityHandler) return true;
    return Boolean(getActiveSessionWorkspaceBinding(workspaceOwnerSessionIdForDag(dag)));
  }

  /**
   * Creates (or reuses) a pending workspace_authorization Gate for a node that
   * needs sandboxed Workspace writes while the Workspace-owning Session has no
   * active sandbox-write binding. The Gate keeps the DAG's waiting_human state
   * resolvable instead of stranding the node without a recovery path.
   */
  private ensureWorkspaceAuthorizationGate(
    dag: AgentDagRecord,
    node: AgentDagNode,
    task: AgentTaskRecord,
    trigger: string,
  ): void {
    const gate = createAgentDagGate({
      dag,
      node,
      task,
      config: {
        gate_type: "approval",
        category: WORKSPACE_AUTHORIZATION_GATE_CATEGORY,
        prompt: `Node "${node.name}" requires sandboxed Workspace writes, but the Task Workspace is not authorized for sandbox-write. Authorize the Workspace from My Mate Desktop, then approve this Gate to resume.`,
        input_schema: { type: "object", properties: {} },
        auto_resume: true,
      },
    });
    node.metadata = { ...node.metadata, workspace_authorization_gate_id: gate.gate_id };
    appendDagNodeEvent({
      dag,
      node,
      type: "node.workspace_authorization_required",
      payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, reason: "workspace_authorization_required", trigger },
      idempotencySuffix: gate.gate_id,
    });
  }

  private applyResolvedWorkspaceAuthorizationGates(dag: AgentDagRecord, gates: ReturnType<typeof listAgentDagGates>): void {
    for (const node of dag.nodes.filter((candidate) =>
      (candidate.status === "blocked" || candidate.status === "queued") &&
      typeof candidate.metadata.workspace_authorization_gate_id === "string"
    )) {
      const gateId = node.metadata.workspace_authorization_gate_id as string;
      const gate = gates.find((candidate) => candidate.gate_id === gateId);
      if (!gate) continue;
      const task = getAgentTask(dag.workspace_id, node.task_id);
      const { workspace_authorization_gate_id: _authorizationGateId, ...metadata } = node.metadata;
      if (gate.status === "pending") {
        // The Workspace was authorized directly (e.g. from My Mate Desktop)
        // while this Gate was still pending. Auto-resolve the stale Gate so it
        // cannot strand the DAG in waiting_human after work completed.
        if (workspaceWriteAuthorizedForDag(dag)) {
          resolveAgentDagGate({
            workspaceId: dag.workspace_id,
            gateId: gate.gate_id,
            approved: true,
            response: { auto_resolved: true, reason: "workspace_binding_authorized" },
            resolvedBy: "agent-dag-runner",
          });
          node.status = "queued";
          node.metadata = { ...metadata, next_execution_origin: "revision", recovery_reason: "workspace_authorized" };
          if (task && !["completed", "cancelled"].includes(task.status)) {
            task.status = "queued";
            task.assigned_agent_run_id = null;
            saveAgentTask(task, { recovery: true });
          }
          appendDagNodeEvent({ dag, node, type: "node.workspace_authorization_granted", payload: { gate_id: gate.gate_id, auto_resolved: true }, idempotencySuffix: gate.gate_id });
          this.saveDag(dag, { recovery: true });
        }
        continue;
      }
      if (gate.status === "rejected") {
        node.status = "failed";
        node.metadata = { ...metadata, error_code: "workspace_authorization_denied" };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "workspace_authorization_denied" }, idempotencySuffix: gate.gate_id });
        this.saveDag(dag, { recovery: true });
        continue;
      }
      if (workspaceWriteAuthorizedForDag(dag)) {
        node.status = "queued";
        node.metadata = { ...metadata, next_execution_origin: "revision", recovery_reason: "workspace_authorized" };
        if (task && !["completed", "cancelled"].includes(task.status)) {
          task.status = "queued";
          task.assigned_agent_run_id = null;
          saveAgentTask(task, { recovery: true });
        }
        appendDagNodeEvent({ dag, node, type: "node.workspace_authorization_granted", payload: { gate_id: gate.gate_id }, idempotencySuffix: gate.gate_id });
        this.saveDag(dag, { recovery: true });
        continue;
      }
      // The Gate was approved but the Workspace binding is still not
      // sandbox-write. Re-pend a fresh Gate so the hold stays actionable.
      node.metadata = metadata;
      if (task) this.ensureWorkspaceAuthorizationGate(dag, node, task, "gate_resolved_without_authorization");
      this.saveDag(dag, { recovery: true });
    }
  }

  private ensureWorkspaceRuntimeGate(
    dag: AgentDagRecord,
    node: AgentDagNode,
    task: AgentTaskRecord,
    recovery: WorkspaceRecoveryEvidence,
    trigger: string,
  ): void {
    const gate = createAgentDagGate({
      dag,
      node,
      task,
      config: {
        gate_type: "approval",
        category: WORKSPACE_RUNTIME_GATE_CATEGORY,
        prompt: `Node "${node.name}" is blocked because the isolated Workspace command runtime is unavailable (${recovery.failed_action.error_code}). Start Docker Desktop and wait until its engine is ready, then approve this Gate to retry from persisted Workspace state. Successfully completed writes will not be requested again.`,
        input_schema: { type: "object", properties: {} },
        auto_resume: true,
      },
    });
    if (gate.category !== WORKSPACE_RUNTIME_GATE_CATEGORY) {
      node.metadata = {
        ...node.metadata,
        blocked_reason: "workspace_runtime_gate_conflict",
        error_code: recovery.failed_action.error_code,
      };
      return;
    }
    task.context = {
      ...task.context,
      workspace_recovery: {
        reason: "workspace_runtime_unavailable",
        instruction: "Resume from persisted Workspace state. Do not repeat successful actions; continue with the failed command after the runtime is available.",
        ...recovery,
      },
    };
    saveAgentTask(task, { recovery: true });
    node.metadata = {
      ...node.metadata,
      workspace_runtime_gate_id: gate.gate_id,
      blocked_reason: "workspace_runtime_unavailable",
      error_code: recovery.failed_action.error_code,
      workspace_runtime_block: {
        ...recovery,
        blocked_at: nowIso(),
        trigger,
      },
    };
    appendDagNodeEvent({
      dag,
      node,
      type: "node.workspace_runtime_required",
      payload: {
        gate_id: gate.gate_id,
        gate_type: gate.gate_type,
        prompt: gate.prompt,
        reason: "workspace_runtime_unavailable",
        error_code: recovery.failed_action.error_code,
        successful_action_count: recovery.successful_actions.length,
        trigger,
      },
      idempotencySuffix: gate.gate_id,
    });
  }

  private migrateLegacyWorkspaceRuntimeBlocks(
    dag: AgentDagRecord,
    gates: ReturnType<typeof listAgentDagGates>,
  ): void {
    for (const node of dag.nodes.filter((candidate) =>
      candidate.status === "blocked" && typeof candidate.metadata.completion_limit_gate_id === "string"
    )) {
      const task = getAgentTask(dag.workspace_id, node.task_id);
      if (!task) continue;
      const recovery = latestWorkspaceRuntimeFailureForTask(task.task_id);
      if (!recovery) continue;
      const completionGateId = node.metadata.completion_limit_gate_id as string;
      const completionGate = gates.find((gate) => gate.gate_id === completionGateId);
      if (!completionGate || completionGate.status !== "pending") continue;
      resolveAgentDagGate({
        workspaceId: dag.workspace_id,
        gateId: completionGate.gate_id,
        approved: true,
        response: {
          decision: "migrate_to_workspace_runtime",
          error_code: recovery.failed_action.error_code,
        },
        resolvedBy: "agent-dag-runner",
      });
      const { completion_limit_gate_id: _completionGateId, ...metadata } = node.metadata;
      node.metadata = metadata;
      this.ensureWorkspaceRuntimeGate(dag, node, task, recovery, "legacy_completion_limit_migration");
      this.saveDag(dag, { recovery: true });
    }
  }

  private applyResolvedWorkspaceRuntimeGates(
    dag: AgentDagRecord,
    gates: ReturnType<typeof listAgentDagGates>,
  ): void {
    for (const node of dag.nodes.filter((candidate) =>
      candidate.status === "blocked" && typeof candidate.metadata.workspace_runtime_gate_id === "string"
    )) {
      const gateId = node.metadata.workspace_runtime_gate_id as string;
      const gate = gates.find((candidate) => candidate.gate_id === gateId);
      if (!gate || gate.status === "pending") continue;
      const task = getAgentTask(dag.workspace_id, node.task_id);
      const {
        workspace_runtime_gate_id: _runtimeGateId,
        blocked_reason: _blockedReason,
        error_code: _errorCode,
        error_message: _errorMessage,
        ...metadata
      } = node.metadata;
      if (gate.status === "rejected") {
        node.status = "failed";
        node.metadata = { ...metadata, error_code: "workspace_runtime_recovery_rejected" };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "workspace_runtime_recovery_rejected" }, idempotencySuffix: gate.gate_id });
        this.saveDag(dag, { recovery: true });
        continue;
      }
      node.status = "queued";
      node.metadata = { ...metadata, next_execution_origin: "revision", recovery_reason: "workspace_runtime_restored" };
      if (task && !["completed", "cancelled"].includes(task.status)) {
        task.status = "queued";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
      }
      appendDagNodeEvent({ dag, node, type: "node.workspace_runtime_restored", payload: { gate_id: gate.gate_id }, idempotencySuffix: gate.gate_id });
      this.saveDag(dag, { recovery: true });
    }
  }

  private applyResolvedHumanGates(dag: AgentDagRecord): void {
    const gates = listAgentDagGates(dag.workspace_id, dag.dag_id);
    this.migrateLegacyWorkspaceRuntimeBlocks(dag, gates);
    this.applyResolvedWorkspaceAuthorizationGates(dag, gates);
    this.applyResolvedWorkspaceRuntimeGates(dag, gates);
    for (const node of dag.nodes.filter((candidate) => candidate.status === "blocked" && (
      candidate.kind === "human_gate" ||
      typeof candidate.metadata.loop_limit_gate_id === "string" ||
      typeof candidate.metadata.completion_limit_gate_id === "string"
    ))) {
      const gate = gates.find((candidate) =>
        candidate.gate_id === node.metadata.loop_limit_gate_id ||
        candidate.gate_id === node.metadata.completion_limit_gate_id ||
        candidate.node_id === node.node_id,
      );
      if (!gate || gate.status === "pending") continue;
      const task = getAgentTask(dag.workspace_id, node.task_id);
      const loopConfig = controlledLoopConfig(node);
      const completionLimitGateId = typeof node.metadata.completion_limit_gate_id === "string"
        ? node.metadata.completion_limit_gate_id
        : null;
      if (completionLimitGateId && gate.gate_id === completionLimitGateId) {
        const response = gate.response || {};
        const decision = gate.status === "rejected" ? "stop" : typeof response.decision === "string" ? response.decision : "continue";
        const completedAttempts = Math.max(1, Number(node.metadata.completion_attempts || 1));
        if (decision === "continue") {
          const requestedLimit = Number(response.max_completion_attempts);
          const nextLimit = Number.isInteger(requestedLimit) && requestedLimit > completedAttempts
            ? Math.min(24, requestedLimit)
            : Math.min(24, completedAttempts + 4);
          const { completion_limit_gate_id: _completionGateId, ...metadata } = node.metadata;
          node.status = "queued";
          node.metadata = {
            ...metadata,
            max_completion_attempts: nextLimit,
            next_execution_origin: "revision",
          };
          if (task) {
            task.status = "queued";
            task.assigned_agent_run_id = null;
            task.context = { ...task.context, max_completion_attempts: nextLimit, completion_limit_decision: { decision, gate_id: gate.gate_id, response } };
            saveAgentTask(task, { recovery: true });
          }
          appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, next_attempt: completedAttempts + 1, max_completion_attempts: nextLimit }, idempotencySuffix: gate.gate_id });
          this.saveDag(dag, { recovery: true });
          continue;
        }
        if (decision === "accept_partial") {
          node.status = "completed";
          node.metadata = { ...node.metadata, completion_partial_accepted: true, completion_decision_gate_id: gate.gate_id };
          if (task) { task.status = "completed"; saveAgentTask(task); }
          appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, attempt: completedAttempts }, idempotencySuffix: gate.gate_id });
          appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, partial: true }, idempotencySuffix: gate.gate_id });
          continue;
        }
        node.status = "failed";
        node.metadata = { ...node.metadata, completion_stopped: true, completion_decision_gate_id: gate.gate_id, error_code: "agent_task_incomplete_stopped" };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision: "stop", attempt: completedAttempts }, idempotencySuffix: gate.gate_id });
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "agent_task_incomplete_stopped" }, idempotencySuffix: gate.gate_id });
        continue;
      }
      if (loopConfig && node.metadata.loop_limit_gate_id === gate.gate_id) {
        const response = gate.response || {};
        const decision = gate.status === "rejected" ? "stop" : typeof response.decision === "string" ? response.decision : "continue";
        const loopState = controlledLoopState(node);
        if (decision === "continue") {
          node.loop = extendControlledLoopBudget(loopConfig, loopState, response);
          node.status = "queued";
          const { loop_limit_gate_id: _gateId, ...metadata } = node.metadata;
          node.metadata = {
            ...metadata,
            next_execution_origin: "revision",
            controlled_loop: { ...loopState, limit_reason: null },
          };
          if (task) {
            task.status = "queued";
            task.assigned_agent_run_id = null;
            task.context = { ...task.context, controlled_loop_decision: { decision, gate_id: gate.gate_id, response } };
            saveAgentTask(task, { recovery: true });
          }
          appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, next_iteration: loopState.iteration + 1, loop: node.loop }, idempotencySuffix: gate.gate_id });
          this.saveDag(dag, { recovery: true });
          continue;
        }
        if (decision === "accept_partial") {
          node.status = "completed";
          node.metadata = { ...node.metadata, loop_partial_accepted: true, loop_decision_gate_id: gate.gate_id };
          if (task) { task.status = "completed"; saveAgentTask(task); }
          appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, iteration: loopState.iteration }, idempotencySuffix: gate.gate_id });
          appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, partial: true }, idempotencySuffix: gate.gate_id });
          continue;
        }
        node.status = "failed";
        node.metadata = { ...node.metadata, loop_stopped: true, loop_decision_gate_id: gate.gate_id, error_code: "controlled_loop_stopped" };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision: "stop", iteration: loopState.iteration }, idempotencySuffix: gate.gate_id });
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "controlled_loop_stopped" }, idempotencySuffix: gate.gate_id });
        continue;
      }
      if (gate.status === "approved" || gate.status === "submitted") {
        node.status = "completed";
        node.metadata = { ...node.metadata, gate_id: gate.gate_id, gate_status: gate.status, gate_response: gate.response || {} };
        if (task) { task.status = "completed"; saveAgentTask(task); }
        const gateResponse = {
          ...(gate.response || {}),
          ...(gate.status === "approved" && gate.response?.approved === undefined ? { approved: true } : {}),
        };
        captureDagNodeEvidence({ dag, node, kind: "output", value: gateResponse });
        assignAtPath(dag.state, `gates.${node.node_id}`, gateResponse);
        assignAtPath(dag.state, `nodes.${node.node_id}.output`, gateResponse);
        const definitionNodeId = typeof node.metadata.definition_node_id === "string" ? node.metadata.definition_node_id : "";
        if (definitionNodeId && stateSchemaAllowsTopLevelAlias(dag, definitionNodeId)) {
          assignAtPath(dag.state, definitionNodeId, gateResponse);
        }
        projectNodeStateOutput(dag, node, gateResponse);
        dag.state_revision += 1;
        appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, gate_status: gate.status } });
      } else if (gate.status === "rejected") {
        node.status = "failed";
        const gateResponse = {
          ...(gate.response || {}),
          approved: false,
          error_code: "human_gate_rejected",
        };
        node.metadata = { ...node.metadata, gate_id: gate.gate_id, gate_status: gate.status, gate_response: gateResponse };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        captureDagNodeEvidence({ dag, node, kind: "output", value: gateResponse });
        assignAtPath(dag.state, `gates.${node.node_id}`, gateResponse);
        assignAtPath(dag.state, `nodes.${node.node_id}.output`, gateResponse);
        const definitionNodeId = typeof node.metadata.definition_node_id === "string" ? node.metadata.definition_node_id : "";
        if (definitionNodeId && stateSchemaAllowsTopLevelAlias(dag, definitionNodeId)) {
          assignAtPath(dag.state, definitionNodeId, gateResponse);
        }
        projectNodeStateOutput(dag, node, gateResponse);
        dag.state_revision += 1;
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, gate_status: gate.status, error_code: "human_gate_rejected" } });
      }
    }
  }

  private requeueRetryableFailures(dag: AgentDagRecord): boolean {
    let requeued = false;
    for (const node of dag.nodes.filter((candidate) => candidate.status === "failed" && requiresAgentExecution(candidate))) {
      const attempts = listAgentRuns(dag.workspace_id)
        .filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id);
      const latest = attempts.at(-1) || null;
      const errorCode = latest?.error_code || String(node.metadata.error_code || "subagent_execution_failed");
      if (attempts.length >= node.retry_policy.max_attempts || !isRetryableNodeFailure(errorCode)) continue;
      const backoffSeconds = Math.min(300, node.retry_policy.backoff_seconds * (2 ** Math.max(0, attempts.length - 1)));
      const retryAt = new Date(Date.now() + backoffSeconds * 1_000).toISOString();
      const task = getAgentTask(dag.workspace_id, node.task_id);
      node.status = "queued";
      node.metadata = {
        ...node.metadata,
        next_execution_origin: "retry",
        retry_attempts_completed: attempts.length,
        retry_next_attempt: attempts.length + 1,
        retry_reason: errorCode,
        retry_not_before: retryAt,
        retry_scheduled_at: nowIso(),
      };
      if (task) {
        task.status = "queued";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
        appendAgentMessage({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          taskId: task.task_id,
          messageType: "task.progress",
          correlationId: task.task_id,
          idempotencyKey: `task.auto-retry:${node.node_id}:${attempts.length + 1}`,
          payload: {
            state: "queued_for_automatic_retry",
            attempt: attempts.length + 1,
            max_attempts: node.retry_policy.max_attempts,
            retry_at: retryAt,
            error_code: errorCode,
          },
          artifactRefs: [],
        });
      }
      requeued = true;
    }
    return requeued;
  }

  private requeueRejectedReviews(dag: AgentDagRecord): boolean {
    let requeued = false;
    for (const reviewerNode of dag.nodes.filter((node) => node.role === "reviewer" && node.status === "blocked" && node.metadata.review_verdict === "rejected")) {
      // Explicit graph routing always wins. The legacy automatic Reviewer
      // rework behavior is only a fallback when the DAG has no matching
      // rejected/rework/escalation branch.
      if (routeDecisionForSource(dag, reviewerNode)?.selected_edge_ids.length) continue;
      const reviewerTask = getAgentTask(dag.workspace_id, reviewerNode.task_id);
      const reviewedTasks = reviewedTaskIds(reviewerTask).flatMap((taskId) => {
        const reviewedTask = getAgentTask(dag.workspace_id, taskId);
        const reviewedNode = reviewedTask ? dag.nodes.find((node) => node.task_id === reviewedTask.task_id) || null : null;
        return reviewedTask && reviewedNode ? [{ task: reviewedTask, node: reviewedNode }] : [];
      });
      if (!reviewerTask || !reviewedTasks.length || reviewedTasks.some(({ task }) => task.permission_ceiling.autonomy_mode === "review_first")) continue;
      const completedAttempts = Math.max(...reviewedTasks.map(({ node: reviewedNode }) =>
        listAgentRuns(dag.workspace_id).filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === reviewedNode.node_id).length
      ));
      const maxAutoReworkRounds = Math.max(0, Math.min(3, Number(reviewerNode.metadata.max_auto_rework_rounds ?? 1)));
      if (completedAttempts > maxAutoReworkRounds) continue;
      const review = reviewerNode.metadata.review && typeof reviewerNode.metadata.review === "object"
        ? reviewerNode.metadata.review as AgentReviewerVerdict
        : null;
      const ancestorIds = new Set<string>();
      const pendingIds = reviewedTasks.map(({ node }) => node.node_id);
      while (pendingIds.length) {
        const nodeId = pendingIds.pop()!;
        if (ancestorIds.has(nodeId)) continue;
        ancestorIds.add(nodeId);
        const candidate = dag.nodes.find((node) => node.node_id === nodeId);
        if (candidate) pendingIds.push(...candidate.depends_on);
      }
      const reworkNodes = dag.nodes.filter((candidate) =>
        ancestorIds.has(candidate.node_id) &&
        requiresAgentExecution(candidate) &&
        candidate.role !== "reviewer",
      );
      const reworkTasks = reworkNodes.flatMap((candidate) => {
        const candidateTask = getAgentTask(dag.workspace_id, candidate.task_id);
        return candidateTask ? [{ node: candidate, task: candidateTask }] : [];
      });
      if (!reworkTasks.length || reworkTasks.some(({ task: candidateTask }) => candidateTask.permission_ceiling.autonomy_mode === "review_first")) continue;
      const reviewFeedback = {
        issues: review?.issues || [],
        required_revisions: review?.required_revisions || [],
        reviewer_node_id: reviewerNode.node_id,
        previous_attempt: completedAttempts,
        rework_node_ids: reworkNodes.map((candidate) => candidate.node_id),
      };
      for (const { node: candidate, task: candidateTask } of reworkTasks) {
        candidateTask.context = { ...candidateTask.context, review_feedback: reviewFeedback };
        candidateTask.status = "queued";
        candidateTask.assigned_agent_run_id = null;
        candidate.status = "queued";
        candidate.metadata = { ...candidate.metadata, next_execution_origin: "revision" };
        saveAgentTask(candidateTask, { recovery: true });
        appendAgentMessage({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          taskId: candidateTask.task_id,
          messageType: "task.steer",
          correlationId: candidateTask.task_id,
          idempotencyKey: `review.rework:${reviewerNode.node_id}:${completedAttempts}:${candidate.node_id}`,
          payload: { reason: "reviewer_rejected", feedback: reviewFeedback },
          artifactRefs: [],
        });
      }
      reviewerTask.status = "queued";
      reviewerTask.assigned_agent_run_id = null;
      reviewerNode.status = "queued";
      reviewerNode.metadata = {
        ...reviewerNode.metadata,
        review_history: [
          ...(Array.isArray(reviewerNode.metadata.review_history) ? reviewerNode.metadata.review_history : []),
          { review: reviewerNode.metadata.review || null, recorded_at: nowIso() },
        ],
        review_verdict: "rework",
        auto_rework_round: completedAttempts,
      };
      saveAgentTask(reviewerTask, { recovery: true });
      requeued = true;
    }
    return requeued;
  }

  private async executeNode(dag: AgentDagRecord, node: AgentDagNode, dagSignal: AbortSignal, dagDeadlineMs: number): Promise<void> {
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (!task || task.status === "cancelled") return;
    const requestedOrigin = typeof node.metadata.next_execution_origin === "string" ? node.metadata.next_execution_origin : null;
    const executionOrigin: AgentRunRecord["execution_origin"] = requestedOrigin === "retry" || requestedOrigin === "revision" || requestedOrigin === "replay" || requestedOrigin === "fork"
      ? requestedOrigin
      : Number(node.metadata.execution_generation || 0) > 0 ? "retry" : "initial";
    const { next_execution_origin: _nextExecutionOrigin, ...previousMetadata } = node.metadata;
    node.metadata = {
      ...previousMetadata,
      execution_generation: Number(node.metadata.execution_generation || 0) + 1,
      execution_origin: executionOrigin,
    };
    captureDagNodeEvidence({ dag, node, kind: "input", value: nodeExecutionInput(dag, node, task) });
    const orchestrationEvent = appendDagNodeEvent({
      dag,
      node,
      type: "node.started",
      payload: { node_kind: node.kind, task_id: task.task_id, agent_id: task.binding_snapshot.agent_id, execution_origin: executionOrigin },
    });
    node.metadata = { ...node.metadata, orchestration_event_id: orchestrationEvent.event_id };
    if (node.kind === "human_gate") {
      const gate = runJsonStorageTransaction(() => {
        const createdGate = createAgentDagGate({ dag, node, task });
        node.status = "blocked";
        task.status = "blocked";
        node.metadata = { ...node.metadata, gate_id: createdGate.gate_id };
        saveAgentTask(task);
        this.saveDag(dag);
        return createdGate;
      });
      appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt } });
      await this.emitNodeActivity(dag, node, task, {
        status: "waiting_human",
        summary: gate.prompt,
      });
      return;
    }
    if (!requiresAgentExecution(node)) {
      return runJsonStorageTransaction(() => {
      node.status = "running";
      task.status = "running";
      node.metadata = { ...node.metadata, control_started_at: nowIso() };
      saveAgentTask(task);
      this.saveDag(dag);
      let materialized: { itemCount: number; generatedNodeCount: number; branchCount: number } | null = null;
      try {
        const config = node.kind === "fanout" || node.kind === "foreach" ? fanoutConfig(node) : null;
        if (config) materialized = materializeAgentDagFanout({ dag, sourceNode: node, sourceTask: task, config });
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const errorCode = typeof (cause as { code?: unknown })?.code === "string"
          ? String((cause as { code: string }).code)
          : "agent_dag_fanout_materialization_failed";
        task.status = "failed";
        node.status = "failed";
        node.metadata = { ...node.metadata, error_code: errorCode, error_message: error.message, failed_at: nowIso() };
        captureDagNodeEvidence({ dag, node, kind: "output", value: { error_code: errorCode, message: error.message } });
        saveAgentTask(task);
        appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.failed", correlationId: task.task_id, idempotencyKey: `task.failed:${node.node_id}:fanout`, payload: { error_code: errorCode, message: error.message }, artifactRefs: [] });
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { error_code: errorCode, message: error.message } });
        this.saveDag(dag);
        return;
      }
      const output = node.kind === "condition" || node.kind === "branch"
        ? { passed: evaluateCondition(node.condition, dag.state), evaluated_condition: node.condition }
        : node.kind === "combine" || node.kind === "join"
          ? { combined: true, dependency_count: node.depends_on.length }
          : node.kind === "fanout" || node.kind === "foreach"
            ? {
                fanout_ready: true,
                item_count: materialized?.itemCount ?? 0,
                generated_node_count: materialized?.generatedNodeCount ?? 0,
                branch_count: materialized?.branchCount ?? dag.nodes.filter((candidate) => candidate.depends_on.includes(node.node_id)).length,
              }
            : { finished: true };
      captureDagNodeEvidence({ dag, node, kind: "output", value: output });
      if (node.kind === "fanout" && materialized) {
        appendDagNodeEvent({ dag, node, type: "fanout.materialized", payload: materialized });
      }
      node.status = "completed";
      task.status = "completed";
      node.metadata = { ...node.metadata, control_completed_at: nowIso(), control_output: output };
      assignAtPath(dag.state, `nodes.${node.node_id}`, { output });
      projectNodeStateOutput(dag, node, output);
      dag.state_revision += 1;
      saveAgentTask(task);
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.result", correlationId: task.task_id, idempotencyKey: `task.result:${node.node_id}:control`, payload: { summary: `${node.kind} control step completed.`, output }, artifactRefs: [] });
      appendDagNodeEvent({ dag, node, type: "node.completed", payload: { node_kind: node.kind } });
      this.saveDag(dag);
      return;
      });
    }
    node.status = "running";
    const { retry_not_before: _retryNotBefore, ...nodeMetadata } = node.metadata;
    node.metadata = { ...nodeMetadata, attempt_started_at: nowIso() };
    task.status = "running";
    const parentRun = task.parent_task_id
      ? (() => { const parentTask = getAgentTask(dag.workspace_id, task.parent_task_id!); return parentTask?.assigned_agent_run_id ? listAgentRuns(dag.workspace_id).find((run) => run.agent_run_id === parentTask.assigned_agent_run_id) || null : null; })()
      : latestMainAgentRun(dag);
    const attempt = listAgentRuns(dag.workspace_id).filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id).length + 1;
    const agentRun = runJsonStorageTransaction(() => {
      const createdRun = createAgentRun({ workspaceId: dag.workspace_id, kind: node.role === "reviewer" ? "review" : "delegation", bindingSnapshot: task.binding_snapshot, workflowRunId: dag.dag_id, nodeRunId: node.node_id, parentAgentRunId: parentRun?.agent_run_id || null, attempt, executionOrigin, metadata: { agent_task_id: task.task_id, dag_id: dag.dag_id, agent_dag_id: dag.dag_id, orchestration_event_id: orchestrationEvent.event_id, execution_origin: executionOrigin, depth: task.depth, node_id: node.node_id, node_name: node.name, agent_role: node.role } });
      task.assigned_agent_run_id = createdRun.agent_run_id;
      saveAgentTask(task);
      dag.budget_usage.agent_runs += 1;
      this.saveDag(dag);
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.accepted", fromAgentRunId: createdRun.agent_run_id, toAgentRunId: parentRun?.agent_run_id || null, correlationId: task.task_id, causationId: null, idempotencyKey: `task.accepted:${createdRun.agent_run_id}`, payload: { node_id: node.node_id }, artifactRefs: [] });
      return createdRun;
    });
    const startedAt = Date.now();
    let usedToolRounds = 0;
    let usedTokens = 0;
    let usedEstimatedCostUsd = 0;
    let subAgentSessionId: string | null = null;
    let workspaceRuntimeFailure: WorkspaceRecoveryEvidence | null = null;
    let deltaBuffer = "";
    let lastDeltaFlushAt = Date.now();
    let structuredProgressRecorded = false;
    let reasoningBuffer = "";
    let lastReasoningFlushAt = Date.now();
    const nodeController = new AbortController();
    const cancelNode = () => nodeController.abort(dagSignal.reason);
    dagSignal.addEventListener("abort", cancelNode, { once: true });
    const nodeTimeoutMs = Math.max(
      1,
      Math.min(task.budget.max_runtime_seconds * 1_000, dagDeadlineMs - Date.now()),
    );
    const timeout = setTimeout(
      () => nodeController.abort(new Error("Agent Task or DAG runtime budget exceeded.")),
      nodeTimeoutMs,
    );
    const recordRunEvent = (
      type: Parameters<typeof appendAgentRunEvent>[0]["type"],
      status: Parameters<typeof appendAgentRunEvent>[0]["status"],
      summary: string,
      payload: Record<string, unknown> = {},
      idempotencyKey: string | null = null,
    ) => appendAgentRunEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: node.node_id,
      taskId: task.task_id,
      agentRunId: agentRun.agent_run_id,
      childSessionId: subAgentSessionId,
      orchestrationEventId: orchestrationEvent.event_id,
      type,
      status,
      summary,
      payload,
      idempotencyKey,
    });
    const flushNarrativeDelta = () => {
      const text = deltaBuffer;
      if (!text) return;
      deltaBuffer = "";
      lastDeltaFlushAt = Date.now();
      recordRunEvent("agent.message.delta", "running", "Agent response updated.", { text });
    };
    const flushReasoningDelta = () => {
      const text = reasoningBuffer;
      if (!text) return;
      reasoningBuffer = "";
      lastReasoningFlushAt = Date.now();
      recordRunEvent("agent.reasoning.delta", "running", "Agent reasoning updated.", { text });
    };
    try {
      const session = createSession({ title: `[Sub Agent] ${task.title}`, created_by: dag.created_by, autonomy_mode: task.permission_ceiling.autonomy_mode, provider_connection_id: task.binding_snapshot.provider_connection_id, model: task.binding_snapshot.model, agent_id: task.binding_snapshot.agent_id, agent_version: task.binding_snapshot.agent_version, agent_binding_mode: "pinned" });
      subAgentSessionId = session.session_id;
      // Persist the child Session as soon as the Agent starts. The parent Task UI
      // must be able to open a running Agent conversation, not only a completed one.
      agentRun.session_id = subAgentSessionId;
      agentRun.metadata = { ...agentRun.metadata, child_session_id: subAgentSessionId };
      saveAgentRun(agentRun);
      session.hidden = true;
      session.hidden_at = nowIso();
      session.hidden_by = "agent-dag-runner";
      const dagOwnerSession = getSession(dag.session_id);
      const codingWorkspaceOwnerSessionId = typeof dagOwnerSession?.metadata?.coding_workspace_owner_session_id === "string"
        ? dagOwnerSession.metadata.coding_workspace_owner_session_id
        : dag.session_id;
      session.metadata = { ...(session.metadata || {}), agent_binding_snapshot: task.binding_snapshot, parent_agent_run_id: agentRun.agent_run_id, parent_session_id: dag.session_id, agent_dag_id: dag.dag_id, agent_task_id: task.task_id, orchestration_event_id: orchestrationEvent.event_id, subagent: true, hidden_from_task_list: true, delegation_depth: task.depth, coding_workspace_owner_session_id: codingWorkspaceOwnerSessionId, defer_workspace_finalization: true };
      saveSession(session);
      updateSubAgentSessionLifecycle({
        sessionId: session.session_id,
        status: "running",
        objective: task.objective,
        taskStatus: task.status,
      });
      recordRunEvent(
        "task.assigned",
        "info",
        task.objective,
        { agent_name: task.binding_snapshot.agent_name, role: node.role },
        `task.assigned:${task.task_id}`,
      );
      recordRunEvent(
        "agent.started",
        "running",
        `${task.binding_snapshot.agent_name} started ${task.title}.`,
        { agent_name: task.binding_snapshot.agent_name, model: task.binding_snapshot.model },
        `agent.started:${agentRun.agent_run_id}`,
      );
      const initialProgressPhase = node.role === "reviewer"
        ? "reviewing_upstream_evidence"
        : task.context.review_feedback
          ? "applying_review_feedback"
          : node.depends_on.length
            ? "synthesizing_upstream_results"
            : "collecting_evidence";
      const initialProgressSummary = node.role === "reviewer"
        ? `Reviewing ${Math.max(1, reviewedTaskIds(task).length)} upstream result${reviewedTaskIds(task).length === 1 ? "" : "s"}.`
        : task.context.review_feedback
          ? "Applying the Reviewer's requested revisions."
          : node.depends_on.length
            ? `Synthesizing ${node.depends_on.length} upstream result${node.depends_on.length === 1 ? "" : "s"}.`
            : "Collecting evidence for the assigned result.";
      recordRunEvent(
        "agent.progress",
        "running",
        initialProgressSummary,
        { phase: initialProgressPhase, evidence_mode: agentEvidenceMode(node.metadata.evidence_mode) },
        `agent.progress:${initialProgressPhase}:${agentRun.agent_run_id}`,
      );
      await this.emitNodeActivity(dag, node, task, {
        agentRunId: agentRun.agent_run_id,
        childSessionId: session.session_id,
        status: "started",
        summary: `${task.binding_snapshot.agent_name} started ${task.title}.`,
      });
      const stateInput = Object.fromEntries(Object.entries(node.state_input).map(([name, path]) => [name, valueAtPath(dag.state, path)]));
      const missionInputs = isPlainObject(task.context.mission_inputs) ? task.context.mission_inputs : {};
      const missionContext = Object.keys(missionInputs).length
        ? `\n\nMission inputs (authoritative user-supplied workflow inputs):\n${JSON.stringify(missionInputs, null, 2)}`
        : "";
      const stateContext = Object.keys(stateInput).length ? `\n\nDAG state input:\n${JSON.stringify(stateInput, null, 2)}` : "";
      const dependencyContext = node.role !== "reviewer" && node.depends_on.length
        ? `\n\nDirect dependency results (durable Control Plane records):\n${JSON.stringify(dependencyResultBundle(dag, node), null, 2)}`
        : "";
      const effectiveOutputContract = node.role === "reviewer"
        ? reviewerOutputContract(task.expected_output)
        : task.expected_output;
      const executableOutputContract = normalizeContractSchema(effectiveOutputContract);
      const expectedArtifacts = expectedContractArtifacts(task.expected_output);
      const outputContract = executableOutputContract
        ? `\n\nReturn a JSON object matching this output schema:\n${JSON.stringify(executableOutputContract, null, 2)}`
        : "";
      const deliverableContract = expectedArtifacts.length
        ? `\n\nExpected deliverables: ${expectedArtifacts.join(", ")}. Create real artifacts when the task and available tools require files; otherwise return auditable result evidence without inventing attachment references.`
        : "";
      const reviewedIds = reviewedTaskIds(task);
      const reviewedNodes = reviewedIds.flatMap((taskId) => {
        const reviewedNode = dag.nodes.find((candidate) => candidate.task_id === taskId);
        return reviewedNode ? [reviewedNode] : [];
      });
      const reviewedTasks = reviewedIds.flatMap((taskId) => {
        const reviewedTask = getAgentTask(dag.workspace_id, taskId);
        return reviewedTask ? [reviewedTask] : [];
      });
      const acceptanceCriteria = node.role === "reviewer"
        ? [...new Set([...reviewedTasks.flatMap((reviewedTask) => reviewedTask.acceptance_criteria || []), ...(task.acceptance_criteria || [])])]
        : task.acceptance_criteria || [];
      const verificationSteps = node.role === "reviewer"
        ? [...new Set([...reviewedTasks.flatMap((reviewedTask) => reviewedTask.verification_steps || []), ...(task.verification_steps || [])])]
        : task.verification_steps || [];
      const acceptanceContract = acceptanceCriteria.length || verificationSteps.length
        ? `\n\nAcceptance criteria:\n${acceptanceCriteria.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n\nVerification steps:\n${verificationSteps.map((item, index) => `${index + 1}. ${item}`).join("\n")}`
        : "";
      const reviewFeedback = task.context.review_feedback
        ? `\n\nReviewer feedback from the previous attempt:\n${JSON.stringify(task.context.review_feedback, null, 2)}\nResolve every required revision before returning.`
        : "";
      const controlledLoopFeedback = task.context.controlled_loop_feedback
        ? `\n\nControlled loop feedback from the previous iteration:\n${JSON.stringify(task.context.controlled_loop_feedback, null, 2)}\nProduce a materially improved result and satisfy the loop completion condition.`
        : "";
      const completionFeedback = completionFeedbackPrompt(task.context.completion_feedback);
      const workspaceRecovery = task.context.workspace_recovery
        ? `\n\nPersisted Workspace recovery checkpoint (authoritative Control Plane evidence):\n${JSON.stringify(task.context.workspace_recovery, null, 2)}\nResume from the persisted Workspace state. Do not repeat successful actions listed above. Retry only the failed or unfinished work after its prerequisite is available.`
        : "";
      const upstreamEvidence = node.role === "reviewer"
        ? `\n\nUpstream execution evidence (durable Control Plane records, not model claims):\n${JSON.stringify(reviewerEvidenceBundle(dag, node), null, 2)}`
        : "";
      const configuredEvidenceMode = agentEvidenceMode(node.metadata.evidence_mode);
      const upstreamEvidenceModes = [...new Set(reviewedNodes.map((reviewedNode) => agentEvidenceMode(reviewedNode.metadata.evidence_mode)))];
      const effectiveReviewEvidenceMode = node.role === "reviewer" && configuredEvidenceMode === "mixed" && upstreamEvidenceModes.length === 1
        ? upstreamEvidenceModes[0]!
        : configuredEvidenceMode;
      const evidenceContract = node.role === "reviewer"
        ? effectiveReviewEvidenceMode === "simulated"
          ? `\n\nEvidence stage: simulated research. Evaluate internal coherence, coverage, labeling of assumptions, and whether the simulated findings satisfy this stage's contract. Do not reject solely because live web citations or current market facts are unavailable. Reject fabricated claims presented as live facts. Put facts that still need live checking in criteria detail or issues, but do not require live verification as a revision unless this node is explicitly the live-verification stage.`
          : effectiveReviewEvidenceMode === "live_verified"
            ? `\n\nEvidence stage: live factual verification. Require auditable current sources or durable tool evidence for factual claims; simulated assumptions alone do not satisfy this stage.`
            : `\n\nEvidence stage: mixed. Distinguish simulated assumptions from live-verified facts and evaluate each against its declared evidence level.`
        : configuredEvidenceMode === "simulated"
          ? `\n\nEvidence mode: simulated. Produce a clearly labeled scenario analysis, identify assumptions, and never present simulated findings as current live facts. List claims that need later factual verification.`
          : configuredEvidenceMode === "live_verified"
            ? `\n\nEvidence mode: live factual verification. Use available research tools and return auditable source identifiers for current factual claims; do not substitute simulated assumptions.`
            : `\n\nEvidence mode: mixed. Clearly label which claims are simulated assumptions and which are supported by live evidence.`;
      const content = node.role === "reviewer"
        ? `${task.objective}${missionContext}${stateContext}${outputContract}${deliverableContract}${acceptanceContract}${upstreamEvidence}${evidenceContract}\n\nReturn exactly one raw JSON object with: verdict ('accepted' or 'rejected'), criteria [{name, passed, detail}], issues (an array of strings), and required_revisions (an array of strings). Include every field declared by the output schema using its exact field name. Treat the upstream execution evidence above as authoritative Control Plane evidence. The evidence_snapshot_revision is the bundle assembly version and naturally advances after node completion; do not reject solely because an upstream result cites an earlier revision. Do not use Markdown or add prose before or after the JSON.`
        : `The DAG Proposal has been confirmed and this is an execution turn. Perform the assigned work now; do not return another Proposal or merely announce future work.\n\n${runtimeCapabilityPrompt(dag, task, node)}\n\n${task.objective}${missionContext}${stateContext}${dependencyContext}${outputContract}${deliverableContract}${acceptanceContract}${reviewFeedback}${controlledLoopFeedback}${completionFeedback}${workspaceRecovery}${evidenceContract}`;
      agentRun.input_digest = createHash("sha256").update(content).digest("hex");
      saveAgentRun(agentRun);
      const result = await this.options.turnHandler({
        sessionId: session.session_id,
        content,
        allowedToolNames: allowedTools(dag, task, node),
        maxToolRounds: task.budget.max_tool_rounds,
        accumulatedToolRounds: 0,
        signal: nodeController.signal,
        // Background DAG turns cannot reach a Desktop through the hidden child
        // Session; rewrite capability requests to the Workspace-owning Session
        // so a connected My Mate Desktop can authorize sandboxed writes.
        onDesktopCapability: this.options.desktopCapabilityHandler
          ? (request) => this.options.desktopCapabilityHandler!({
              ...request,
              session_id: codingWorkspaceOwnerSessionId,
            })
          : undefined,
        onStarted: ({ checkpointId }) => {
          recordRunEvent(
            "checkpoint.saved",
            "info",
            "Execution checkpoint saved.",
            { checkpoint_available: Boolean(checkpointId) },
            `checkpoint.saved:${checkpointId}`,
          );
          appendDagNodeEvent({
            dag,
            node,
            type: "checkpoint.saved",
            payload: { checkpoint_id: checkpointId || null, agent_run_id: agentRun.agent_run_id },
            idempotencySuffix: checkpointId || agentRun.agent_run_id,
          });
        },
        onDelta: (text) => {
          if (!text) return;
          if (node.role === "reviewer") {
            if (!structuredProgressRecorded) {
              structuredProgressRecorded = true;
              recordRunEvent(
                "agent.progress",
                "running",
                "Reviewer is evaluating the upstream evidence against the acceptance contract.",
                { phase: "evaluating_acceptance", evidence_mode: effectiveReviewEvidenceMode },
                `agent.progress:structured-result:${agentRun.agent_run_id}`,
              );
            }
            return;
          }
          deltaBuffer += text;
          if (deltaBuffer.length >= 240 || Date.now() - lastDeltaFlushAt >= 300) flushNarrativeDelta();
        },
        onReasoningDelta: (text) => {
          if (!text) return;
          reasoningBuffer += text;
          if (reasoningBuffer.length >= 240 || Date.now() - lastReasoningFlushAt >= 300) flushReasoningDelta();
        },
        onToolProgress: (progress) => {
          flushNarrativeDelta();
          flushReasoningDelta();
          const eventType = progress.status === "running"
            ? "tool.started"
            : progress.status === "pending_approval"
              ? "tool.waiting_approval"
              : progress.status === "succeeded"
                ? "tool.completed"
                : "tool.failed";
          const eventStatus = progress.status === "running"
            ? "running"
            : progress.status === "pending_approval"
              ? "waiting"
              : progress.status === "succeeded"
                ? "succeeded"
                : "failed";
          recordRunEvent(
            eventType,
            eventStatus,
            progress.summary || `${progress.tool_name} ${progress.status}.`,
            {
              action_id: progress.action_id,
              tool_name: progress.tool_name,
              risk_level: progress.risk_level,
              tool_status: progress.status,
            },
            `tool:${progress.action_id}:${progress.status}`,
          );
        },
      });
      // A Supervisor may have reclaimed the lease while the provider turn was
      // in flight. Do not let a stale attempt commit its result into the new
      // execution generation.
      assertCurrentDagLease(dag.dag_id);
      flushNarrativeDelta();
      flushReasoningDelta();
      usedToolRounds = result.toolRoundsUsed || 0;
      workspaceRuntimeFailure = workspaceRuntimeFailureForSession(session.session_id);
      assertChildTurnDidNotFail(result, session.session_id, dag.workspace_id);
      const persistedToolActions = listConversationActions(session.session_id).length;
      const providerCompletedAtBudget = result.providerEvidence?.completion_contract?.status === "satisfied";
      if (Math.max(usedToolRounds, persistedToolActions) >= task.budget.max_tool_rounds && !providerCompletedAtBudget) {
        throw Object.assign(
          new Error(`Agent Task reached its ${task.budget.max_tool_rounds}-round tool budget.`),
          { code: "agent_task_tool_budget_exhausted" },
        );
      }
      if (nodeController.signal.aborted || getAgentDag(dag.workspace_id, dag.dag_id)?.status === "cancelled") {
        throw Object.assign(new Error("Agent DAG was cancelled."), { code: "agent_dag_cancelled" });
      }
      let summary = resultText(result);
      let reviewerOutput = node.role === "reviewer" ? parseReviewerOutput(summary) : null;
      if (node.role === "reviewer" && !reviewerOutput) {
        const correction = await this.options.turnHandler({
          sessionId: session.session_id,
          content: `Your previous Reviewer response did not match the required wire format. Return the same verdict again as exactly one raw JSON object matching this schema, with no Markdown fence, introduction, explanation, tool request, or trailing text:\n${JSON.stringify(executableOutputContract, null, 2)}\nEvery issues and required_revisions item must be a JSON string, never an object. Include every required field using its exact field name.`,
          allowedToolNames: [],
          maxToolRounds: task.budget.max_tool_rounds,
          accumulatedToolRounds: usedToolRounds,
          signal: nodeController.signal,
          onDelta: () => {},
        });
        assertCurrentDagLease(dag.dag_id);
        usedToolRounds += correction.toolRoundsUsed || 0;
        summary = resultText(correction);
        reviewerOutput = parseReviewerOutput(summary);
        if (!reviewerOutput) {
          throw Object.assign(new Error("Reviewer must return exactly one valid JSON object without Markdown or trailing text."), { code: "reviewer_output_invalid" });
        }
      }
      const parsedSummary = parseJsonObject(summary);
      recordRunEvent(
        "agent.progress",
        "running",
        "Validating the returned result and durable evidence.",
        { phase: "validating_output", evidence_mode: effectiveReviewEvidenceMode },
        `agent.progress:validating-output:${agentRun.agent_run_id}`,
      );
      const eventResult = reviewerOutput?.output || parsedSummary;
      recordRunEvent(
        "agent.message.completed",
        "succeeded",
        "Agent returned its result.",
        {
          structured_result: Boolean(eventResult),
          ...(eventResult ? { result: eventResult } : { text: summary }),
        },
        `agent.message.completed:${agentRun.agent_run_id}`,
      );
      const artifacts = artifactReferences(session.session_id, agentRun.agent_run_id);
      const structuredOutput = reviewerOutput?.output || parsedSummary || (executableOutputContract ? parseExpectedOutput(summary, task.expected_output) : null) || { text: summary };
      assertExecutionEvidence(task, session.session_id, structuredOutput);
      const verdict = reviewerOutput?.verdict || null;
      const accepted = verdict?.verdict !== "rejected";
      const output = { session_id: session.session_id, ...structuredOutput, ...(verdict ? { review: verdict } : {}) };
      const completionAssessment = assessNodeCompletion({
        result,
        task,
        summary,
        structuredOutput,
        artifacts,
        sessionId: session.session_id,
      });
      const completionAttempts = Math.max(0, Number(node.metadata.completion_attempts || 0)) + 1;
      const maxCompletionAttempts = completionAttemptLimit(dag, node, task);
      const completionOutcome: "completed" | "repeat" | "limit" | "blocked" | "failed" = completionAssessment.satisfied
        ? "completed"
        : completionAssessment.failed
          ? "failed"
        : completionAssessment.blocked
          ? "blocked"
          : completionAttempts >= maxCompletionAttempts
            ? "limit"
            : "repeat";
      const loopConfig = controlledLoopConfig(node);
      const iterationRuntimeSeconds = Math.max(1, Math.ceil((Date.now() - startedAt) / 1_000));
      const measuredUsage = loopUsage(result, content, summary, task);
      usedTokens = measuredUsage.tokens;
      usedEstimatedCostUsd = measuredUsage.estimatedCostUsd;
      const sessionAggregate = getTaskCheckpointSessionAggregate(session.session_id, dag.workspace_id);
      if (sessionAggregate) {
        const aggregateUsage = projectedAgentRunUsage({ ...agentRun, session_id: session.session_id });
        if (aggregateUsage) {
          usedTokens = aggregateUsage.total_tokens;
          usedEstimatedCostUsd = aggregateUsage.estimated_cost_usd || 0;
        }
      }
      const loopActions = loopConfig ? listConversationActions(session.session_id) : [];
      if (loopConfig?.side_effect_policy === "require_idempotency") {
        const unsafeAction = loopActions.find((action) => (action.risk_level === "T2" || action.risk_level === "T3") && !action.idempotency_key);
        if (unsafeAction) {
          throw Object.assign(new Error(`Controlled loop side effect ${unsafeAction.tool_name} has no stable idempotency key.`), { code: "loop_side_effect_idempotency_required" });
        }
      }
      const previousLoopState = controlledLoopState(node);
      // Attempt-local transport fields such as the child session id change on
      // every revision and must not count as business progress.
      const outputDigest = createHash("sha256").update(JSON.stringify(structuredOutput)).digest("hex");
      agentRun.output_digest = outputDigest;
      const actionSignatureCounts = { ...previousLoopState.action_signature_counts };
      for (const action of loopActions) {
        const signature = `${action.tool_name}:${action.arguments_digest}`;
        actionSignatureCounts[signature] = (actionSignatureCounts[signature] || 0) + 1;
      }
      const loopState: ControlledLoopRuntimeState = {
        iteration: previousLoopState.iteration + 1,
        tokens: previousLoopState.tokens + usedTokens,
        estimated_cost_usd: Number((previousLoopState.estimated_cost_usd + usedEstimatedCostUsd).toFixed(8)),
        runtime_seconds: previousLoopState.runtime_seconds + iterationRuntimeSeconds,
        tool_rounds: previousLoopState.tool_rounds + Math.max(usedToolRounds, loopActions.length),
        no_progress_count: previousLoopState.last_output_digest === outputDigest ? previousLoopState.no_progress_count + 1 : 0,
        repeated_tool_call_count: Math.max(0, ...Object.values(actionSignatureCounts).map((count) => count - 1)),
        last_output_digest: outputDigest,
        action_signature_counts: actionSignatureCounts,
        limit_reason: null,
      };
      const loopSatisfied = loopConfig ? completionAssessment.satisfied && evaluateCondition(loopConfig.until, { ...dag.state, ...output, output }) : true;
      const loopLimitReason = loopConfig && !loopSatisfied ? controlledLoopLimit(loopConfig, loopState) : null;
      loopState.limit_reason = loopLimitReason;
      const loopOutcome: "none" | "completed" | "repeat" | "limit" = !loopConfig
        ? "none"
        : loopSatisfied
          ? "completed"
          : loopLimitReason
            ? "limit"
            : "repeat";
      const continuationOutcome: "completed" | "repeat" | "limit" | "blocked" | "failed" = workspaceRuntimeFailure
        ? "blocked"
        : loopConfig
          ? loopOutcome === "none" ? "completed" : loopOutcome
          : completionOutcome;
      captureDagNodeEvidence({ dag, node, kind: "output", value: { output, artifact_refs: artifacts } });
      runJsonStorageTransaction(() => {
      task.status = continuationOutcome === "repeat"
        ? "queued"
        : continuationOutcome === "failed"
          ? "failed"
        : continuationOutcome === "limit" || continuationOutcome === "blocked"
          ? "blocked"
          : accepted ? "completed" : "blocked";
      node.status = task.status;
      node.metadata = {
        ...node.metadata,
        completion_attempts: completionAttempts,
        max_completion_attempts: maxCompletionAttempts,
        completion_contract_satisfied: completionAssessment.satisfied,
        completion_contract_issues: completionAssessment.issues,
        completion_missing_artifacts: completionAssessment.missing_artifacts,
        ...(continuationOutcome === "repeat" ? { next_execution_origin: "revision" } : {}),
      };
      const { workspace_recovery: _workspaceRecovery, ...taskContextWithoutRecovery } = task.context;
      task.context = completionAssessment.satisfied
        ? { ...taskContextWithoutRecovery, completion_feedback: null }
        : {
            ...task.context,
            completion_feedback: {
              attempt: completionAttempts,
              max_attempts: maxCompletionAttempts,
              issues: completionAssessment.issues,
              missing_artifacts: completionAssessment.missing_artifacts,
              previous_output: output,
            },
          };
      if (workspaceRuntimeFailure) {
        task.context = {
          ...task.context,
          workspace_recovery: {
            reason: "workspace_runtime_unavailable",
            instruction: "Resume from persisted Workspace state. Do not repeat successful actions; continue with the failed command after the runtime is available.",
            ...workspaceRuntimeFailure,
          },
        };
      }
      if (loopConfig) {
        node.metadata = {
          ...node.metadata,
          controlled_loop: loopState,
          loop_condition_satisfied: loopSatisfied,
          loop_last_output: output,
          ...(loopOutcome === "repeat" ? { next_execution_origin: "revision" } : {}),
        };
        task.context = {
          ...task.context,
          controlled_loop_feedback: {
            iteration: loopState.iteration,
            previous_output: output,
            completion_condition: loopConfig.until,
          },
        };
      }
      if (node.role === "reviewer") node.metadata = {
        ...node.metadata,
        review_verdict: verdict!.verdict,
        review: verdict,
        evidence_stage: effectiveReviewEvidenceMode,
        evidence_stage_status: accepted ? (effectiveReviewEvidenceMode === "simulated" ? "simulation_accepted" : "verified") : "rejected",
        requires_live_verification: effectiveReviewEvidenceMode === "simulated" && reviewedNodes.some((reviewedNode) => reviewedNode.metadata.requires_live_verification === true),
      };
      // An AgentRun represents one bounded attempt. The node owns the durable
      // continuation/waiting state, while each finished attempt remains an
      // immutable audit record.
      agentRun.status = continuationOutcome === "failed"
        ? "failed"
        : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
          ? "waiting_human"
          : "completed";
      agentRun.error_code = continuationOutcome === "failed"
        ? "agent_reported_failure"
        : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
          ? "agent_reported_blocked"
          : null;
      agentRun.error_message = agentRun.error_code ? completionAssessment.issues.join(" ").slice(0, 2_000) : null;
      agentRun.session_id = session.session_id;
      agentRun.finished_at = nowIso();
      saveAgentRun(agentRun);
      saveAgentTask(task, { recovery: continuationOutcome === "repeat" });
      updateSubAgentSessionLifecycle({
        sessionId: session.session_id,
        status: continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
            ? "waiting_human"
            : "completed",
        objective: task.objective,
        summary,
        taskStatus: task.status,
      });
      const executionEvidence = executionEvidenceForSession(session.session_id);
      const savedResult = saveAgentResult({
        task_id: task.task_id,
        agent_run_id: agentRun.agent_run_id,
        status: completionAssessment.satisfied ? "completed" : completionAssessment.failed ? "failed" : "blocked",
        summary,
        output,
        artifact_refs: artifacts,
        verification: {
          status: completionAssessment.satisfied
            ? node.role === "reviewer" || !node.reviewer_node_id ? "verified" : "unverified"
            : "rejected",
          reviewer_agent_run_id: node.role === "reviewer" ? agentRun.agent_run_id : null,
          evidence: node.role === "reviewer"
            ? { review: verdict, execution: executionEvidence, completion_contract: completionAssessment, evidence_mode: effectiveReviewEvidenceMode, requires_live_verification: node.metadata.requires_live_verification === true }
            : { execution: executionEvidence, completion_contract: completionAssessment },
        },
        error_code: completionAssessment.satisfied
          ? null
          : workspaceRuntimeFailure?.failed_action.error_code || (completionAssessment.failed ? "agent_reported_failure" : "agent_task_incomplete"),
      });
      for (const artifact of artifacts) {
        recordRunEvent(
          "artifact.created",
          "succeeded",
          `${artifact.name || "Artifact"} is ready.`,
          { artifact_id: artifact.artifact_id, name: artifact.name, kind: artifact.kind, uri: artifact.uri },
          `artifact.created:${artifact.artifact_id}`,
        );
      }
      const nextState = structuredClone(dag.state);
      const nextDag = { ...dag, state: nextState };
      assignAtPath(nextState, `nodes.${node.node_id}`, { summary, output, artifact_refs: artifacts });
      projectNodeStateOutput(nextDag, node, output);
      dag.state = nextState;
      dag.state_revision += 1;
      if (node.role === "reviewer") {
        for (const reviewTaskId of reviewedIds) {
          verifyAgentTaskResult(reviewTaskId, agentRun.agent_run_id, { review: verdict, result_id: savedResult.result_id }, accepted);
        }
      }
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: completionAssessment.satisfied ? "task.result" : "task.progress", fromAgentRunId: agentRun.agent_run_id, toAgentRunId: parentRun?.agent_run_id || null, correlationId: task.task_id, causationId: null, idempotencyKey: `${completionAssessment.satisfied ? "task.result" : "task.incomplete"}:${agentRun.agent_run_id}`, payload: { summary, result_id: savedResult.result_id, completion_outcome: continuationOutcome, completion_issues: completionAssessment.issues }, artifactRefs: artifacts });
      recordRunEvent(
        "handoff.returned",
        continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
            ? "waiting"
            : "succeeded",
        continuationOutcome === "repeat"
          ? `${task.binding_snapshot.agent_name} returned a partial result; another execution attempt was scheduled.`
          : continuationOutcome === "failed"
          ? `${task.binding_snapshot.agent_name} returned a failed result to the Orchestrator.`
          : accepted
          ? `${task.binding_snapshot.agent_name} returned the result to the Orchestrator.`
          : `${task.binding_snapshot.agent_name} returned a result that needs revision.`,
        { artifact_count: artifacts.length, accepted, loop_outcome: loopOutcome, completion_outcome: continuationOutcome, iteration: loopState.iteration, completion_issues: completionAssessment.issues },
        `handoff.returned:${agentRun.agent_run_id}`,
      );
      recordRunEvent(
        continuationOutcome === "failed" ? "agent.failed" : "agent.completed",
        continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
            ? "waiting"
            : "succeeded",
        continuationOutcome === "repeat"
          ? `${task.title} is incomplete; continuation attempt ${completionAttempts + 1}/${maxCompletionAttempts} was scheduled.`
          : continuationOutcome === "failed"
            ? `${task.title} failed: ${completionAssessment.issues.join(" ")}`
            : accepted && completionAssessment.satisfied
              ? `${task.title} completed.`
              : `${task.title} needs revision.`,
        { artifact_count: artifacts.length, accepted, loop_outcome: loopOutcome, completion_outcome: continuationOutcome, iteration: loopState.iteration, completion_issues: completionAssessment.issues },
        `agent.completed:${agentRun.agent_run_id}`,
      );
      if (loopConfig) {
        appendDagNodeEvent({ dag, node, type: "loop.iteration.completed", payload: { agent_run_id: agentRun.agent_run_id, iteration: loopState.iteration, execution_origin: agentRun.execution_origin, condition_satisfied: loopSatisfied, metrics: loopState } });
      }
      if (workspaceRuntimeFailure) {
        this.ensureWorkspaceRuntimeGate(dag, node, task, workspaceRuntimeFailure, "execution_blocked");
        appendDagNodeEvent({
          dag,
          node,
          type: "node.waiting_human",
          payload: {
            agent_run_id: agentRun.agent_run_id,
            child_session_id: session.session_id,
            reason: "workspace_runtime_unavailable",
            error_code: workspaceRuntimeFailure.failed_action.error_code,
            successful_action_count: workspaceRuntimeFailure.successful_actions.length,
          },
          idempotencySuffix: workspaceRuntimeFailure.failed_action.action_id,
        });
      } else if (loopOutcome === "repeat") {
        appendDagNodeEvent({ dag, node, type: "loop.iteration.scheduled", payload: { next_iteration: loopState.iteration + 1, execution_origin: "revision" } });
      } else if (loopOutcome === "limit") {
        const gate = createAgentDagGate({
          dag,
          node,
          task,
          config: {
            gate_type: "input",
            prompt: `Controlled loop stopped at ${loopLimitReason}. Choose continue, accept_partial, or stop.`,
            input_schema: { type: "object", properties: { decision: { enum: ["continue", "accept_partial", "stop"] }, max_iterations: { type: "integer", minimum: loopState.iteration + 1 } }, required: ["decision"] },
            auto_resume: true,
          },
        });
        node.metadata = { ...node.metadata, loop_limit_gate_id: gate.gate_id };
        appendDagNodeEvent({ dag, node, type: "loop.limit.reached", payload: { gate_id: gate.gate_id, reason: loopLimitReason, iteration: loopState.iteration, metrics: loopState } });
        appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, reason: loopLimitReason } });
      } else if (continuationOutcome === "repeat") {
        appendDagNodeEvent({ dag, node, type: "node.completion.incomplete", payload: { agent_run_id: agentRun.agent_run_id, attempt: completionAttempts, max_attempts: maxCompletionAttempts, issues: completionAssessment.issues, missing_artifacts: completionAssessment.missing_artifacts } });
        appendDagNodeEvent({ dag, node, type: "node.completion.retry_scheduled", payload: { next_attempt: completionAttempts + 1, max_attempts: maxCompletionAttempts, execution_origin: "revision" } });
      } else if (continuationOutcome === "limit") {
        const gate = createAgentDagGate({
          dag,
          node,
          task,
          config: {
            gate_type: "input",
            prompt: `The Agent reached its completion-attempt limit with unresolved work: ${completionAssessment.issues.join(" ")} Choose continue, accept_partial, or stop.`,
            input_schema: { type: "object", properties: { decision: { enum: ["continue", "accept_partial", "stop"] }, max_completion_attempts: { type: "integer", minimum: completionAttempts + 1 } }, required: ["decision"] },
            auto_resume: true,
          },
        });
        node.metadata = { ...node.metadata, completion_limit_gate_id: gate.gate_id };
        appendDagNodeEvent({ dag, node, type: "node.completion.limit_reached", payload: { gate_id: gate.gate_id, attempt: completionAttempts, max_attempts: maxCompletionAttempts, issues: completionAssessment.issues } });
        appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, reason: "completion_attempt_limit" } });
      } else if (continuationOutcome === "blocked") {
        // If the turn was actually defeated by missing Workspace write
        // authorization (not by semantic incompleteness), convert the dead
        // blocked state into a resolvable workspace_authorization Gate.
        const workspaceAuthorizationFailed = !workspaceWriteAuthorizedForDag(dag) &&
          nodeNeedsWorkspaceAuthorization(dag, node) &&
          listConversationActions(session.session_id).some((action) =>
            typeof action.error_code === "string" && WORKSPACE_AUTHORIZATION_ERROR_CODES.has(action.error_code)
          );
        if (workspaceAuthorizationFailed) {
          const recovery = workspaceFailureForSession(session.session_id, WORKSPACE_AUTHORIZATION_ERROR_CODES);
          if (recovery) {
            task.context = {
              ...task.context,
              workspace_recovery: {
                reason: "workspace_authorization_required",
                instruction: "Resume from persisted Workspace state after authorization. Do not repeat successful actions.",
                ...recovery,
              },
            };
            saveAgentTask(task, { recovery: true });
          }
          this.ensureWorkspaceAuthorizationGate(dag, node, task, "execution_blocked");
        } else {
          appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id, reason: "completion_contract_blocked", issues: completionAssessment.issues } });
        }
      } else if (continuationOutcome === "failed") {
        appendDagNodeEvent({
          dag,
          node,
          type: "node.failed",
          payload: { agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id, reason: "agent_reported_failure", issues: completionAssessment.issues },
        });
      } else {
        appendDagNodeEvent({
          dag,
          node,
          type: accepted ? "node.completed" : "node.waiting_human",
          payload: { agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id, accepted, artifact_count: artifacts.length },
        });
      }
      this.saveDag(dag, { recovery: continuationOutcome === "repeat" });
      });
      await this.emitNodeActivity(dag, node, task, {
        agentRunId: agentRun.agent_run_id,
        childSessionId: session.session_id,
        status: continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked"
            ? "waiting_human"
            : "completed",
        summary: continuationOutcome === "repeat"
          ? `${task.title} is incomplete; continuation attempt ${completionAttempts + 1}/${maxCompletionAttempts} was scheduled.`
          : summary,
      });
      if (continuationOutcome === "completed" && accepted) await this.options.onNodeCompleted?.({
        sessionId: session.session_id,
        dagId: dag.dag_id,
        nodeId: node.node_id,
        summary,
        reviewerAccepted: node.role === "reviewer" && accepted,
      });
    } catch (error) {
      flushNarrativeDelta();
      flushReasoningDelta();
      const message = error instanceof Error ? error.message : "Sub Agent execution failed.";
      const paused = isManualPauseSignal(dagSignal) || getAgentDag(dag.workspace_id, dag.dag_id)?.status === "paused";
      if (paused) {
        const pausedDag = getAgentDag(dag.workspace_id, dag.dag_id);
        if (pausedDag?.status === "paused") Object.assign(dag, pausedDag);
        // The durable pause transition has already returned the task/node to
        // the queued frontier.  Keep this bounded attempt auditable as an
        // interruption, without overwriting the frontier as cancelled/failed.
        agentRun.status = "waiting_human";
        agentRun.error_code = "agent_dag_paused";
        agentRun.error_message = message.slice(0, 2_000);
        agentRun.finished_at = null;
        agentRun.metadata = {
          ...agentRun.metadata,
          interruption: { kind: "manual_pause", paused_at: nowIso() },
        };
        saveAgentRun(agentRun);
        if (subAgentSessionId) {
          updateSubAgentSessionLifecycle({
            sessionId: subAgentSessionId,
            status: "waiting_human",
            objective: task.objective,
            summary: "Task paused and saved for resume.",
            taskStatus: "queued",
          });
        }
        recordRunEvent(
          "agent.progress",
          "waiting",
          `${task.title} paused and saved for resume.`,
          { interruption: "manual_pause", error_code: "agent_dag_paused" },
          `agent.paused:${agentRun.agent_run_id}`,
        );
        await this.emitNodeActivity(dag, node, task, {
          agentRunId: agentRun.agent_run_id,
          childSessionId: subAgentSessionId,
          status: "waiting_human",
          summary: `${task.title} paused and saved for resume.`,
        });
        return;
      }
      const dagAbortCode = signalCode(dagSignal);
      const leaseLost = dagAbortCode === "agent_dag_lease_lost" || (error as { code?: string })?.code === "agent_dag_lease_lost";
      const cancelled = dagAbortCode === "agent_dag_cancelled" || (error as { code?: string })?.code === "agent_dag_cancelled" || getAgentDag(dag.workspace_id, dag.dag_id)?.status === "cancelled";
      if (leaseLost) {
        // Recovery owns the durable transition for the interrupted attempt.
        // The stale Runner must not mark its node failed or write its old
        // AgentRun after the Supervisor has moved the frontier to replay.
        throw Object.assign(new Error("Agent DAG execution lease was lost."), {
          code: "agent_dag_lease_lost",
          recoverable: true,
        });
      }
      if (cancelled) {
        const cancelledDag = getAgentDag(dag.workspace_id, dag.dag_id);
        if (cancelledDag?.status === "cancelled") Object.assign(dag, cancelledDag);
      }
      workspaceRuntimeFailure ||= subAgentSessionId ? workspaceRuntimeFailureForSession(subAgentSessionId) : null;
      const errorWorkspaceCode = typeof (error as { workspace_error_code?: unknown })?.workspace_error_code === "string"
        ? String((error as { workspace_error_code: string }).workspace_error_code)
        : null;
      const runtimeBlocked = !cancelled && Boolean(workspaceRuntimeFailure || (errorWorkspaceCode && RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES.has(errorWorkspaceCode)));
      if (!workspaceRuntimeFailure && runtimeBlocked && errorWorkspaceCode) {
        workspaceRuntimeFailure = {
          failed_action: {
            action_id: typeof (error as { action_id?: unknown })?.action_id === "string" ? String((error as { action_id: string }).action_id) : agentRun.agent_run_id,
            tool_name: "workspace_run_command",
            error_code: errorWorkspaceCode,
          },
          successful_actions: [],
        };
      }
      const failure = classifyAgentDagExecutionFailure({
        cancelled,
        workspaceRuntimeErrorCode: runtimeBlocked ? workspaceRuntimeFailure!.failed_action.error_code : null,
        timedOut: !cancelled && !leaseLost && nodeController.signal.aborted,
        error: leaseLost ? dagSignal.reason : error,
      });
      const failureErrorCode = failure.errorCode;
      const providerBlocked = failure.disposition === "provider_configuration";
      captureDagNodeEvidence({ dag, node, kind: "output", value: { error_code: failureErrorCode, message, cancelled, provider_blocked: providerBlocked, workspace_runtime_blocked: runtimeBlocked } });
      runJsonStorageTransaction(() => {
      task.status = cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "blocked" : "failed";
      node.status = cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "blocked" : "failed";
      node.metadata = {
        ...node.metadata,
        error_code: failureErrorCode,
        error_message: message.slice(0, 2_000),
        ...(providerBlocked ? {
          blocked_reason: "provider_configuration",
          provider_configuration_block: {
            error_code: failureErrorCode,
            message: message.slice(0, 2_000),
            blocked_at: nowIso(),
          },
        } : {}),
      };
      if (runtimeBlocked && workspaceRuntimeFailure) {
        this.ensureWorkspaceRuntimeGate(dag, node, task, workspaceRuntimeFailure, "execution_error");
      }
      agentRun.status = cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting_human" : "failed";
      agentRun.error_code = failureErrorCode;
      agentRun.error_message = message.slice(0, 2_000);
      agentRun.finished_at = providerBlocked || runtimeBlocked ? null : nowIso();
      saveAgentRun(agentRun);
      saveAgentTask(task);
      if (subAgentSessionId) {
        updateSubAgentSessionLifecycle({
          sessionId: subAgentSessionId,
          status: cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting_human" : "failed",
          objective: task.objective,
          summary: message,
          taskStatus: task.status,
        });
      }
      recordRunEvent(
        cancelled ? "agent.cancelled" : providerBlocked || runtimeBlocked ? "agent.progress" : "agent.failed",
        cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting" : "failed",
        cancelled ? `${task.title} was cancelled.` : providerBlocked ? `${task.title} is waiting for Provider configuration.` : runtimeBlocked ? `${task.title} is waiting for the isolated Workspace runtime.` : message,
        { error_code: agentRun.error_code, provider_configuration_blocked: providerBlocked, workspace_runtime_blocked: runtimeBlocked },
        `${cancelled ? "agent.cancelled" : providerBlocked ? "agent.provider_blocked" : runtimeBlocked ? "agent.workspace_runtime_blocked" : "agent.failed"}:${agentRun.agent_run_id}`,
      );
      saveAgentResult({ task_id: task.task_id, agent_run_id: agentRun.agent_run_id, status: cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "blocked" : "failed", summary: message, output: subAgentSessionId ? { session_id: subAgentSessionId } : {}, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { provider_configuration_blocked: providerBlocked, workspace_runtime_blocked: runtimeBlocked } }, error_code: agentRun.error_code });
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: cancelled ? "task.cancel" : providerBlocked || runtimeBlocked ? "task.blocked" : "task.failed", fromAgentRunId: agentRun.agent_run_id, toAgentRunId: parentRun?.agent_run_id || null, correlationId: task.task_id, causationId: null, idempotencyKey: `${cancelled ? "task.cancel" : providerBlocked ? "task.provider_blocked" : runtimeBlocked ? "task.workspace_runtime_blocked" : "task.failed"}:${agentRun.agent_run_id}`, payload: { error_code: agentRun.error_code, message, reason: providerBlocked ? "provider_configuration" : runtimeBlocked ? "workspace_runtime_unavailable" : undefined }, artifactRefs: [] });
      appendDagNodeEvent({ dag, node, type: providerBlocked || runtimeBlocked ? "node.waiting_human" : "node.failed", payload: { agent_run_id: agentRun.agent_run_id, error_code: agentRun.error_code, cancelled, message, reason: providerBlocked ? "provider_configuration" : runtimeBlocked ? "workspace_runtime_unavailable" : undefined } });
      this.saveDag(dag);
      });
      await this.emitNodeActivity(dag, node, task, {
        agentRunId: agentRun.agent_run_id,
        childSessionId: subAgentSessionId,
        status: cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting_human" : "failed",
        summary: message,
      });
    } finally {
      clearTimeout(timeout);
      dagSignal.removeEventListener("abort", cancelNode);
      if (isManualPauseSignal(dagSignal)) {
        const pausedDag = getAgentDag(dag.workspace_id, dag.dag_id);
        if (pausedDag?.status === "paused" || pausedDag?.status === "ready") {
          Object.assign(dag, pausedDag);
        }
        return;
      }
      if (signalCode(dagSignal) === "agent_dag_lease_lost") {
        const persisted = getAgentDag(dag.workspace_id, dag.dag_id);
        if (persisted) Object.assign(dag, persisted);
      } else {
        dag.budget_usage.runtime_seconds += Math.ceil((Date.now() - startedAt) / 1000);
        if (!projectedAgentRunUsage(agentRun) && (usedTokens > 0 || usedToolRounds > 0)) {
          const evidence = agentRun.metadata.usage_summary && typeof agentRun.metadata.usage_summary === "object"
            ? agentRun.metadata.usage_summary as Record<string, unknown>
            : {};
          agentRun.metadata = {
            ...agentRun.metadata,
            usage_summary: {
              ...evidence,
              source: "provider_evidence_fallback",
              input_tokens: Math.max(0, usedTokens),
              reported_input_tokens: 0,
              estimated_input_tokens: Math.max(0, usedTokens),
              output_tokens: 0,
              total_tokens: Math.max(0, usedTokens),
              tool_rounds: Math.max(0, usedToolRounds),
              input_token_accounting: "estimated",
              estimated_cost_usd: usedEstimatedCostUsd > 0 ? usedEstimatedCostUsd : null,
              cost_status: usedEstimatedCostUsd > 0 ? "complete" : "unavailable",
            } satisfies AgentRunUsageProjection,
          };
          saveAgentRun(agentRun, { recovery: agentRun.status !== "running" });
        }
        reconcileAgentDagUsage(dag);
        dag.updated_at = nowIso();
        const persisted = getAgentDag(dag.workspace_id, dag.dag_id);
        if (persisted?.status === "cancelled" || persisted?.status === "paused") {
          persisted.budget_usage = dag.budget_usage;
          persisted.updated_at = dag.updated_at;
          Object.assign(dag, persisted);
        }
        this.saveDag(dag);
      }
    }
  }
}

// State projection, edge routing and retry/failure classification.
import { createHash } from "node:crypto";
import path from "node:path";
import { getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import { appendAgentDagEvent, appendAgentDagRouteDecision, listLatestAgentDagRouteEvents } from "./agent-dag-event-store.js";
import type { AgentDagCondition, AgentDagEventRecord, AgentDagNode, AgentDagRecord, AgentDagRouteDecision } from "./types.js";
import { isPlainObject } from "./utils.js";
import { evaluateEdgeCondition, routingPortsMatch, type EdgeConditionContext, type EdgeConditionEvaluation } from "./runtime/edge-condition.js";
import { runtimeNodeStatePath } from "./dag-definition-runtime-adapter.js";
import { activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { parseJsonObject, parseExpectedOutput } from "./agent-dag-completion.js";

export function pathParts(path: string): string[] {
  return path
    .trim()
    .replace(/^\$\.?/u, "")
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function valueAtPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of pathParts(path)) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function assignAtPath(target: Record<string, unknown>, path: string, value: unknown, reducer: "replace" | "merge" | "append" = "replace"): void {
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

export function stateOutputValue(output: Record<string, unknown>, sourcePath: string): unknown {
  const direct = valueAtPath(output, sourcePath);
  if (direct !== undefined) return direct;
  const parts = pathParts(sourcePath);
  const outputIndex = Math.max(parts.indexOf("output"), parts.indexOf("typed_output"));
  if (outputIndex < 0) return undefined;
  const relativePath = parts.slice(outputIndex + 1).join(".");
  return relativePath ? valueAtPath(output, relativePath) : output;
}

export function stateSchemaAllowsTopLevelAlias(dag: AgentDagRecord, key: string): boolean {
  if (!isPlainObject(dag.state_schema) || dag.state_schema.type !== "object") return true;
  const properties = isPlainObject(dag.state_schema.properties) ? dag.state_schema.properties : {};
  return Object.prototype.hasOwnProperty.call(properties, key) || dag.state_schema.additionalProperties !== false;
}

export function projectNodeStateOutput(dag: AgentDagRecord, node: AgentDagNode, output: Record<string, unknown>, missingOnly = false): boolean {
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

export function reconcileCompletedNodeState(dag: AgentDagRecord): boolean {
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

export function evaluateCondition(condition: AgentDagCondition | null, state: Record<string, unknown>, dag?: AgentDagRecord): boolean {
  if (!condition) return true;
  const actual = valueAtPath(state, dag ? runtimeNodeStatePath(dag, condition.path) : condition.path);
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

export function edgeConditionEvaluation(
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

export function terminalRouteStatus(status: AgentDagNode["status"]): boolean {
  return status === "completed" || status === "blocked" || status === "failed" || status === "skipped" || status === "cancelled";
}

export function routeObservedValue(value: unknown): unknown {
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}...[truncated]` : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return `[array:${value.length}]`;
  return "[object]";
}

export function sourceRoutingPort(dag: AgentDagRecord, node: AgentDagNode): string {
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

export function routeDecisionForSource(dag: AgentDagRecord, node: AgentDagNode): AgentDagRouteDecision | null {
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

export function latestRouteEvents(dag: AgentDagRecord): Map<string, AgentDagEventRecord<AgentDagRouteDecision>> {
  const result = new Map<string, AgentDagEventRecord<AgentDagRouteDecision>>();
  for (const event of listLatestAgentDagRouteEvents({ workspaceId: dag.workspace_id, dagId: dag.dag_id })) {
    const source = dag.nodes.find((node) => node.node_id === event.node_id);
    // Rework/retry keeps historical route evidence, but queued/running sources
    // cannot reuse a prior success to admit their downstream nodes. All join
    // policies must use terminal decisions from the current source generation.
    if (!source || !terminalRouteStatus(source.status)
      || event.payload.source_status !== source.status
      || event.payload.source_execution_generation !== Number(source.metadata.execution_generation || 0)) continue;
    result.set(event.node_id, event);
  }
  return result;
}

export function persistResolvedRoutes(dag: AgentDagRecord): Map<string, AgentDagEventRecord<AgentDagRouteDecision>> {
  const latest = latestRouteEvents(dag);
  for (const node of dag.nodes) {
    const decision = routeDecisionForSource(dag, node);
    if (!decision) continue;
    const existing = latest.get(node.node_id);
    const edgeIds = (value: AgentDagRouteDecision) => JSON.stringify(value.candidates.map((candidate) => candidate.edge_id).sort());
    const topology = edgeIds(decision);
    const event = existing?.payload.source_status === decision.source_status
      && existing.payload.source_execution_generation === decision.source_execution_generation
      && edgeIds(existing.payload) === topology
      ? existing : appendAgentDagRouteDecision({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      decision,
      idempotencyKey: `route:${node.node_id}:${decision.source_execution_generation}:${decision.source_status}:${createHash("sha256").update(topology).digest("hex")}`,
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

export function explicitRouteState(
  dag: AgentDagRecord,
  node: AgentDagNode,
  routeEvents: Map<string, AgentDagEventRecord<AgentDagRouteDecision>>,
): { explicit: boolean; satisfied: boolean; resolved: boolean } {
  const incoming = dag.edges.filter((edge) => edge.to_node_id === node.node_id);
  if (!incoming.length) return { explicit: false, satisfied: false, resolved: false };
  const sourceIds = [...new Set(incoming.map((edge) => edge.from_node_id))];
  const dependencies = new Set(node.depends_on);
  if (sourceIds.length !== dependencies.size || sourceIds.some((sourceId) => !dependencies.has(sourceId))) {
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
    throw Object.assign(new Error(`Explicit routes do not match dependencies for ${node.node_id}.`), {
      code: "agent_dag_route_dependencies_mismatch",
    });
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

export function unmatchedRouteSources(
  dag: AgentDagRecord,
  node: AgentDagNode,
  routeEvents: Map<string, AgentDagEventRecord<AgentDagRouteDecision>>,
): AgentDagEventRecord<AgentDagRouteDecision>[] {
  const incoming = dag.edges.filter((edge) => edge.to_node_id === node.node_id);
  const sourceIds = [...new Set(incoming.map((edge) => edge.from_node_id))];
  return sourceIds
    .map((sourceId) => routeEvents.get(sourceId))
    .filter((event): event is AgentDagEventRecord<AgentDagRouteDecision> => Boolean(
      event && event.payload.source_status === "completed"
        && event.payload.reason === "no_matching_edge" && event.payload.selected_edge_ids.length === 0,
    ));
}

export function retryNotBefore(node: AgentDagNode): number {
  const value = typeof node.metadata.retry_not_before === "string"
    ? Date.parse(node.metadata.retry_not_before)
    : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

export function isRetryableNodeFailure(errorCode: string): boolean {
  if (errorCode === "agent_task_timeout") return false;
  if (/^agent_(?:review|dependency_result)_/u.test(errorCode)) return false;
  if (!errorCode) return true;
  if (/cancel|abort|rejected/iu.test(errorCode)) return false;
  if (/budget|contract|schema|permission|unauthori[sz]ed|forbidden|invalid|missing|not_found|unavailable_tool|role_binding|snapshot_replaced/iu.test(errorCode)) return false;
  return true;
}

export const PROVIDER_CONFIGURATION_BLOCK_CODES = new Set([
  "conversation_provider_unavailable",
  "agent_provider_unavailable",
  "agent_provider_unverified",
  "agent_provider_credential_missing",
  "agent_model_required",
  "agent_model_unavailable",
  "agent_binding_drift",
  "agent_binding_integrity",
  "provider_connection_not_ready",
  "provider_usage_blocked",
  "provider_authentication_required",
  "provider_certificate_untrusted",
]);

export const PROVIDER_ACCESS_BLOCK_PATTERN = /(?:access_terminated_error|insufficient_quota|usage limit|billing cycle|quota (?:is )?(?:exhausted|depleted)|purchase extra usage|upgrade your plan)/iu;

export function isProviderUsageBlock(error: unknown): boolean {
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


import type { ExecutionShape, OrchestrationDecisionMode } from "./types.js";

/** The effectiveness report keeps a separate vocabulary from execution shape. */
export type ExecutionEffectivenessRouteKind = "direct" | "delegated" | "workflow";

export interface ExecutionClassification {
  orchestration_mode: OrchestrationDecisionMode;
  execution_shape: ExecutionShape;
  effectiveness_route: ExecutionEffectivenessRouteKind;
}

/** Resolve the current shape while preserving an explicit per-turn shape. */
export function executionShapeFromDecisionParts(input: {
  mode: OrchestrationDecisionMode;
  turn_execution_shape?: ExecutionShape | null;
}): ExecutionShape {
  if (input.turn_execution_shape === "direct" || input.turn_execution_shape === "delegated" || input.turn_execution_shape === "durable_dag") {
    return input.turn_execution_shape;
  }
  return input.mode === "direct" ? "direct" : "durable_dag";
}

/** Project execution shape into the stable, observe-only effectiveness buckets. */
export function effectivenessRouteFromExecutionShape(shape: ExecutionShape): ExecutionEffectivenessRouteKind {
  return shape === "durable_dag" ? "workflow" : shape;
}

/** Translate persisted effectiveness labels back to the canonical execution shape. */
export function executionShapeFromEffectivenessRoute(route: ExecutionEffectivenessRouteKind): ExecutionShape {
  return route === "workflow" ? "durable_dag" : route;
}

/** Read legacy labels only at the persistence boundary. Recommendations are not executions. */
export function parseExecutionShape(value: unknown): ExecutionShape | null {
  if (value === "workflow") return "durable_dag";
  if (value === "multi_agent") return "delegated";
  return value === "direct" || value === "delegated" || value === "durable_dag" ? value : null;
}

export function executionShapeFromSessionMetadata(metadata: Record<string, unknown>): ExecutionShape {
  const decision = metadata.orchestration_decision && typeof metadata.orchestration_decision === "object"
    && !Array.isArray(metadata.orchestration_decision)
    ? metadata.orchestration_decision as Record<string, unknown> : {};
  const explicit = parseExecutionShape(decision.turn_execution_shape)
    || parseExecutionShape(decision.selected_shape)
    || parseExecutionShape(metadata.execution_shape_selected);
  if (explicit) return explicit;
  if (typeof metadata.latest_agent_dag_id === "string" && metadata.latest_agent_dag_id.trim()) return "durable_dag";
  if (Array.isArray(metadata.agent_delegations) && metadata.agent_delegations.length > 0) return "delegated";
  return "direct";
}

export function classifyExecution(input: {
  mode: OrchestrationDecisionMode;
  turn_execution_shape?: ExecutionShape | null;
}): ExecutionClassification {
  const executionShape = executionShapeFromDecisionParts(input);
  return {
    orchestration_mode: input.mode,
    execution_shape: executionShape,
    effectiveness_route: effectivenessRouteFromExecutionShape(executionShape),
  };
}

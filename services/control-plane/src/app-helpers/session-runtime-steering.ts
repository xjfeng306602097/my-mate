

import { listApprovals } from "../approval-store.js";

import { listArtifacts } from "../artifact-store.js";

import { listSessionDagPatches } from "../dag-patch-store.js";

import { listHumanInputs } from "../human-input-store.js";

import { listNodeRuns } from "../node-run-store.js";

import { listSessionMessages } from "../session-message-store.js";

import { listSessionInterventions } from "../session-intervention-store.js";

import { workflowAuthorityKeyForSession as buildWorkflowAuthorityKeyForSession } from "../workflow-authority-key.js";

import { getSession, listSessions } from "../session-store.js";
import { getRun } from "../run-store.js";

import { getRunPlan } from "../run-plan-store.js";

import type { DagPatchGraphPreview, DagPatchOperation, DagPatchRecord, DagPatchTopologySnapshot, RunPlanRecord, SessionInterventionKind, SessionInterventionStatus, SessionMessageRecord } from "../types.js";
import { isPlainObject } from "../utils.js";

import { runtimeArtifactDownloadUri } from "../app-helpers/runtime-artifact-helpers.js";

export function getSessionLinkedRunIds(sessionId: string): string[] {
  const session = getSession(sessionId);
  if (!session) {
    return [];
  }

  const linkedRunIds = new Set<string>(session.active_run_ids);
  if (session.latest_run_id) {
    linkedRunIds.add(session.latest_run_id);
  }
  for (const message of listSessionMessages(sessionId)) {
    if (message.linked_run_id) {
      linkedRunIds.add(message.linked_run_id);
    }
  }

  return [...linkedRunIds].filter((runId) => !!getRun(runId));
}

/** Stable logical workflow identity shared by canonical Agent DAGs and the
 * isolated legacy Run compatibility seam. Child Sessions inherit the root
 * coding-workspace owner so they cannot start a second scheduler. */
export function workflowAuthorityKeyForSession(sessionId: string): string {
  const session = getSession(sessionId);
  const owner = typeof session?.metadata?.coding_workspace_owner_session_id === "string" && session.metadata.coding_workspace_owner_session_id.trim()
    ? session.metadata.coding_workspace_owner_session_id.trim()
    : sessionId;
  return buildWorkflowAuthorityKeyForSession(sessionId, owner);
}

export function getSessionIdsLinkedToRun(runId: string): string[] {
  const sessionIds = new Set<string>();
  for (const session of listSessions()) {
    if (session.latest_run_id === runId || session.active_run_ids.includes(runId)) {
      sessionIds.add(session.session_id);
      continue;
    }
    if (listSessionMessages(session.session_id).some((message) => message.linked_run_id === runId)) {
      sessionIds.add(session.session_id);
    }
  }
  return [...sessionIds];
}

export function sessionProjectionMessageId(prefix: string, sessionId: string, suffix: string): string {
  return `${prefix}_${sessionId}_${suffix}`;
}

export type RuntimeSteeringIntentKind = Exclude<SessionInterventionKind, "guidance">;

export interface RuntimeSteeringParse {
  input_kind: SessionInterventionKind;
  detected_kinds: RuntimeSteeringIntentKind[];
  operation_kinds: SessionInterventionKind[];
  detected_cues: string[];
  target_text: string | null;
  requested_step: string | null;
  requested_parallelism: number | null;
  requested_change: Record<string, unknown> | null;
  resume_requested: boolean;
}

export function hasRuntimeCue(content: string, kind: RuntimeSteeringIntentKind): boolean {
  switch (kind) {
    case "pause_request":
      return /(?:pause|hold|stop|wait|\u6682\u505c|\u5148\u6682\u505c|\u505c\u4e00\u4e0b|\u7b49\u4e00\u4e0b)/iu.test(content);
    case "resume_request":
      return /(?:resume|continue|carry on|proceed|restart|\u7ee7\u7eed|\u6062\u590d|\u7ee7\u7eed\u6267\u884c)/iu.test(content);
    case "skip_request":
      return /(?:skip|omit|bypass|\u8df3\u8fc7|\u7565\u8fc7|\u4e0d\u8981\u6267\u884c)/iu.test(content);
    case "add_node_request":
      return /(?:add|insert|append|include|\u6dfb\u52a0|\u65b0\u589e|\u52a0\u4e00\u4e2a|\u52a0\u4e2a|\u63d2\u5165|\u8865\u4e00\u4e2a)/iu.test(content);
    case "parallelism_request":
      return /(?:parallel|fan-?out|concurrent|concurrency|workers?|agents?|\u5e76\u884c|\u5e76\u53d1|\u540c\u65f6|\u591a\u8def)/iu.test(content);
    case "change_request":
      return /(?:change|revise|adjust|replace|swap|\u8c03\u6574|\u4fee\u6539|\u53d8\u66f4|\u66ff\u6362)/iu.test(content);
  }
}

export function inferInterventionKind(content: string): SessionInterventionKind {
  const normalized = content.toLowerCase();
  if (hasRuntimeCue(content, "pause_request")) {
    return "pause_request";
  }
  if (hasRuntimeCue(content, "skip_request")) {
    return "skip_request";
  }
  if (hasRuntimeCue(content, "add_node_request")) {
    return "add_node_request";
  }
  if (hasRuntimeCue(content, "parallelism_request")) {
    return "parallelism_request";
  }
  if (hasRuntimeCue(content, "change_request")) {
    return "change_request";
  }
  if (hasRuntimeCue(content, "resume_request")) {
    return "resume_request";
  }
  if (normalized.trim()) {
    return "guidance";
  }
  return "guidance";
}

export function summarizeInterventionContent(content: string): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact) {
    return "Runtime intervention recorded.";
  }
  return compact.length > 140 ? `${compact.slice(0, 140).trimEnd()}...` : compact;
}

export function normalizeRuntimeReference(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function firstRuntimeNodeByStatus(
  plan: RunPlanRecord,
  statuses: string[],
): RunPlanRecord["compiled_nodes"][number] | null {
  return (
    plan.compiled_nodes.find(
      (node) => node.type !== "end" && statuses.includes(node.status),
    ) || null
  );
}

export function lastNonEndRuntimeNode(
  plan: RunPlanRecord,
): RunPlanRecord["compiled_nodes"][number] | null {
  for (let index = plan.compiled_nodes.length - 1; index >= 0; index -= 1) {
    const node = plan.compiled_nodes[index];
    if (node.type !== "end") {
      return node;
    }
  }
  return null;
}

export function resolveTextTargetNode(
  plan: RunPlanRecord,
  text: string,
): RunPlanRecord["compiled_nodes"][number] | null {
  const normalizedText = normalizeRuntimeReference(text);
  if (!normalizedText) {
    return null;
  }
  if (/\b(?:current|active|running)\s*(?:node|step|task)?\b/i.test(normalizedText)) {
    return firstRuntimeNodeByStatus(plan, ["running", "waiting_human", "ready", "pending"]);
  }
  if (/\bnext\s*(?:node|step|task)?\b/i.test(normalizedText)) {
    return firstRuntimeNodeByStatus(plan, ["ready", "pending", "waiting_human", "running"]);
  }
  if (/\b(?:final delivery|final step|last step|last node|end step|delivery)\b/i.test(normalizedText)) {
    return lastNonEndRuntimeNode(plan);
  }
  const candidates = [...plan.compiled_nodes]
    .filter((node) => node.type !== "end")
    .sort((left, right) =>
      `${right.name} ${right.node_id}`.length - `${left.name} ${left.node_id}`.length,
    );
  for (const node of candidates) {
    const references = [
      node.node_run_id,
      node.node_id,
      node.name,
    ]
      .filter((item): item is string => typeof item === "string" && !!item.trim())
      .map(normalizeRuntimeReference)
      .filter((item) => item.length >= 3);
    if (references.some((reference) => normalizedText.includes(reference))) {
      return node;
    }
  }
  return null;
}

export function extractRequestedRuntimeStep(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  const englishMatch = compact.match(
    /\b(?:add|insert|append|include)\b\s+(?:one\s+more|another|a|an|one|the)?\s*(.+?)(?:\s*(?:[,;]|\band then\b|\bthen\b|\bbefore\b|\bafter\b|\bto\b|\binto\b|\bfor\b).*)?$/i,
  );
  const chineseMatch = compact.match(
    /(?:\u6dfb\u52a0|\u65b0\u589e|\u52a0\u4e00\u4e2a|\u52a0\u4e2a|\u63d2\u5165|\u8865\u4e00\u4e2a)\s*(.+?)(?:[\uff0c,;]|\u7136\u540e|\u518d|\u5728|\u5230|$)/iu,
  );
  const candidate = (englishMatch?.[1] || chineseMatch?.[1] || "")
    .replace(/[.。]+$/g, "")
    .trim();
  if (candidate && candidate.length >= 3) {
    return candidate;
  }
  return compact;
}

export function extractRequestedRuntimeChange(value: string): Record<string, unknown> {
  const compact = value.replace(/\s+/g, " ").trim();
  const replacement = compact.match(
    /\b(?:replace|change|swap)\b\s+(.+?)\s+\b(?:with|to|into)\b\s+(.+?)(?:[.]+)?$/i,
  );
  if (replacement?.[1]?.trim() && replacement?.[2]?.trim()) {
    return {
      requested_change: compact,
      replace_from: replacement[1].trim(),
      replace_to: replacement[2].trim(),
    };
  }
  return {
    requested_change: compact,
  };
}

export function extractRuntimeTargetText(value: string): string | null {
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) {
    return null;
  }
  const skipTarget = compact.match(
    /\b(?:skip|omit|bypass)\b\s+(?:the\s+)?(.+?)(?:\s+\b(?:and|then)\b.+)?$/i,
  );
  if (skipTarget?.[1]?.trim()) {
    return skipTarget[1].trim().replace(/[.]+$/g, "");
  }
  const placementTarget = compact.match(
    /\b(?:before|after)\b\s+(?:the\s+)?(.+?)(?:[,;.]|\s+\b(?:and|then)\b|$)/i,
  );
  if (placementTarget?.[1]?.trim()) {
    return placementTarget[1].trim();
  }
  const replacement = extractRequestedRuntimeChange(compact);
  if (typeof replacement.replace_from === "string" && replacement.replace_from.trim()) {
    return replacement.replace_from.trim();
  }
  return null;
}

export function buildRuntimeSteeringParse(input: {
  kind: SessionInterventionKind;
  summary: string;
  metadata?: Record<string, unknown>;
}): RuntimeSteeringParse {
  const detectedKinds: RuntimeSteeringIntentKind[] = [];
  const detectedCues: string[] = [];
  const appendDetectedKind = (kind: RuntimeSteeringIntentKind, cue: string) => {
    if (!detectedKinds.includes(kind)) {
      detectedKinds.push(kind);
    }
    if (!detectedCues.includes(cue)) {
      detectedCues.push(cue);
    }
  };

  const hasParallelism = hasRuntimeCue(input.summary, "parallelism_request");
  const requestedParallelism =
    resolveRequestedParallelism(input.metadata?.requested_parallelism) ||
    extractRequestedParallelismFromText(input.summary);

  if (hasRuntimeCue(input.summary, "pause_request")) {
    appendDetectedKind("pause_request", "pause");
  }
  if (hasRuntimeCue(input.summary, "skip_request")) {
    appendDetectedKind("skip_request", "skip");
  }
  if (hasRuntimeCue(input.summary, "add_node_request")) {
    appendDetectedKind("add_node_request", "add_node");
  }
  if (hasParallelism || requestedParallelism !== null) {
    appendDetectedKind("parallelism_request", "parallelism");
  }
  if (hasRuntimeCue(input.summary, "change_request") && !hasParallelism) {
    appendDetectedKind("change_request", "change");
  }
  if (hasRuntimeCue(input.summary, "resume_request")) {
    appendDetectedKind("resume_request", "resume");
  }

  const operationKinds: SessionInterventionKind[] =
    detectedKinds.length > 0
      ? [...detectedKinds]
      : input.kind === "guidance"
        ? ["guidance"]
        : [input.kind];
  const requestedStep = operationKinds.includes("add_node_request")
    ? extractRequestedRuntimeStep(input.summary)
    : null;
  const requestedChange = operationKinds.includes("change_request")
    ? extractRequestedRuntimeChange(input.summary)
    : null;
  const targetText = extractRuntimeTargetText(input.summary);

  return {
    input_kind: input.kind,
    detected_kinds: detectedKinds,
    operation_kinds: operationKinds,
    detected_cues: detectedCues,
    target_text: targetText,
    requested_step: requestedStep,
    requested_parallelism: requestedParallelism,
    requested_change: requestedChange,
    resume_requested: operationKinds.includes("resume_request"),
  };
}

export function buildInterventionIntent(kind: SessionInterventionKind): string {
  switch (kind) {
    case "pause_request":
      return "User wants the active run to pause or wait before continuing.";
    case "resume_request":
      return "User wants to resume or continue the active run after a runtime patch.";
    case "skip_request":
      return "User wants to skip or bypass part of the active run.";
    case "add_node_request":
      return "User wants to add a new task step to the active orchestration.";
    case "parallelism_request":
      return "User wants to adjust fan-out or parallel execution behavior.";
    case "change_request":
      return "User wants to change the active route or execution behavior.";
    case "guidance":
    default:
      return "User provided runtime guidance for the current or next execution pass.";
  }
}

export function resolvePatchTargetNode(
  runId: string | null,
  nodeRunId: string | null,
  targetText?: string,
) {
  if (!runId) {
    return null;
  }
  const plan = getRunPlan(runId);
  if (!plan) {
    return null;
  }
  if (nodeRunId) {
    const explicitNode = plan.compiled_nodes.find((node) => node.node_run_id === nodeRunId);
    if (explicitNode) {
      return explicitNode;
    }
  }
  if (targetText) {
    const textNode = resolveTextTargetNode(plan, targetText);
    if (textNode) {
      return textNode;
    }
  }
  return (
    plan.compiled_nodes.find((node) =>
      ["running", "waiting_human", "ready", "pending"].includes(node.status),
    ) || plan.compiled_nodes[0] || null
  );
}

export function buildPatchOperation(input: {
  kind: SessionInterventionKind;
  runId: string | null;
  nodeRunId: string | null;
  summary: string;
  metadata?: Record<string, unknown>;
}): DagPatchOperation | null {
  const targetText =
    typeof input.metadata?.target_text === "string" && input.metadata.target_text.trim()
      ? input.metadata.target_text.trim()
      : input.summary;
  const targetNode = resolvePatchTargetNode(input.runId, input.nodeRunId, targetText);
  const target = {
    node_run_id: targetNode?.node_run_id || input.nodeRunId || null,
    node_id: targetNode?.node_id || null,
    node_name: targetNode?.name || null,
  };

  switch (input.kind) {
    case "pause_request":
      return {
        op: "pause_for_replan",
        ...target,
        reason: "Pause the active run so the requested change can be reviewed before execution continues.",
        supported: true,
      };
    case "resume_request":
      return {
        op: "resume_with_patch",
        ...target,
        reason: "Resume execution after the user confirms the active runtime state should continue.",
        supported: true,
      };
    case "skip_request":
      return {
        op: "skip_node",
        ...target,
        reason: target.node_run_id
          ? "Skip the targeted or currently active node after human confirmation."
          : "Skip was requested, but no target node could be resolved from the active run.",
        supported: !!target.node_run_id,
      };
    case "add_node_request":
      return {
        op: "add_node",
        ...target,
        value: {
          requested_step:
            typeof input.metadata?.requested_step === "string" && input.metadata.requested_step.trim()
              ? input.metadata.requested_step.trim()
              : extractRequestedRuntimeStep(input.summary),
          placement: target.node_id ? "after_target_or_before_final_delivery" : "append_before_final_delivery",
        },
        reason: "Insert a new work step that captures the requested additional work.",
        supported: true,
      };
    case "parallelism_request":
      return {
        op: "change_parallelism",
        ...target,
        value: {
          requested_parallelism:
            resolveRequestedParallelism(input.metadata?.requested_parallelism) ||
            extractRequestedParallelismFromText(input.summary) ||
            "increase_or_adjust",
        },
        reason: "Adjust fan-out or parallel execution for the active route.",
        supported: true,
      };
    case "change_request":
      return {
        op: "pause_for_replan",
        ...target,
        value: isPlainObject(input.metadata?.requested_change)
          ? input.metadata.requested_change
          : extractRequestedRuntimeChange(input.summary),
        reason: "Hold the run and replan from the current state because the user requested a route change.",
        supported: true,
      };
    case "guidance":
    default:
      return {
        op: "record_guidance",
        ...target,
        reason: "Record guidance for the next orchestration pass without changing the active DAG.",
        supported: false,
      };
  }
}

export function buildDagPatchProposal(input: {
  kind: SessionInterventionKind;
  runId: string | null;
  nodeRunId: string | null;
  summary: string;
  metadata?: Record<string, unknown>;
}): Omit<
  DagPatchRecord,
  | "patch_id"
  | "session_id"
  | "run_id"
  | "intervention_id"
  | "requested_by"
  | "created_at"
  | "updated_at"
  | "applied_at"
  | "applied_by"
  | "rejected_at"
  | "rejected_by"
  | "operation_outcomes"
  | "application_errors"
  | "resumed_topology"
  | "graph_preview"
  | "metadata"
> & {
  metadata: Record<string, unknown>;
} {
  const runtimeSteeringParse = buildRuntimeSteeringParse(input);
  const operationMetadata = {
    ...(input.metadata || {}),
    target_text: runtimeSteeringParse.target_text,
    requested_step: runtimeSteeringParse.requested_step,
    requested_parallelism: runtimeSteeringParse.requested_parallelism,
    requested_change: runtimeSteeringParse.requested_change,
  };
  const primaryOperationKinds =
    runtimeSteeringParse.operation_kinds.length === 1 &&
    runtimeSteeringParse.operation_kinds[0] === "resume_request"
      ? runtimeSteeringParse.operation_kinds
      : runtimeSteeringParse.operation_kinds.filter((kind) => kind !== "resume_request");
  const operations = primaryOperationKinds
    .map((kind) =>
      buildPatchOperation({
        kind,
        runId: input.runId,
        nodeRunId: input.nodeRunId,
        summary: input.summary,
        metadata: operationMetadata,
      }),
    )
    .filter((operation): operation is DagPatchOperation => operation !== null);
  const hasResumeCompanion = operations.some(
    (operation) =>
      operation.op === "add_node" ||
      operation.op === "change_parallelism" ||
      operation.op === "skip_node",
  );
  const shouldResumeAfterPatch =
    operations.some(
      (operation) => operation.op === "add_node" || operation.op === "change_parallelism",
    ) ||
    (runtimeSteeringParse.resume_requested && hasResumeCompanion);
  if (
    shouldResumeAfterPatch &&
    !operations.some((operation) => operation.op === "resume_with_patch")
  ) {
    operations.push({
      op: "resume_with_patch",
      node_run_id: null,
      node_id: null,
      node_name: null,
      reason: "Resume execution after the runtime patch is applied and the scheduler has refreshed the ready frontier.",
      supported: true,
    });
  }
  const patchLike = operations.some((operation) => operation.op !== "record_guidance");
  const allOperationsSupported =
    operations.length > 0 && operations.every((item) => item.supported);
  const allOperationsApplyReady =
    operations.length > 0 && operations.every((item) => isApplyReadyOperation(item));

  return {
    status: patchLike && allOperationsSupported ? "needs_confirmation" : "unsupported",
    reason: patchLike
      ? "The intervention was translated into a structured DAG patch proposal."
      : "The intervention is guidance only, so no live DAG patch is proposed.",
    summary: patchLike
      ? `Proposed patch for runtime intervention: ${input.summary}`
      : `Recorded next-pass guidance: ${input.summary}`,
    operations,
    requires_confirmation: patchLike && allOperationsSupported,
    apply_supported: allOperationsApplyReady,
    unsupported_reason:
      patchLike && allOperationsSupported
        ? allOperationsApplyReady
          ? null
          : "One or more operations in this patch are not yet wired to a live apply path."
        : "No applicable live DAG patch could be safely inferred.",
    metadata: {
      runtime_steering_parse: runtimeSteeringParse,
    },
  };
}

export function isApplyReadyOperation(operation: DagPatchOperation): boolean {
  if (!operation.supported) {
    return false;
  }
  return (
    operation.op === "pause_for_replan" ||
    operation.op === "skip_node" ||
    operation.op === "change_parallelism" ||
    operation.op === "add_node" ||
    operation.op === "resume_with_patch"
  );
}

export function cloneDagPatchTopology(
  topology: DagPatchTopologySnapshot | null,
): DagPatchTopologySnapshot | null {
  if (!topology) {
    return null;
  }
  return {
    node_count: topology.node_count,
    edge_count: topology.edge_count,
    frontier: [...topology.frontier],
    ready_node_run_ids: [...topology.ready_node_run_ids],
    running_node_run_ids: [...topology.running_node_run_ids],
    waiting_node_run_ids: [...topology.waiting_node_run_ids],
    max_parallel_nodes: topology.max_parallel_nodes,
  };
}

export function buildDagPatchGraphPreview(input: {
  runId: string | null;
  operations: DagPatchOperation[];
  actualTopology?: DagPatchTopologySnapshot | null;
  previousPreview?: DagPatchGraphPreview | null;
}): DagPatchGraphPreview | null {
  const beforeTopology =
    cloneDagPatchTopology(input.previousPreview?.before_topology || null) ||
    captureDagPatchTopology(input.runId);
  const predictedTopology =
    cloneDagPatchTopology(input.previousPreview?.predicted_topology || null) ||
    cloneDagPatchTopology(beforeTopology);
  let nodeDelta = input.previousPreview?.node_delta || 0;
  let edgeDelta = input.previousPreview?.edge_delta || 0;
  let parallelismDelta = input.previousPreview?.parallelism_delta ?? null;
  let statusEffect = input.previousPreview?.status_effect || null;
  let frontierEffect = input.previousPreview?.frontier_effect || null;

  const operationLabels = input.operations.map((operation) =>
    operation.node_name
      ? `${operation.op.replace(/_/g, " ")}: ${operation.node_name}`
      : operation.op.replace(/_/g, " "),
  );
  const targetNodeNames = input.operations
    .map((operation) => operation.node_name)
    .filter((name): name is string => typeof name === "string" && !!name.trim());

  for (const operation of input.operations) {
    if (operation.op === "add_node") {
      nodeDelta += 1;
      edgeDelta += operation.node_id ? 1 : 0;
      if (predictedTopology) {
        predictedTopology.node_count += 1;
        predictedTopology.edge_count += operation.node_id ? 1 : 0;
      }
      frontierEffect = operation.node_id
        ? "A new node is inserted after the target and may unlock after its dependency completes."
        : "A new ready node may be appended to the active frontier.";
    }
    if (operation.op === "skip_node") {
      statusEffect = operation.node_name
        ? `${operation.node_name} will be marked skipped.`
        : "The targeted node will be marked skipped.";
      frontierEffect = "Skipping may unlock downstream nodes after the scheduler refreshes.";
    }
    if (operation.op === "change_parallelism") {
      const requestedParallelism = resolveRequestedParallelism(operation.value);
      if (requestedParallelism && predictedTopology) {
        const previous = predictedTopology.max_parallel_nodes || 1;
        predictedTopology.max_parallel_nodes = requestedParallelism;
        parallelismDelta = requestedParallelism - previous;
      }
      frontierEffect = "Scheduler capacity will be refreshed after the parallelism change.";
    }
    if (operation.op === "pause_for_replan") {
      statusEffect = "The run will pause so the route can be reviewed.";
    }
    if (operation.op === "resume_with_patch") {
      statusEffect = "The run will resume and refresh the ready frontier after patch application.";
    }
    if (operation.op === "record_guidance") {
      statusEffect = "Guidance is recorded without changing the live graph.";
    }
  }

  const summaryLines = [
    `${operationLabels.length} operation(s): ${operationLabels.join(", ") || "none"}.`,
    nodeDelta || edgeDelta
      ? `Predicted graph delta: ${nodeDelta >= 0 ? "+" : ""}${nodeDelta} node(s), ${edgeDelta >= 0 ? "+" : ""}${edgeDelta} edge(s).`
      : "No structural node or edge delta is predicted.",
    parallelismDelta !== null
      ? `Parallelism delta: ${parallelismDelta >= 0 ? "+" : ""}${parallelismDelta}.`
      : null,
    frontierEffect,
    statusEffect,
    input.actualTopology
      ? `Actual topology: ${input.actualTopology.node_count} node(s), ${input.actualTopology.edge_count} edge(s).`
      : null,
  ].filter((line): line is string => typeof line === "string" && !!line.trim());

  return {
    summary_lines: summaryLines,
    operation_labels: operationLabels,
    before_topology: beforeTopology,
    predicted_topology: predictedTopology,
    actual_topology: input.actualTopology || input.previousPreview?.actual_topology || null,
    node_delta: nodeDelta,
    edge_delta: edgeDelta,
    parallelism_delta: parallelismDelta,
    target_node_names: [...new Set(targetNodeNames)],
    status_effect: statusEffect,
    frontier_effect: frontierEffect,
  };
}

export function resolveMaxParallelNodes(plan: RunPlanRecord): number {
  const raw =
    isPlainObject(plan.policy_snapshot) && typeof plan.policy_snapshot.max_parallel_nodes === "number"
      ? plan.policy_snapshot.max_parallel_nodes
      : null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.floor(raw));
  }
  return 1;
}

export function resolveRequestedParallelism(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(1, Math.floor(value));
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return Math.max(1, Math.floor(parsed));
    }
  }
  if (isPlainObject(value) && "requested_parallelism" in value) {
    return resolveRequestedParallelism(value.requested_parallelism);
  }
  return null;
}

export function parseRuntimeNumberToken(value: string): number | null {
  const normalized = value.trim().toLowerCase();
  if (/^\d{1,2}$/.test(normalized)) {
    const parsed = Number.parseInt(normalized, 10);
    return parsed > 0 ? parsed : null;
  }
  const englishNumbers: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
  };
  if (englishNumbers[normalized]) {
    return englishNumbers[normalized];
  }
  const chineseNumbers: Record<string, number> = {
    "\u4e00": 1,
    "\u4e8c": 2,
    "\u4e24": 2,
    "\u4e09": 3,
    "\u56db": 4,
    "\u4e94": 5,
    "\u516d": 6,
    "\u4e03": 7,
    "\u516b": 8,
    "\u4e5d": 9,
    "\u5341": 10,
  };
  return chineseNumbers[normalized] || null;
}

export function extractRequestedParallelismFromText(value: string): number | null {
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) {
    return null;
  }
  const numberToken = String.raw`(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|[\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341])`;
  const patterns = [
    new RegExp(
      String.raw`\b(?:parallelism|parallel|concurrency|concurrent|fan-?out|agents?|workers?|lanes?)\s*(?:to|=|:|at|as)?\s*${numberToken}\b`,
      "iu",
    ),
    new RegExp(
      String.raw`\b(?:set|raise|increase|bump|switch|move)\s+(?:parallelism|concurrency|fan-?out|worker|agent|lane|workers|agents|lanes)\s*(?:to|up to|at|as)?\s*${numberToken}\b`,
      "iu",
    ),
    new RegExp(
      String.raw`\b(?:use|run)\s+${numberToken}\s*(?:parallel|concurrent|agents?|workers?|lanes?)\b`,
      "iu",
    ),
    new RegExp(
      String.raw`\b${numberToken}\s*(?:parallel|concurrent|agents?|workers?|lanes?)\b`,
      "iu",
    ),
    new RegExp(
      String.raw`(?:\u5e76\u884c|\u5e76\u53d1|\u540c\u65f6|\u591a\u8def).{0,8}${numberToken}`,
      "iu",
    ),
    new RegExp(
      String.raw`${numberToken}.{0,4}(?:\u4e2a)?(?:\u5de5\u4f5c\u8005|\u4ee3\u7406|\u5e76\u884c|\u5e76\u53d1)`,
      "iu",
    ),
  ];
  for (const pattern of patterns) {
    const match = compact.match(pattern);
    const parsed = match ? parseRuntimeNumberToken(match[1]) : null;
    if (parsed && parsed > 0) {
      return Math.max(1, Math.floor(parsed));
    }
  }
  return null;
}

export function buildInterventionPatchPreview(input: {
  kind: SessionInterventionKind;
  runId: string | null;
  nodeRunId: string | null;
  summary: string;
}) {
  const proposal = buildDagPatchProposal(input);
  const graphPreview = buildDagPatchGraphPreview({
    runId: input.runId,
    operations: proposal.operations,
  });
  return {
    supported: proposal.status === "needs_confirmation",
    reason: proposal.reason,
    operations: proposal.operations.map((operation) => ({ ...operation })),
    graph_preview: graphPreview,
  };
}

export function resolveInterventionStatus(kind: SessionInterventionKind): SessionInterventionStatus {
  return kind === "guidance" ? "queued_for_next_pass" : "needs_review";
}

export function buildInterventionReceipt(input: {
  kind: SessionInterventionKind;
  runId: string | null;
  summary: string;
  patchId?: string | null;
  applyReady?: boolean;
}): string {
  const scope = input.runId ? ` for run ${input.runId}` : "";
  if (input.kind === "guidance") {
    return `I recorded this as next-pass orchestration guidance${scope}: ${input.summary}`;
  }
  const patchScope = input.patchId ? ` Proposed patch ${input.patchId} is ready for review.` : "";
  if (input.applyReady) {
    return `I recorded this as a runtime intervention intent${scope}.${patchScope} Confirm to apply, or reject to discard: ${input.summary}`;
  }
  return `I recorded this as a runtime intervention intent${scope}.${patchScope} Some operations still need a live apply path: ${input.summary}`;
}

export function projectSessionInterventionsToMessages(sessionId: string): SessionMessageRecord[] {
  return listSessionInterventions(sessionId).map((intervention) => ({
    message_id: sessionProjectionMessageId(
      "intervention",
      sessionId,
      intervention.intervention_id,
    ),
    session_id: sessionId,
    role: "system",
    kind: "intervention_card",
    content: {
      intervention_id: intervention.intervention_id,
      run_id: intervention.run_id,
      node_run_id: intervention.node_run_id,
      requested_by: intervention.requested_by,
      kind: intervention.kind,
      status: intervention.status,
      content: intervention.content,
      summary: intervention.summary,
      interpreted_intent: intervention.interpreted_intent,
      patch_preview: intervention.patch_preview,
      metadata: intervention.metadata,
      created_at: intervention.created_at,
    },
    created_at: intervention.created_at,
    linked_run_id: intervention.run_id,
    linked_node_run_id: intervention.node_run_id,
  }));
}

export function projectSessionDagPatchesToMessages(sessionId: string): SessionMessageRecord[] {
  return listSessionDagPatches(sessionId).map((patch) => ({
    message_id: sessionProjectionMessageId("dag-patch", sessionId, patch.patch_id),
    session_id: sessionId,
    role: "system",
    kind: "dag_patch_card",
    content: {
      patch_id: patch.patch_id,
      intervention_id: patch.intervention_id,
      run_id: patch.run_id,
      requested_by: patch.requested_by,
      status: patch.status,
      reason: patch.reason,
      summary: patch.summary,
      operations: patch.operations,
      requires_confirmation: patch.requires_confirmation,
      apply_supported: patch.apply_supported,
      unsupported_reason: patch.unsupported_reason,
      operation_outcomes: patch.operation_outcomes || [],
      application_errors: patch.application_errors || [],
      resumed_topology: patch.resumed_topology || null,
      graph_preview: patch.graph_preview || null,
      applied_at: patch.applied_at || null,
      applied_by: patch.applied_by || null,
      rejected_at: patch.rejected_at || null,
      rejected_by: patch.rejected_by || null,
      metadata: patch.metadata,
      created_at: patch.created_at,
    },
    created_at: patch.created_at,
    linked_run_id: patch.run_id,
    linked_node_run_id:
      patch.operations.find((operation) => typeof operation.node_run_id === "string")
        ?.node_run_id || null,
  }));
}

export function projectRunToSessionMessages(sessionId: string): SessionMessageRecord[] {
  const linkedRunIds = getSessionLinkedRunIds(sessionId);
  const projectionMessages: SessionMessageRecord[] = [];

  for (const runId of linkedRunIds) {
    const run = getRun(runId);
    const plan = getRunPlan(runId);
    if (!run || !plan) {
      continue;
    }

    projectionMessages.push({
      message_id: sessionProjectionMessageId("summary", sessionId, runId),
      session_id: sessionId,
      role: "orchestrator",
      kind: "summary_card",
      content: {
        run_id: runId,
        status: run.status,
        intent: run.intent,
        current_summary: run.current_summary,
        waiting_reason: run.waiting_reason,
        blocked_reason: run.blocked_reason,
      },
      created_at: run.updated_at,
      linked_run_id: runId,
      linked_node_run_id: null,
    });

    const nodeRuns = listNodeRuns(runId);
    const nodeRunById = new Map(nodeRuns.map((nodeRun) => [nodeRun.node_run_id, nodeRun]));
    for (const node of plan.compiled_nodes) {
      const nodeRun = nodeRunById.get(node.node_run_id);
      if (!nodeRun) {
        continue;
      }
      if (!["ready", "running", "waiting_human", "failed", "completed"].includes(nodeRun.status)) {
        continue;
      }

      projectionMessages.push({
        message_id: sessionProjectionMessageId("subtask", sessionId, node.node_run_id),
        session_id: sessionId,
        role: "system",
        kind: "subtask_card",
        content: {
          run_id: runId,
          node_run_id: node.node_run_id,
          node_id: node.node_id,
          node_name: node.name,
          node_type: node.type,
          status: nodeRun.status,
          progress: nodeRun.progress,
          agent_id: node.agent_id ?? node.agent_binding_snapshot?.agent_id ?? null,
          runtime_agent_ref: node.runtime_agent_ref ?? null,
        },
        created_at: nodeRun.progress.updated_at || run.updated_at,
        linked_run_id: runId,
        linked_node_run_id: node.node_run_id,
      });
    }

    for (const approval of listApprovals("pending").filter((item) => item.run_id === runId)) {
      projectionMessages.push({
        message_id: sessionProjectionMessageId("approval", sessionId, approval.approval_id),
        session_id: sessionId,
        role: "system",
        kind: "approval_card",
        content: {
          approval_id: approval.approval_id,
          summary: approval.summary,
          kind: approval.kind,
          status: approval.status,
          requested_at: approval.requested_at,
        },
        created_at: approval.requested_at,
        linked_run_id: runId,
        linked_node_run_id: approval.node_run_id,
      });
    }

    for (const input of listHumanInputs("pending").filter((item) => item.run_id === runId)) {
      projectionMessages.push({
        message_id: sessionProjectionMessageId("input", sessionId, input.input_request_id),
        session_id: sessionId,
        role: "system",
        kind: "human_input_card",
        content: {
          input_request_id: input.input_request_id,
          summary: input.summary,
          status: input.status,
          requested_at: input.requested_at,
          input_schema: input.input_schema,
        },
        created_at: input.requested_at,
        linked_run_id: runId,
        linked_node_run_id: input.node_run_id,
      });
    }

    for (const artifact of listArtifacts(runId)) {
      const publicStorageUri = runtimeArtifactDownloadUri(runId, artifact.artifact_id);
      projectionMessages.push({
        message_id: sessionProjectionMessageId("artifact", sessionId, artifact.artifact_id),
        session_id: sessionId,
        role: "system",
        kind: "artifact_card",
        content: {
          artifact_id: artifact.artifact_id,
          name: artifact.name,
          type: artifact.type,
          storage_uri: publicStorageUri,
          mime_type: artifact.mime_type,
          size_bytes: artifact.size_bytes,
          created_at: artifact.created_at,
        },
        created_at: artifact.created_at,
        linked_run_id: runId,
        linked_node_run_id: artifact.node_run_id,
      });
    }
  }

  projectionMessages.sort((a, b) => {
    if (a.created_at === b.created_at) {
      return a.message_id.localeCompare(b.message_id);
    }
    return a.created_at.localeCompare(b.created_at);
  });
  return projectionMessages;
}

export function captureDagPatchTopology(runId: string | null): DagPatchTopologySnapshot | null {
  if (!runId) {
    return null;
  }
  const plan = getRunPlan(runId);
  if (!plan) {
    return null;
  }
  return {
    node_count: plan.compiled_nodes.length,
    edge_count: plan.edges.length,
    frontier: Array.isArray(plan.frontier) ? [...plan.frontier] : [],
    ready_node_run_ids: plan.compiled_nodes
      .filter((node) => node.status === "ready")
      .map((node) => node.node_run_id),
    running_node_run_ids: plan.compiled_nodes
      .filter((node) => node.status === "running")
      .map((node) => node.node_run_id),
    waiting_node_run_ids: plan.compiled_nodes
      .filter((node) => node.status === "waiting_human")
      .map((node) => node.node_run_id),
    max_parallel_nodes: resolveMaxParallelNodes(plan),
  };
}

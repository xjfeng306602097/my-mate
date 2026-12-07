import { compactAgentRunEvents } from "./agent-run-status-model.js";
import { taskDelivery, userTaskStatus } from "./task-status-vocabulary.js";
const ACTIVE_PHASES = new Set(["clarify", "prepare", "ready", "running", "briefing", "plan", "execution"]);
export const TASK_RAIL_MIN_WIDTH = 320;
export const TASK_RAIL_MAX_WIDTH = 640;
const DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION = "file-and-model-constraints-v10";

export function clampTaskRailWidth(value, availableWidth = Number.POSITIVE_INFINITY) {
  const requested = Number.isFinite(Number(value)) ? Math.round(Number(value)) : 420;
  const containerLimit = Number.isFinite(Number(availableWidth))
    ? Math.max(TASK_RAIL_MIN_WIDTH, Math.round(Number(availableWidth)) - 32)
    : TASK_RAIL_MAX_WIDTH;
  const maximum = Math.min(TASK_RAIL_MAX_WIDTH, containerLimit);
  return Math.max(TASK_RAIL_MIN_WIDTH, Math.min(maximum, requested));
}

// Shared stick-to-bottom threshold for the task conversation. Streaming
// updates and snapshot scroll restoration must agree on the same distance.
export const TASK_CONVERSATION_PIN_THRESHOLD_PX = 2;

export function shouldStickConversationToLatest(distanceBeforeUpdate) {
  const distance = Number(distanceBeforeUpdate);
  return Number.isFinite(distance) && Math.max(0, distance) <= TASK_CONVERSATION_PIN_THRESHOLD_PX;
}

export function upsertTaskInventoryMission(items = [], mission = null) {
  const inventory = Array.isArray(items) ? items : [];
  const sessionId = String(mission?.session_id || mission?.mission_id || "").trim();
  if (!sessionId) return inventory;
  const index = inventory.findIndex((item) =>
    String(item?.session_id || item?.mission_id || "") === sessionId
  );
  if (index < 0) return [mission, ...inventory];
  return inventory.map((item, itemIndex) => itemIndex === index ? { ...item, ...mission } : item);
}

export function reconcileDelegatedTaskInventory(items = [], delegations = []) {
  const statuses = new Map(delegations.filter(item => item?.child_session_id && item?.child_session_status)
    .map(item => [item.child_session_id, item.child_session_status]));
  return items.map(item => {
    const status = statuses.get(item.session_id || item.mission_id);
    return status && status !== item.status ? { ...item, status } : item;
  });
}

export function taskWorkspaceCenterMode({ phase, hasPreviewableResult = false, explicitMode = "" } = {}) {
  if (["conversation", "decision", "preview"].includes(explicitMode)) return explicitMode;
  const normalized = String(phase || "").toLowerCase();
  if (["waiting_human", "waiting", "pending_approval"].includes(normalized)) return "decision";
  return "conversation";
}

export function taskWorkspaceRailTabs(detail = {}) {
  const previews = Array.isArray(detail.browser_sessions) ? detail.browser_sessions : [];
  const activePreview = previews.some((item) => item?.status !== "closed");
  return [...(hasTaskBreakdown(detail) || detail.has_proposal ? ["task"] : []), "outputs", ...(activePreview ? ["preview"] : [])];
}

export function taskWorkspaceDefaultRailTab(detail = {}) {
  const tabs = taskWorkspaceRailTabs(detail);
  if (detail?.workspace_change_set?.status === "pending") return "outputs";
  if (detail?.has_proposal && tabs.includes("task")) return "task";
  const executionStatuses = [
    detail?.latest_run?.status,
    detail?.workspace_state?.run_status,
    detail?.agent_dag?.status,
    ...(Array.isArray(detail?.agent_delegations)
      ? detail.agent_delegations.map((item) => item?.status)
      : []),
  ].map((value) => String(value || "").toLowerCase());
  if (
    tabs.includes("task") &&
    executionStatuses.some((status) => ["queued", "running", "working", "dispatching", "waiting_human", "blocked"].includes(status))
  ) return "task";
  return tabs.includes("outputs") ? "outputs" : tabs[0];
}

export function taskContextPreviewTarget(item = {}, desktopAvailable = false) {
  if (item.canPreviewWorkspaceHtml && desktopAvailable && item.canOpenWorkspaceChange) {
    return {
      action: "preview-applied-workspace-site",
      path: item.relativePath || "",
      projectId: item.projectId || "",
      label: "Preview site",
    };
  }
  if ((item.origin === "artifact" || item.kind === "artifact-workspace") && item.artifactId) {
    return { action: "open-artifact-preview", artifactId: item.artifactId, label: "Preview file" };
  }
  if (item.changeSetId && item.canPreviewWorkspaceText && !item.artifactId) {
    return { action: "open-workspace-file-preview", changeSetId: item.changeSetId, path: item.relativePath || "", label: "Preview generated file" };
  }
  if (item.changeSetId && item.changeSetStatus === "pending") {
    return {
      action: "open-workspace-diff-preview",
      changeSetId: item.changeSetId,
      path: item.relativePath || "",
      label: "Preview changes",
    };
  }
  if (item.artifactId) {
    return {
      action: "open-artifact-preview",
      artifactId: item.artifactId,
      label: "Preview file",
    };
  }
  if (item.changeSetId && item.changeSetStatus !== "pending" && desktopAvailable && item.canOpenWorkspaceChange) {
    return {
      action: "open-applied-workspace-file",
      target: item.changeKind === "deleted" ? "explorer" : "open-with",
      path: item.changeKind === "deleted" ? "" : item.relativePath || "",
      projectId: item.projectId || "",
      label: item.changeKind === "deleted" ? "Open containing folder" : "Preview file",
    };
  }
  return null;
}

export function dagProposalReviewPresentation(proposal = null) {
  const status = String(proposal?.status || "").toLowerCase();
  const capabilityStatus = String(proposal?.metadata?.capability_plan_status || "").toLowerCase();
  const gapCount = Math.max(0, Number(proposal?.metadata?.capability_gap_count || 0));
  const providerSetupRequired = proposal?.metadata?.provider_setup_required === true;
  const conformance = proposal?.metadata?.intent_conformance || {};
  const conformanceFailed = String(conformance?.status || "").toLowerCase() === "failed";
  const conformanceIsCurrent = proposal?.metadata?.intent_conformance_evaluator_version ===
    DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION;
  const revalidationRequired = conformanceFailed && !conformanceIsCurrent;
  const visible = status === "review_ready" || (status === "draft" && (conformanceFailed || providerSetupRequired));
  const blocked = visible && (
    gapCount > 0 || capabilityStatus === "partial" || capabilityStatus === "blocked" ||
    (conformanceFailed && conformanceIsCurrent) || providerSetupRequired
  );
  return {
    visible,
    blocked,
    canConfirm: visible && !blocked,
    gapCount,
    regenerationRequired: conformanceFailed && conformanceIsCurrent,
    title: providerSetupRequired
      ? "Provider setup required"
      : revalidationRequired
      ? "Execution plan needs validation"
      : conformanceFailed
      ? "Execution plan needs revision"
      : "Execution plan needs your review",
    detail: providerSetupRequired
      ? String(proposal?.metadata?.provider_setup_error?.message || "Configure and verify the selected Provider/model before execution can start.")
      : revalidationRequired
      ? "The plan will be revalidated before it can start."
      : conformanceFailed
      ? "Update the execution plan to resolve the current validation issues before it can start."
      : blocked
      ? `${Math.max(1, gapCount)} capability gap${gapCount === 1 ? "" : "s"} must be resolved before execution can start.`
      : "Review the task steps and Agent assignments before execution starts.",
  };
}

export function proposalConfirmationErrorPresentation(proposal = null, transientError = null) {
  const proposalId = String(proposal?.proposal_id || "").trim();
  const status = String(proposal?.status || "").toLowerCase();
  if (!proposalId || !["draft", "review_ready"].includes(status)) return null;
  const durableError = proposal?.metadata?.last_confirmation_error;
  const transientMatches = transientError && String(transientError.proposalId || "") === proposalId;
  const source = transientMatches ? transientError : durableError;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const code = String(source.code || "dag_proposal_confirm_failed").trim();
  const message = String(source.message || "The execution plan could not be started.").trim();
  const workspaceAuthorizationRequired = code === "desktop_workspace_write_authorization_required";
  return {
    proposalId,
    code,
    stage: String(source.stage || "confirm").trim(),
    occurredAt: String(source.occurredAt || source.occurred_at || "").trim(),
    title: workspaceAuthorizationRequired ? "Workspace authorization needed" : "Execution did not start",
    detail: workspaceAuthorizationRequired
      ? `${message} Select this task's Desktop Workspace, allow sandbox edits, then retry Approve & start.`
      : message,
  };
}

function normalizedGuideRuntimeStatus(value) {
  const status = String(value || "").toLowerCase();
  if (["failed", "error"].includes(status)) return "failed";
  if (["blocked", "waiting_human", "rejected"].includes(status)) return "waiting_human";
  if (["running", "working", "dispatching", "started"].includes(status)) return "working";
  if (["queued", "accepted", "pending", "ready"].includes(status)) return "queued";
  if (["cancelled", "skipped"].includes(status)) return "skipped";
  if (["completed", "succeeded"].includes(status)) return "completed";
  return "";
}

function canonicalGuideRuntimeStatus(node, delegation) {
  const canonicalNodeStatus = normalizedGuideRuntimeStatus(node?.status);
  if (canonicalNodeStatus) return canonicalNodeStatus;
  return normalizedGuideRuntimeStatus(delegation?.status);
}

// A direct conversation can finish before the task-guide projection is
// updated. Once the durable session/checkpoint is terminal, a stale
// `working` row must not keep the desktop progress UI alive. This is limited
// to snapshots without an execution topology so real DAG node state remains
// authoritative.
function directGuideProjectionIsTerminal(detail = {}) {
  if (detail?.agent_dag || detail?.runtime_graph || detail?.latest_run) return false;
  if (Array.isArray(detail?.agent_delegations) && detail.agent_delegations.length) return false;
  if (Array.isArray(detail?.pending_approvals) && detail.pending_approvals.length) return false;
  if (Array.isArray(detail?.pending_human_inputs) && detail.pending_human_inputs.length) return false;
  if (detail?.workspace_change_set?.status === "pending") return false;

  const sessionStatus = String(detail?.session?.status || "").toLowerCase();
  if (["completed", "succeeded", "success"].includes(sessionStatus)) return true;

  const checkpointStatus = String(detail?.task_checkpoint?.status || "").toLowerCase();
  if (["completed", "succeeded", "success"].includes(checkpointStatus)) return true;

  const waitState = detail?.wait_state || {};
  return String(waitState?.state || "").toLowerCase() === "completed" && waitState?.actionable !== true;
}

export function resolveAgentDelegationForNode(detail = {}, { dagId = "", nodeId = "" } = {}) {
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const normalizedDagId = String(dagId || "");
  const normalizedNodeId = String(nodeId || "");
  if (!normalizedNodeId) return null;
  if (normalizedDagId) {
    const exact = delegations.find((item) =>
      String(item?.dag_id || "") === normalizedDagId && String(item?.node_id || "") === normalizedNodeId
    );
    if (exact) return exact;
  }
  const matches = delegations.filter((item) => String(item?.node_id || "") === normalizedNodeId &&
    (!normalizedDagId || !item?.dag_id));
  return matches.length === 1 ? matches[0] : null;
}

export function effectiveAgentDelegationStatus(delegation = {}, detail = {}) {
  const nodes = Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : [];
  const sameDag = !delegation?.dag_id || !detail?.agent_dag?.dag_id || delegation.dag_id === detail.agent_dag.dag_id;
  const node = sameDag ? nodes.find((candidate) => candidate?.node_id === delegation?.node_id) || null : null;
  return canonicalGuideRuntimeStatus(node, delegation)
    || normalizedGuideRuntimeStatus(delegation?.status)
    || "queued";
}

export function effectiveAgentDelegationForInspection(delegation = {}, detail = {}) {
  const status = effectiveAgentDelegationStatus(delegation, detail);
  return {
    ...delegation,
    raw_status: delegation?.raw_status || delegation?.status || "",
    status,
  };
}

export function pendingAgentDagGateForStep(detail = {}, nodeId = "", dagId = "") {
  const normalizedDagId = String(dagId || detail?.agent_dag?.dag_id || "");
  return (Array.isArray(detail?.agent_dag_gates) ? detail.agent_dag_gates : []).find((gate) =>
    gate?.status === "pending" &&
    (!normalizedDagId || !gate?.dag_id || gate.dag_id === normalizedDagId) &&
    (!nodeId || gate?.node_id === nodeId)
  ) || null;
}

const RECOVERY_GATE_CATEGORIES = new Set(["completion_contract", "loop_limit", "review_rejection"]);
const RECOVERY_GATE_CHOICES = Object.freeze({
  continue: Object.freeze({ decision: "continue", label: "Retry", tone: "primary" }),
  accept_partial: Object.freeze({ decision: "accept_partial", label: "Use what's done", tone: "secondary" }),
  stop: Object.freeze({ decision: "stop", label: "Stop", tone: "danger" }),
});

/**
 * Buttons for a recovery gate, taken from the choices the gate itself offers,
 * so the buttons always match the prompt (docs/146 U-05). Other gates keep
 * their approve / reject pair and return an empty list.
 */
export function agentDagGateDecisionChoices(gate = {}) {
  if (!RECOVERY_GATE_CATEGORIES.has(String(gate?.category || ""))) return [];
  const offered = gate?.input_schema?.properties?.decision?.enum;
  const decisions = Array.isArray(offered) && offered.length ? offered : ["continue", "accept_partial", "stop"];
  return decisions.filter((decision) => Object.hasOwn(RECOVERY_GATE_CHOICES, decision))
    .map((decision) => ({ ...RECOVERY_GATE_CHOICES[decision] }));
}

/** When a step waits for an automatic retry after a model-service interruption. */
export function agentDagNodeAutomaticRetry(node = null, now = Date.now()) {
  const metadata = node?.metadata || {};
  if (String(node?.status || "").toLowerCase() !== "queued") return null;
  const retryAt = Date.parse(String(metadata.retry_not_before || ""));
  if (!Number.isFinite(retryAt)) return null;
  const attempt = Math.max(1, Number(metadata.transport_interruption_count || metadata.retry_attempts_completed || 1));
  return {
    retry_at: new Date(retryAt).toISOString(),
    seconds: Math.max(0, Math.ceil((retryAt - now) / 1_000)),
    reason: metadata.retry_reason === "provider_interrupted" ? "provider_interrupted" : "retry",
    attempt,
  };
}

export const RUNTIME_BUDGET_EXTEND_OPTIONS = Object.freeze([300, 600, 1200]);

/** Presentation facts for a runtime_budget gate (null for any other gate). */
export function runtimeBudgetGateModel(gate = {}) {
  if (gate?.category !== "runtime_budget") return null;
  const meta = gate.input_schema?.runtime_budget || {};
  const offered = gate.input_schema?.properties?.decision?.enum || meta.options;
  const options = (Array.isArray(offered) && offered.length ? offered : ["extend", "retry"])
    .filter((option) => ["extend", "accept_partial", "retry"].includes(option));
  const defaultExtend = Number(meta.default_extend_seconds) > 0 ? Number(meta.default_extend_seconds) : 600;
  return {
    options,
    budgetSeconds: Number(meta.budget_seconds) || 0,
    usedSeconds: Number(meta.used_seconds) || 0,
    partialAvailable: meta.partial_available === true,
    defaultExtendSeconds: defaultExtend,
    extendChoices: [...new Set([...RUNTIME_BUDGET_EXTEND_OPTIONS, defaultExtend])].sort((a, b) => a - b),
  };
}

export function agentDagGateResolutionPayload(gate = {}, decision = "continue", { extendSeconds } = {}) {
  if (gate?.category === "runtime_budget") {
    if (decision === "stop") return { approved: false };
    const model = runtimeBudgetGateModel(gate);
    const normalized = ["extend", "accept_partial", "retry"].includes(decision) ? decision : "extend";
    const response = { decision: normalized };
    if (normalized === "extend") {
      const seconds = Number(extendSeconds);
      response.extend_seconds = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : model.defaultExtendSeconds;
    }
    return { approved: true, response };
  }
  if (gate?.category === "dispatch_receipt") {
    if (decision !== "abandon") {
      throw new Error("A dispatch receipt must be explicitly abandoned before retrying.");
    }
    return {
      approved: true,
      response: {
        source: "task_agent_drawer",
        approval: true,
        decision: "abandon",
      },
    };
  }
  const normalizedDecision = decision === "stop"
    ? "stop"
    : decision === "accept_partial" && gate?.gate_type === "input"
      ? "accept_partial"
      : "continue";
  const approved = normalizedDecision !== "stop";
  return {
    approved,
    response: {
      source: "task_agent_drawer",
      approval: approved,
      decision: gate?.gate_type === "input" ? normalizedDecision : approved ? "approved" : "rejected",
    },
  };
}

function currentAgentDagTree(detail = {}) {
  const safeDetail = detail && typeof detail === "object" ? detail : {};
  const current = safeDetail.agent_dag || null;
  const all = [...new Map([
    ...(Array.isArray(safeDetail.agent_dags) ? safeDetail.agent_dags : []),
    ...(current ? [current] : []),
  ].filter((dag) => dag?.dag_id).map((dag) => [dag.dag_id, dag])).values()];
  const currentId = String(current?.dag_id || "");
  // Older persisted snapshots and lightweight fixtures can contain the
  // singular current DAG without an id. It is still authoritative; discarding
  // it would erase canonical node state, topology, model, and usage facts.
  if (current && !currentId && (current.nodes?.length || !all.length)) return [current];
  if (!currentId) return all;
  const selected = [];
  const pendingIds = [currentId];
  const seen = new Set();
  while (pendingIds.length) {
    const dagId = pendingIds.shift();
    if (!dagId || seen.has(dagId)) continue;
    seen.add(dagId);
    const dag = all.find((item) => item.dag_id === dagId);
    if (!dag) continue;
    selected.push(dag);
    pendingIds.push(...all.filter((item) => item.parent_dag_id === dagId).map((item) => item.dag_id));
  }
  return selected.length ? selected : all;
}

export function normalizeGuideSteps(detail = {}) {
  const safeDetail = detail && typeof detail === "object" ? detail : {};
  const projected = Array.isArray(safeDetail.task_guide) ? safeDetail.task_guide : [];
  const dags = currentAgentDagTree(safeDetail);
  const dag = safeDetail.agent_dag || dags[0] || null;
  const delegationItems = Array.isArray(safeDetail.agent_delegations) ? safeDetail.agent_delegations : [];
  const directTerminal = directGuideProjectionIsTerminal(safeDetail);
  const delegationKey = (dagId, nodeId) => `${String(dagId || "")}:${String(nodeId || "")}`;
  const delegations = new Map(delegationItems.map((item) => [delegationKey(item?.dag_id, item?.node_id), item]));
  const delegationFor = (dagId, nodeId) => {
    const exact = delegations.get(delegationKey(dagId, nodeId));
    if (exact) return exact;
    const matches = delegationItems.filter((item) => String(item?.node_id || "") === String(nodeId || ""));
    return matches.length === 1 ? matches[0] : null;
  };
  const nodes = new Map(dags.flatMap((item) => (Array.isArray(item?.nodes) ? item.nodes : []).map((node) => [
    delegationKey(item.dag_id, node.node_id),
    { ...node, dag_id: item.dag_id },
  ])));
  if (projected.length) {
    const currentDagIds = new Set(dags.map((item) => String(item.dag_id || "")).filter(Boolean));
    const currentProjected = projected.filter((step) => !step?.dag_id || currentDagIds.has(String(step.dag_id)));
    return currentProjected.slice(0, 64).map((step) => {
      const stepDagId = String(step.dag_id || dag?.dag_id || "");
      const node = nodes.get(delegationKey(stepDagId, step.step_id));
      const delegation = delegationFor(stepDagId, step.step_id);
      const canonicalStatus = canonicalGuideRuntimeStatus(node, delegation);
      const canonicalAcceptance = String(delegation?.acceptance_result?.status || "").toLowerCase();
      let status = canonicalStatus || normalizedGuideRuntimeStatus(step.status) || "queued";
      if (directTerminal && ["working", "queued"].includes(status)) status = "completed";
      const gate = status === "waiting_human" ? pendingAgentDagGateForStep(detail, step.step_id, stepDagId) : null;
      return {
        ...step,
        status,
        ...(gate ? {
          gate_id: gate.gate_id || "",
          gate_type: gate.gate_type || gate.category || "approval",
          gate_category: gate.category || "",
          gate_prompt: gate.prompt || gate.title || "Approval is required before this step can continue.",
          gate_choices: agentDagGateDecisionChoices(gate),
        } : {}),
        ...(agentDagNodeAutomaticRetry(node) ? { automatic_retry: agentDagNodeAutomaticRetry(node) } : {}),
        ...(node?.metadata?.recovery_reason ? { recovery_reason: node.metadata.recovery_reason } : {}),
        ...(canonicalAcceptance ? { acceptance_status: canonicalAcceptance } : {}),
        ...(status === "waiting_human" || status === "failed"
          ? { blocked_reason: step.blocked_reason || gate?.prompt || delegation?.latest_summary || "" }
          : {}),
      };
    });
  }
  if (dags.some((item) => Array.isArray(item?.nodes) && item.nodes.length)) {
    return dags.flatMap((item) => (item.nodes || []).map((node) => {
      const delegation = delegationFor(item.dag_id, node.node_id);
      const status = canonicalGuideRuntimeStatus(node, delegation) || "queued";
      const gate = status === "waiting_human" ? pendingAgentDagGateForStep(detail, node.node_id, item.dag_id) : null;
      return {
        ...(item.dag_id ? { dag_id: item.dag_id } : {}),
        step_id: node.node_id,
        title: node.name || delegation?.objective || "Agent task",
        status,
        summary: delegation?.latest_summary || delegation?.objective || "",
        agent_name: delegation?.agent_name || "",
        output_count: delegation?.artifacts?.length || 0,
        changed_file_count: delegation?.changed_files?.length || 0,
        acceptance_status: delegation?.acceptance_result?.status || "pending",
        child_session_id: delegation?.child_session_id || "",
        ...(gate ? {
          gate_id: gate.gate_id || "",
          gate_type: gate.gate_type || gate.category || "approval",
          gate_category: gate.category || "",
          gate_prompt: gate.prompt || gate.title || "Approval is required before this step can continue.",
          gate_choices: agentDagGateDecisionChoices(gate),
        } : {}),
        ...(agentDagNodeAutomaticRetry(node) ? { automatic_retry: agentDagNodeAutomaticRetry(node) } : {}),
        ...(node?.metadata?.recovery_reason ? { recovery_reason: node.metadata.recovery_reason } : {}),
        blocked_reason: status === "waiting_human" || status === "failed" ? gate?.prompt || delegation?.latest_summary || "" : "",
      };
    }));
  }
  return [];
}

export function buildTaskWorkflowGraph(detail = {}) {
  const steps = normalizeGuideSteps(detail);
  const dags = currentAgentDagTree(detail);
  const key = (dagId, nodeId) => {
    const normalizedDagId = String(dagId || "");
    const normalizedNodeId = String(nodeId || "");
    return normalizedDagId ? `${normalizedDagId}:${normalizedNodeId}` : normalizedNodeId;
  };
  const nodes = dags.flatMap((dag) => (dag.nodes || []).map((node) => ({
    ...node,
    dag_id: String(dag?.dag_id || ""),
  })));
  const nodeById = new Map(nodes.map((node) => [key(node.dag_id, node.node_id), node]));
  const stepIds = new Set(steps.map((step) => key(step.dag_id || detail?.agent_dag?.dag_id, step.step_id)));
  const projected = steps.map((step, index) => {
    const dagId = String(step?.dag_id || detail?.agent_dag?.dag_id || "");
    const id = String(step?.step_id || `step-${index + 1}`);
    const node = nodeById.get(key(dagId, id)) || {};
    const declared = Array.isArray(node.depends_on)
      ? node.depends_on
      : Array.isArray(step.depends_on)
        ? step.depends_on
        : [];
    const edgeDependencies = (dags.find((dag) => String(dag?.dag_id || "") === dagId)?.edges || [])
      .filter((edge) => String(edge?.to_node_id || edge?.to || edge?.target || "") === id)
      .map((edge) => String(edge?.from_node_id || edge?.from || edge?.source || ""));
    const dependencies = [...new Set([...declared, ...edgeDependencies].map((dependencyId) => key(dagId, dependencyId)))]
      .filter((dependencyId) => dependencyId && stepIds.has(dependencyId) && dependencyId !== key(dagId, id));
    return { ...step, dag_id: dagId, node, index, graph_id: key(dagId, id), dependencies };
  });

  const levels = [];
  const placed = new Set();
  let remaining = [...projected];
  while (remaining.length) {
    const ready = remaining.filter((step) => step.dependencies.every((dependencyId) => placed.has(dependencyId)));
    const level = ready.length ? ready : remaining;
    levels.push(level);
    level.forEach((step) => placed.add(String(step.graph_id)));
    const levelIds = new Set(level.map((step) => String(step.graph_id)));
    remaining = remaining.filter((step) => !levelIds.has(String(step.graph_id)));
  }

  return {
    levels,
    steps: projected,
    edgeCount: projected.reduce((total, step) => total + step.dependencies.length, 0),
  };
}

/**
 * Projects the current execution into compact cards for the main Conversation.
 * The projection is deliberately independent from persisted activity messages:
 * a just-created DAG node can be visible before its first event is appended.
 */
export function buildConversationExecutionCards(detail = {}) {
  const dags = currentAgentDagTree(detail);
  const defaultDagId = dags.length === 1 ? String(dags[0]?.dag_id || "") : "";
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const delegationByNode = new Map(delegations.map((item) => [
    `${String(item?.dag_id || defaultDagId)}:${String(item?.node_id || "")}`,
    item,
  ]));
  const agentKinds = new Set(["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"]);
  const normalizeStatus = (value) => {
    const status = String(value || "").toLowerCase();
    if (["failed", "error"].includes(status)) return "failed";
    if (["cancelled", "canceled"].includes(status)) return "cancelled";
    if (["blocked", "waiting_human", "rejected"].includes(status)) return "waiting_human";
    if (["running", "working", "dispatching", "started", "in_progress"].includes(status)) return "working";
    if (["completed", "succeeded"].includes(status)) return "completed";
    if (status === "accepted") return "queued";
    if (status === "skipped") return "skipped";
    return "queued";
  };
  const canonicalStatus = (node, delegation) => {
    // A step waiting for its automatic retry is not done, whatever the last
    // attempt's run record says (docs/146 U-05).
    if (agentDagNodeAutomaticRetry(node)) return "retrying";
    const priority = { queued: 1, completed: 2, skipped: 2, working: 3, waiting_human: 4, failed: 5, cancelled: 5 };
    return [normalizeStatus(node?.status), normalizeStatus(delegation?.status)]
      .sort((left, right) => (priority[right] || 0) - (priority[left] || 0))[0] || "queued";
  };
  const cards = dags.flatMap((dag) => (Array.isArray(dag?.nodes) ? dag.nodes : [])
    .filter((node) => agentKinds.has(String(node?.kind || "").toLowerCase()))
    .map((node) => {
      const dagId = String(dag?.dag_id || "");
      const nodeId = String(node?.node_id || "");
      const delegation = delegationByNode.get(`${dagId}:${nodeId}`)
        || resolveAgentDelegationForNode(detail, { dagId, nodeId });
      const status = canonicalStatus(node, delegation);
      return {
        key: `${dagId || "dag"}:${nodeId}`,
        dagId,
        nodeId,
        title: String(node?.name || delegation?.objective || "Agent task"),
        objective: String(delegation?.objective || node?.objective || ""),
        agentName: String(delegation?.agent_name || node?.binding_snapshot?.agent_name || "Assigned Agent"),
        model: String(delegation?.model || node?.binding_snapshot?.model || ""),
        role: String(delegation?.role_label || node?.role || "worker"),
        status,
        summary: String(delegation?.latest_summary || delegation?.objective || ""),
        childSessionId: String(delegation?.child_session_id || ""),
        clickable: Boolean(delegation?.agent_run_id || delegation?.child_session_id || delegation?.messages?.length || delegation?.events?.length),
      };
    }));
  return cards;
}

function normalizeWorkflowProgress(progress, fallbackTotal = 0) {
  if (!progress || typeof progress !== "object" || Array.isArray(progress)) return null;
  const keys = ["queued", "running", "waiting", "completed", "failed", "cancelled", "skipped", "total"];
  if (!keys.some((key) => Object.prototype.hasOwnProperty.call(progress, key))) return null;
  const count = (key) => {
    const value = Number(progress[key]);
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  };
  const hasTotal = Number.isFinite(Number(progress.total));
  const total = hasTotal
    ? Math.max(0, Math.floor(Number(progress.total)))
    : Math.max(Number(fallbackTotal) || 0, ...["queued", "running", "waiting", "completed", "failed", "cancelled", "skipped"].map(count));
  return {
    queued: count("queued"),
    running: count("running"),
    waiting: count("waiting"),
    completed: count("completed"),
    failed: count("failed"),
    cancelled: count("cancelled"),
    skipped: count("skipped"),
    total: Math.max(total, count("queued") + count("running") + count("waiting") + count("completed") + count("failed") + count("cancelled") + count("skipped")),
  };
}

function workflowRunSummaryForDetail(detail = {}) {
  if (detail?.workflow_run && typeof detail.workflow_run === "object") return detail.workflow_run;
  const runs = Array.isArray(detail?.workflow_runs) ? detail.workflow_runs : [];
  if (!runs.length) return null;
  const targetIds = [detail?.agent_dag?.dag_id, detail?.selected_run_id, detail?.workflow_run_id]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  for (const targetId of targetIds) {
    const match = runs.find((run) => String(run?.workflow_run_id || "") === targetId);
    if (match) return match;
  }
  return runs.length === 1 ? runs[0] : null;
}

/**
 * Returns the server-owned Workflow Run progress projection when one is
 * available. Session details normally expose it in workflow_runs, while the
 * dedicated Workflow Run endpoint exposes the singular workflow_run field.
 */
export function workflowRunProgress(detail = {}, fallbackTotal = 0) {
  return normalizeWorkflowProgress(workflowRunSummaryForDetail(detail)?.progress, fallbackTotal);
}

function withCanonicalProgress(presentation, progress) {
  return progress
    ? {
        ...presentation,
        total: progress.total,
        cancelled: progress.cancelled,
        queued: progress.queued,
        progressSource: "workflow_run",
      }
    : presentation;
}

export function taskProgressPresentation({ dagStatus = "", steps = [], guidance = null, progress = null } = {}) {
  const normalizedSteps = Array.isArray(steps) ? steps : [];
  const canonicalProgress = normalizeWorkflowProgress(progress, normalizedSteps.length);
  const completed = canonicalProgress?.completed ?? normalizedSteps.filter((item) => String(item?.status || "").toLowerCase() === "completed").length;
  const skipped = canonicalProgress?.skipped ?? normalizedSteps.filter((item) => String(item?.status || "").toLowerCase() === "skipped").length;
  const settled = completed + skipped;
  const running = canonicalProgress?.running ?? normalizedSteps.filter((item) => String(item?.status || "").toLowerCase() === "working").length;
  const waiting = canonicalProgress?.waiting ?? normalizedSteps.filter((item) => String(item?.status || "").toLowerCase() === "waiting_human").length;
  const failed = canonicalProgress?.failed ?? normalizedSteps.filter((item) => String(item?.status || "").toLowerCase() === "failed").length;
  const normalizedDagStatus = String(dagStatus || "").toLowerCase();
  const guidancePhase = String(guidance?.phase || "").toLowerCase();
  const total = canonicalProgress?.total ?? normalizedSteps.length;

  if (guidancePhase === "recovery") {
    return withCanonicalProgress({ label: guidance?.statusLabel || "Revision requested", tone: "danger", completed, skipped, running, waiting, failed }, canonicalProgress);
  }
  if (waiting || normalizedDagStatus === "waiting_human" || guidancePhase === "decision") {
    return withCanonicalProgress({
      label: guidance?.statusLabel || `${Math.max(1, waiting)} step${waiting === 1 ? "" : "s"} waiting for input`,
      tone: "warn",
      completed,
      skipped,
      running,
      waiting,
      failed,
    }, canonicalProgress);
  }
  if (failed || ["failed", "cancelled"].includes(normalizedDagStatus)) {
    return withCanonicalProgress({ label: failed ? `${failed} step${failed === 1 ? "" : "s"} need attention` : "Execution stopped", tone: "danger", completed, skipped, running, waiting, failed }, canonicalProgress);
  }
  if (running) {
    return withCanonicalProgress({ label: `${running} working now`, tone: "info", completed, skipped, running, waiting, failed }, canonicalProgress);
  }
  if (
    settled === total &&
    total > 0 &&
    (normalizedDagStatus === "completed" || guidancePhase === "result")
  ) {
    return withCanonicalProgress({
      label: skipped
        ? `${completed} succeeded, ${skipped} skipped`
        : "All steps completed",
      tone: "success",
      completed,
      skipped,
      running,
      waiting,
      failed,
    }, canonicalProgress);
  }
  if (normalizedDagStatus === "running") {
    return withCanonicalProgress({ label: "Scheduling next step", tone: "info", completed, skipped, running, waiting, failed }, canonicalProgress);
  }
  return withCanonicalProgress({ label: "Preparing task steps", tone: "neutral", completed, skipped, running, waiting, failed }, canonicalProgress);
}

export function taskResultPresentation(detail = {}) {
  const dag = detail?.agent_dag || null;
  const delivery = taskDelivery(detail);
  const coordination = dag?.aggregation?.coordination || detail?.agent_dag_aggregation?.coordination;
  const pendingChangeSet = detail?.workspace_change_set?.status === "pending"
    ? detail.workspace_change_set
    : null;
  // Session detail owns the apply decision. Keep the local derivation below
  // only for older snapshots and lightweight fixtures that predate this
  // projection; a live response must never disagree with the server gate.
  const canonicalApplyDecision = pendingChangeSet &&
    Object.prototype.hasOwnProperty.call(pendingChangeSet, "can_apply")
    ? Boolean(pendingChangeSet.can_apply)
    : null;
  if (delivery?.status === "partial" && delivery.partial_accepted === true) {
    return {
      status: "partial",
      ...userTaskStatus("partial_delivery", detail),
      acceptancePassed: false,
      canApplyChangeSet: false,
      partialAccepted: true,
      verificationStatus: delivery.verification_status || "unverified",
      detail: "The accepted partial result is delivered with known gaps. Full verification has not passed; Workspace changes cannot be applied.",
    };
  }
  if (coordination?.status === "recovery_required") {
    return {
      status: "blocked",
      label: "Main coordination needs review",
      tone: "warn",
      acceptancePassed: false,
      canApplyChangeSet: false,
      detail: coordination.reason || "Review the saved Main decision and lifecycle actions before replaying coordination.",
    };
  }
  if (pendingChangeSet && canonicalApplyDecision !== null) {
    return {
      status: "awaiting_change_review",
      label: "Awaiting change review",
      tone: "warn",
      acceptancePassed: canonicalApplyDecision,
      canApplyChangeSet: canonicalApplyDecision,
      detail: canonicalApplyDecision
        ? undefined
        : pendingChangeSet.acceptance_reason || "The Workspace Change Set is not ready to apply.",
    };
  }
  if (!dag) {
    // Generated files are staged behind their own explicit Desktop review
    // boundary. The checkpoint remains waiting_human until that review is
    // resolved, so requiring a completed checkpoint here would deadlock the
    // normal generated-file review flow. Code Change Sets stay fail closed.
    if (pendingChangeSet?.origin === "artifact") {
      return {
        status: "awaiting_change_review",
        label: "Awaiting change review",
        tone: "warn",
        acceptancePassed: true,
        canApplyChangeSet: true,
      };
    }
    const checkpoint = detail?.task_checkpoint || null;
    const checkpointStatus = String(checkpoint?.status || "").toLowerCase();
    const completionContract = checkpoint?.provider_state?.completion_contract || null;
    const completionContractStatus = String(completionContract?.status || "").toLowerCase();
    if (["failed", "error"].includes(checkpointStatus)) {
      return {
        status: "failed",
        label: "Failed",
        tone: "danger",
        acceptancePassed: false,
        canApplyChangeSet: false,
        detail: checkpoint?.detail || checkpoint?.next_action || "The provider did not complete the task.",
      };
    }
    if (!pendingChangeSet && checkpointStatus === "completed" && completionContractStatus === "satisfied") {
      return { status: "succeeded", label: "Completed", tone: "success", acceptancePassed: true, canApplyChangeSet: false };
    }
    return {
      status: pendingChangeSet ? "awaiting_change_review" : "in_progress",
      label: pendingChangeSet ? "Awaiting change review" : "In progress",
      tone: pendingChangeSet ? "warn" : "info",
      acceptancePassed: completionContractStatus === "satisfied",
      canApplyChangeSet: Boolean(pendingChangeSet && checkpointStatus === "completed" && completionContractStatus === "satisfied"),
      detail: pendingChangeSet && !(checkpointStatus === "completed" && completionContractStatus === "satisfied")
        ? checkpoint?.detail || checkpoint?.next_action || completionContract?.reason ||
          "Execution has not produced a satisfied completion contract yet."
        : undefined,
    };
  }

  const steps = normalizeGuideSteps(detail);
  const dagStatus = String(dag.status || "").toLowerCase();
  const failed = dagStatus === "failed" || steps.some((step) => step.status === "failed");
  if (failed || dagStatus === "cancelled") {
    return { status: "failed", label: "Failed", tone: "danger", acceptancePassed: false, canApplyChangeSet: false };
  }
  const blocked = dagStatus === "waiting_human" || steps.some((step) => step.status === "waiting_human" || step.blocked_reason);
  if (blocked) {
    return { status: "blocked", label: "Blocked", tone: "warn", acceptancePassed: false, canApplyChangeSet: false };
  }
  if (dagStatus !== "completed") {
    return { status: "in_progress", label: "In progress", tone: "info", acceptancePassed: false, canApplyChangeSet: false };
  }

  const executionContract = detail?.mission_projection?.spec?.executionContract || detail?.mission_spec_contract?.executionContract || null;
  if (String(executionContract?.status || "").toLowerCase() === "awaiting_acceptance") {
    return {
      status: "awaiting_acceptance",
      label: "Verification required",
      tone: "warn",
      acceptancePassed: false,
      canApplyChangeSet: false,
      detail: "The completed workflow has Agent results that still need verification.",
    };
  }

  const requiredSteps = steps.filter((step) => step.status !== "skipped");
  const allCompleted = requiredSteps.length > 0 && requiredSteps.every((step) => step.status === "completed");
  const nodeById = new Map((Array.isArray(dag.nodes) ? dag.nodes : []).map((node) => [node.node_id, node]));
  const controlKinds = new Set(["end", "condition", "join", "combine", "wait", "human_gate", "approval", "human_input", "fanout"]);
  const acceptanceSteps = requiredSteps.filter((step) => {
    const node = nodeById.get(step.step_id) || step.node || {};
    return !controlKinds.has(String(node.kind || node.node_kind || step.kind || "").toLowerCase());
  });
  const allAccepted = allCompleted && acceptanceSteps.every((step) =>
    ["verified", "accepted", "satisfied"].includes(String(step.acceptance_status || "").toLowerCase()) &&
    (detail.agent_delegations || []).find((item) => item.node_id === step.step_id)?.result_status !== "partial"
  );
  if (!allAccepted) {
    return {
      status: "blocked",
      label: "Blocked",
      tone: "warn",
      acceptancePassed: false,
      canApplyChangeSet: false,
      detail: "Execution ended, but one or more required acceptance checks did not pass.",
    };
  }
  if (pendingChangeSet) {
    return {
      status: "awaiting_change_review",
      label: "Awaiting change review",
      tone: "warn",
      acceptancePassed: true,
      canApplyChangeSet: true,
    };
  }
  return { status: "succeeded", label: "Succeeded", tone: "success", acceptancePassed: true, canApplyChangeSet: false };
}

const RUNBOOK_EVENT_LABELS = {
  "task.assigned": "Assignment accepted",
  "agent.started": "Agent started",
  "agent.progress": "Agent progress",
  "agent.message.completed": "Agent response completed",
  "tool.started": "Tool started",
  "tool.waiting_approval": "Tool waiting for approval",
  "tool.completed": "Tool completed",
  "tool.failed": "Tool failed",
  "checkpoint.saved": "Checkpoint saved",
  "artifact.created": "Output created",
  "handoff.returned": "Work returned to Orchestrator",
  "agent.completed": "Agent completed",
  "agent.failed": "Agent failed",
  "agent.cancelled": "Agent cancelled",
};

function runbookTone(status = "") {
  const value = String(status || "").toLowerCase();
  if (["succeeded", "completed", "success"].includes(value)) return "success";
  if (["failed", "cancelled"].includes(value)) return "danger";
  if (["waiting", "waiting_human", "pending_approval", "blocked"].includes(value)) return "warn";
  if (["running", "started", "working", "in_progress"].includes(value)) return "info";
  return "neutral";
}

function runbookEventTitle(event = {}, agentName = "Agent") {
  const payload = event?.payload && typeof event.payload === "object" ? event.payload : {};
  const toolName = String(payload.tool_name || payload.tool || payload.name || "").trim();
  if (event.type === "task.assigned") return `Orchestrator assigned this step to ${agentName}`;
  if (event.type === "agent.started") return `${agentName} started working`;
  if (event.type === "handoff.returned") return `${agentName} returned work to Orchestrator`;
  if (event.type === "agent.completed") return `${agentName} completed this step`;
  if (event.type === "agent.failed") return `${agentName} reported a failure`;
  if (event.type === "tool.started" && toolName) return `Running ${toolName}`;
  if (event.type === "tool.completed" && toolName) return `Finished ${toolName}`;
  if (event.type === "tool.failed" && toolName) return `${toolName} failed`;
  return RUNBOOK_EVENT_LABELS[event.type] || String(event.type || "Agent activity").replaceAll(".", " ");
}

function runbookActionTitle(action = {}) {
  const toolName = String(action.tool_name || "Tool operation").trim();
  const status = String(action.status || "running").toLowerCase();
  if (status === "succeeded") return `Finished ${toolName}`;
  if (status === "failed") return `${toolName} failed`;
  if (status === "pending_approval") return `${toolName} is waiting for approval`;
  return `Running ${toolName}`;
}

/**
 * Projects the durable DAG and Agent run events into a conversation-native
 * run book. Synthetic assignment rows are only used before the first durable
 * run event arrives; execution detail always comes from persisted events.
 */
export function buildTaskRunbook(detail = {}) {
  const steps = normalizeGuideSteps(detail);
  const dagNodes = Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : [];
  const nodeById = new Map(dagNodes.map((node) => [node.node_id, node]));
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const delegationByNode = new Map(delegations.map((item) => [item.node_id, item]));
  const runtimeFacts = latestRuntimeFacts(detail);
  const runtimeFactsByNode = new Map(
    (Array.isArray(runtimeFacts?.nodes) ? runtimeFacts.nodes : []).map((item) => [item.node_id, item]),
  );

  const projectedSteps = steps.map((step, index) => {
    const node = nodeById.get(step.step_id) || null;
    const delegation = delegationByNode.get(step.step_id) || null;
    const runtimeFact = runtimeFactsByNode.get(step.step_id) || null;
    const agentName = String(
      delegation?.agent_name || node?.binding_snapshot?.agent_name || step.agent_name || "Assigned Agent",
    );
    const dependencyIds = Array.isArray(node?.depends_on) ? node.depends_on : [];
    const dependencyNames = dependencyIds.map((dependencyId) =>
      nodeById.get(dependencyId)?.name || steps.find((item) => item.step_id === dependencyId)?.title || dependencyId
    );
    const events = (Array.isArray(delegation?.events) ? delegation.events : [])
      .filter((event) => event?.type && event.type !== "agent.message.delta" && event.type !== "agent.reasoning.delta")
      .sort((left, right) => Number(left?.sequence || 0) - Number(right?.sequence || 0));
    const hasToolEvents = events.some((event) => String(event.type || "").startsWith("tool."));
    const activities = events.map((event) => ({
      key: `event:${event.event_id || `${step.step_id}:${event.sequence || event.type}`}`,
      source: event.type === "task.assigned" || event.type === "handoff.returned" ? "orchestrator" : "agent",
      title: runbookEventTitle(event, agentName),
      summary: String(event.summary || "").trim(),
      tone: runbookTone(event.status),
      status: String(event.status || "info"),
      timestamp: event.created_at || "",
    }));

    if (!hasToolEvents) {
      for (const action of Array.isArray(delegation?.actions) ? delegation.actions : []) {
        const args = action?.arguments && typeof action.arguments === "object" ? action.arguments : {};
        const command = args.command || args.path || args.url || "";
        activities.push({
          key: `action:${action.action_id || `${step.step_id}:${action.tool_name}:${action.created_at || ""}`}`,
          source: "tool",
          title: runbookActionTitle(action),
          summary: String(action.summary || command || "").trim(),
          tone: runbookTone(action.status),
          status: String(action.status || "running"),
          timestamp: action.completed_at || action.updated_at || action.started_at || action.created_at || "",
        });
      }
    }

    if (!events.some((event) => event.type === "task.assigned")) {
      activities.unshift({
        key: `assignment:${step.step_id}`,
        source: "orchestrator",
        title: `Orchestrator assigned this step to ${agentName}`,
        summary: dependencyNames.length
          ? `Scheduled after ${dependencyNames.join(", ")}`
          : index === 0 ? "Ready when the workflow starts" : "Ready to run when dependencies allow",
        tone: runbookTone(step.status),
        status: step.status,
        timestamp: delegation?.created_at || detail?.agent_dag?.created_at || "",
      });
    }

    const changedFiles = Array.isArray(delegation?.changed_files) ? delegation.changed_files : [];
    const resultOutput = delegation?.result_output && typeof delegation.result_output === "object"
      ? delegation.result_output
      : null;
    const deliverables = Array.isArray(resultOutput?.deliverables)
      ? resultOutput.deliverables.filter((item) => typeof item === "string")
      : [];
    const acceptanceStatus = String(delegation?.acceptance_result?.status || step.acceptance_status || "pending");
    if (delegation?.latest_result_id && !activities.some((activity) => activity.key === `result:${delegation.latest_result_id}`)) {
      const registered = [
        deliverables.length ? `${deliverables.length} deliverable${deliverables.length === 1 ? "" : "s"}` : "",
        changedFiles.length ? `${changedFiles.length} changed file${changedFiles.length === 1 ? "" : "s"}` : "",
        acceptanceStatus === "verified" ? "acceptance verified" : acceptanceStatus === "rejected" ? "acceptance rejected" : "acceptance pending",
      ].filter(Boolean).join(" / ");
      activities.push({
        key: `result:${delegation.latest_result_id}`,
        source: "orchestrator",
        title: "Step result registered",
        summary: registered,
        tone: acceptanceStatus === "verified" ? "success" : acceptanceStatus === "rejected" ? "danger" : "warn",
        status: acceptanceStatus,
        timestamp: delegation?.result_created_at || "",
      });
    }

    activities.sort((left, right) => {
      if (!left.timestamp || !right.timestamp) return 0;
      return String(left.timestamp).localeCompare(String(right.timestamp));
    });
    return {
      ...step,
      index: index + 1,
      node,
      delegation,
      agentName,
      model: runtimeFact?.model || delegation?.model || node?.binding_snapshot?.model || "",
      usage: runtimeFact?.usage || delegation?.usage || null,
      errorCode: runtimeFact?.error_code || delegation?.error_code || "",
      errorMessage: runtimeFact?.error_message || delegation?.error_message || "",
      dependencyNames,
      scheduleLabel: dependencyNames.length
        ? `After ${dependencyNames.join(", ")}`
        : "Graph entry",
      acceptanceStatus,
      acceptanceCriteria: Array.isArray(delegation?.acceptance_criteria) ? delegation.acceptance_criteria : [],
      verificationSteps: Array.isArray(delegation?.verification_steps) ? delegation.verification_steps : [],
      changedFiles,
      deliverables,
      activities: activities.slice(-48),
    };
  });

  const dagStatus = String(detail?.agent_dag?.status || "").toLowerCase();
  const stepProgress = {
    running: projectedSteps.filter((step) => step.status === "working").length,
    waiting: projectedSteps.filter((step) => step.status === "waiting_human").length,
    completed: projectedSteps.filter((step) => step.status === "completed").length,
    skipped: projectedSteps.filter((step) => step.status === "skipped").length,
    failed: projectedSteps.filter((step) => step.status === "failed").length,
    cancelled: projectedSteps.filter((step) => step.status === "cancelled").length,
    queued: projectedSteps.filter((step) => step.status === "queued").length,
    total: projectedSteps.length,
  };
  const canonicalProgress = workflowRunProgress(detail, projectedSteps.length);
  const summaryProgress = canonicalProgress || stepProgress;
  const activeCount = summaryProgress.running;
  const waitingCount = summaryProgress.waiting;
  const completedCount = summaryProgress.completed;
  const skippedCount = summaryProgress.skipped;
  const failedCount = summaryProgress.failed;
  const cancelledCount = summaryProgress.cancelled;
  const progressTotal = summaryProgress.total;
  const controlLabel = waitingCount || dagStatus === "waiting_human"
    ? "Orchestrator is holding the workflow for a decision"
    : dagStatus === "completed"
      ? "Orchestrator completed the workflow"
      : activeCount
        ? `Orchestrator is coordinating ${activeCount} active step${activeCount === 1 ? "" : "s"}`
        : dagStatus === "running"
          ? "Orchestrator is scheduling the next ready step"
          : "Orchestrator is preparing the workflow";
  return {
    dagId: detail?.agent_dag?.dag_id || "",
    dagStatus,
    controlLabel,
    completedCount,
    skippedCount,
    activeCount,
    waitingCount,
    failedCount,
    cancelledCount,
    progressSource: canonicalProgress ? "workflow_run" : "steps",
    progressTotal,
    progressCompleted: completedCount,
    progressRunning: activeCount,
    progressWaiting: waitingCount,
    progressFailed: failedCount,
    progressCancelled: cancelledCount,
    progressSkipped: skippedCount,
    progress: canonicalProgress,
    steps: projectedSteps,
    activityCount: projectedSteps.reduce((total, step) => total + step.activities.length, 0),
    runtimeFacts,
  };
}

export function conversationTurnStatusPresentation(status = "") {
  const normalized = String(status || "").toLowerCase();
  if (["satisfied", "completed", "succeeded"].includes(normalized)) return { label: "Turn complete", tone: "success" };
  if (["blocked", "failed", "cancelled"].includes(normalized)) return { label: "Turn blocked", tone: "danger" };
  if (normalized === "incomplete") return { label: "Turn incomplete", tone: "warn" };
  if (["resumable", "paused"].includes(normalized)) return { label: "Turn paused", tone: "warn" };
  if (["waiting_human", "waiting_input", "awaiting_approval"].includes(normalized)) {
    return { label: "Needs your decision", tone: "warn" };
  }
  if (["running", "in_progress", "active"].includes(normalized)) return { label: "Model working", tone: "neutral" };
  if (["draft", "ready", "idle"].includes(normalized)) return { label: "Ready", tone: "neutral" };
  return { label: "Status unavailable", tone: "neutral" };
}

export function taskAttentionPresentation(waitState, fallbackStatus = "") {
  if (!waitState || typeof waitState !== "object") {
    return conversationTurnStatusPresentation(fallbackStatus);
  }
  const category = String(waitState.category || "").toLowerCase();
  const labels = {
    provider_configuration: "Provider setup required",
    workspace_runtime: "Workspace runtime unavailable",
    workspace_authorization: "Desktop authorization required",
    completion_contract: "Step needs your decision",
    loop_limit: "Execution limit reached",
    approval: "Approval required",
    user_input: "Input required",
    task_failure: "Recovery required",
    recovery: "Task paused",
  };
  if (waitState.actionable === true) {
    return { label: waitState.reason === "budget_exhausted" ? "Workflow budget reached" : labels[category] || "Action required", tone: category === "task_failure" ? "danger" : "warn" };
  }
  return conversationTurnStatusPresentation(waitState.state || fallbackStatus);
}

export function preferredDagProposalId(items = [], {
  activeProposalId = "",
  confirmedProposalId = "",
} = {}) {
  const proposals = Array.isArray(items) ? items : [];
  // Items are newest first. A confirmed replacement outranks older review drafts.
  const actionable = proposals.find((item) =>
    item?.status === "review_ready" || item?.status === "draft" ||
    (item?.status === "confirmed" && item?.proposal_id === confirmedProposalId)
  );
  if (actionable?.proposal_id) return actionable.proposal_id;
  if (activeProposalId && proposals.some((item) => item?.proposal_id === activeProposalId)) {
    return activeProposalId;
  }
  if (confirmedProposalId && proposals.some((item) => item?.proposal_id === confirmedProposalId)) {
    return confirmedProposalId;
  }
  return proposals[0]?.proposal_id || "";
}

export function isCurrentConversationRequestEvent({
  requestId = "",
  hasPendingRequest = false,
  activeRequestId = "",
  eventSessionId = "",
  activeSessionId = "",
} = {}) {
  const normalizedRequestId = String(requestId || "");
  if (!normalizedRequestId) return false;
  if (hasPendingRequest) return true;
  return normalizedRequestId === String(activeRequestId || "") && (
    !eventSessionId || !activeSessionId || String(eventSessionId) === String(activeSessionId)
  );
}

export function conversationMessageIdentity(message = {}, renderedText = "", turnSequence = 0) {
  if (message?.kind === "agent_activity") {
    // Prefer the stable lifecycle key so retries of one logical node collapse
    // to a single Timeline card; fall back to the audit-unique event_key for
    // legacy activities produced before lifecycle_key was emitted.
    const lifecycleKey = String(message?.content?.lifecycle_key || "");
    const fallback = String(message?.content?.event_key || `${message?.role || "unknown"}:${renderedText}`);
    return `activity:${lifecycleKey || fallback}`;
  }
  if (message?.role === "user") {
    const messageId = String(message?.message_id || "").trim();
    return messageId ? `message:${messageId}` : `user:${turnSequence}:${String(renderedText || "")}`;
  }
  const content = message?.content && typeof message.content === "object" ? message.content : {};
  const logicalTurnId = message?.turn_id || message?.request_id ||
    content.turn_id || content.request_id || content.source_message_id;
  if (logicalTurnId) return `turn:${String(logicalTurnId)}`;
  return `turn:${turnSequence}:${String(message?.role || "unknown")}:${String(renderedText || "")}`;
}

const RESPONSE_SOURCE_RANK = new Map([
  ["provider", 3],
  ["deterministic_fallback", 2],
  ["legacy_local", 1],
]);

export function conversationMessageContent(message = {}) {
  const content = message?.content && typeof message.content === "object" ? { ...message.content } : {};
  // Gateway summaries may flatten provenance while full conversation records
  // keep it under content. Normalize both shapes before deduplication.
  for (const key of ["response_source", "provider_connection_id", "protocol", "requested_model", "response_model", "model", "evidence", "response_evidence", "usage"]) {
    if (content[key] === undefined && message?.[key] !== undefined) content[key] = message[key];
  }
  return content;
}

export function mergeConversationMessages(existing = {}, incoming = {}) {
  const existingContent = conversationMessageContent(existing);
  const incomingContent = conversationMessageContent(incoming);
  const candidates = [incomingContent, existingContent];
  const trustedSource = candidates
    .filter((content) => RESPONSE_SOURCE_RANK.has(String(content.response_source || "")))
    .sort((left, right) => (RESPONSE_SOURCE_RANK.get(String(right.response_source)) || 0) - (RESPONSE_SOURCE_RANK.get(String(left.response_source)) || 0))[0];
  const content = { ...existingContent, ...incomingContent };
  if (trustedSource) {
    for (const key of ["response_source", "provider_connection_id", "protocol", "requested_model", "response_model", "model", "evidence", "response_evidence", "usage"]) {
      if (trustedSource[key] !== undefined && trustedSource[key] !== null && trustedSource[key] !== "") content[key] = trustedSource[key];
    }
  }
  return { ...existing, ...incoming, content };
}

export function hasTaskBreakdown(detail = {}) {
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const dagNodes = Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : [];
  return delegations.length > 0 || dagNodes.length > 0 || normalizeGuideSteps(detail).length > 1;
}

// A plain conversation must not mount the Task activity affordance. Keep the
// rail reserved for durable execution, review, or tool activity that a user
// can inspect or act on.
export function hasTaskActivity(detail = {}) {
  const collections = [
    detail?.agent_delegations,
    detail?.workflow_runs,
    detail?.agent_dag_gates,
    detail?.pending_approvals,
    detail?.pending_human_inputs,
    detail?.conversation_actions,
    detail?.interventions,
    detail?.dag_patches,
    detail?.workspace_change_sets,
  ];
  return hasTaskBreakdown(detail) || Boolean(
    detail?.has_proposal ||
    detail?.agent_dag ||
    detail?.latest_run ||
    detail?.runtime_graph ||
    detail?.workspace_change_set ||
    collections.some((items) => Array.isArray(items) && items.length > 0),
  );
}

export function latestRuntimeFacts(detail = {}) {
  const messages = Array.isArray(detail?.messages) ? detail.messages : [];
  const message = [...messages].reverse().find((item) =>
    item?.content?.orchestration_summary === true &&
    item?.content?.runtime_facts &&
    typeof item.content.runtime_facts === "object" &&
    !Array.isArray(item.content.runtime_facts),
  );
  return message?.content?.runtime_facts || null;
}

export function runtimeFactsSummary(detail = {}) {
  const facts = latestRuntimeFacts(detail);
  const runbook = buildTaskRunbook(detail);
  const fallbackNodes = runbook.steps.map((step) => ({
    node_id: step.step_id,
    kind: step.node?.kind || "agent_task",
    model: step.model || "",
    usage: step.usage || null,
    status: step.status,
  }));
  if (!facts && !fallbackNodes.some((node) => node.model || node.usage)) return null;
  const nodes = Array.isArray(facts?.nodes) && facts.nodes.length ? facts.nodes : fallbackNodes;
  const agentNodes = nodes.filter((node) =>
    !["end", "condition", "join", "combine", "wait"].includes(String(node?.kind || "").toLowerCase())
  );
  const models = [...new Set(agentNodes.map((node) => String(node?.model || "").trim()).filter(Boolean))];
  const reportedTokens = agentNodes.reduce((total, node) => total + Number(node?.usage?.total_tokens || 0), 0);
  const budgetTokens = Number(facts?.dag?.budget_usage?.total_tokens || facts?.dag?.budget_usage?.input_tokens || 0);
  return {
    facts,
    agentNodeCount: agentNodes.length,
    models,
    totalTokens: reportedTokens || budgetTokens || null,
    failedNodes: agentNodes.filter((node) => ["failed", "blocked"].includes(String(node?.status || "").toLowerCase())),
    runningNodes: agentNodes.filter((node) => ["running", "queued"].includes(String(node?.status || "").toLowerCase())),
  };
}

function mergeDelegationCollection(current = [], incoming = [], identity) {
  const merged = new Map();
  for (const item of [...(Array.isArray(current) ? current : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const key = identity(item);
    if (key) merged.set(key, item);
  }
  return [...merged.values()];
}

/**
 * Session snapshots can be assembled while Agent runs are being created. A
 * short-lived same-DAG snapshot must not remove an already visible assignment
 * or close the Agent work drawer. A different DAG remains authoritative.
 */
export function mergeAgentDelegationSnapshots(nextDelegations = [], currentDelegations = [], {
  preserveMissing = false,
} = {}) {
  const incoming = Array.isArray(nextDelegations) ? nextDelegations : [];
  const current = Array.isArray(currentDelegations) ? currentDelegations : [];
  const currentByNode = new Map(current.map((item) => [`${item?.dag_id || ""}:${item?.node_id || ""}`, item]));
  const merged = incoming.map((item) => {
    const currentItem = currentByNode.get(`${item?.dag_id || ""}:${item?.node_id || ""}`) || null;
    const sameRun = Boolean(
      currentItem && (
        currentItem.agent_run_id === item.agent_run_id ||
        (!currentItem.agent_run_id && !item.agent_run_id)
      ),
    );
    const previous = sameRun ? currentItem : null;
    const events = compactAgentRunEvents(mergeDelegationCollection(previous?.events, item?.events, (event) =>
      event?.event_id || `${event?.sequence || ""}:${event?.type || ""}`,
    ));
    return {
      ...item,
      child_session_id: item?.child_session_id ?? previous?.child_session_id ?? null,
      child_session_status: item?.child_session_status ?? previous?.child_session_status ?? null,
      child_session_title: item?.child_session_title ?? previous?.child_session_title ?? null,
      latest_summary: item?.latest_summary ?? previous?.latest_summary ?? null,
      latest_result_id: item?.latest_result_id ?? previous?.latest_result_id ?? null,
      inspection_loaded: Boolean(item?.inspection_loaded || previous?.inspection_loaded),
      inspection_loading: Boolean(previous?.inspection_loading),
      inspection_error: previous?.inspection_error || "",
      messages: mergeDelegationCollection(previous?.messages, item?.messages, (message) =>
        message?.message_id || `${message?.created_at || ""}:${message?.role || ""}:${message?.kind || ""}`,
      ),
      actions: mergeDelegationCollection(previous?.actions, item?.actions, (action) => action?.action_id),
      artifacts: mergeDelegationCollection(previous?.artifacts, item?.artifacts, (artifact) =>
        artifact?.artifact_id || artifact?.storage_uri || artifact?.uri || artifact?.name,
      ),
      events,
      latest_event_sequence: Math.max(
        Number(item?.latest_event_sequence || 0),
        Number(previous?.latest_event_sequence || 0),
        Number(events.at(-1)?.sequence || 0),
      ),
    };
  });
  if (!preserveMissing) return merged;

  const incomingNodes = new Set(incoming.map((item) => `${item?.dag_id || ""}:${item?.node_id || ""}`));
  return [
    ...merged,
    ...current.filter((item) => !incomingNodes.has(`${item?.dag_id || ""}:${item?.node_id || ""}`)),
  ];
}

export function agentStepInspectionPresentation(step = {}, delegation = null) {
  const kind = String(step?.node?.kind || step?.kind || "").toLowerCase();
  if (["human_gate", "condition", "fanout", "combine", "foreach", "branch", "join", "wait", "end"].includes(kind)) {
    return {
      available: false,
      label: "System step",
      detail: "This Workflow control step has no Agent conversation.",
    };
  }
  if (!delegation) {
    return {
      available: false,
      label: "Unavailable",
      detail: "No durable Agent assignment exists for this step.",
    };
  }
  const status = canonicalGuideRuntimeStatus(step, delegation)
    || normalizedGuideRuntimeStatus(delegation.status || step.status)
    || "queued";
  const hasRun = Boolean(delegation.agent_run_id);
  const hasConversation = Boolean(
    delegation.child_session_id || (Array.isArray(delegation.messages) && delegation.messages.length),
  );
  if (hasConversation) {
    return {
      available: true,
      label: ["completed", "failed", "cancelled", "blocked", "waiting_human"].includes(status) ? "Inspect work" : "Open live work",
      detail: "Open this Agent's conversation, activity, and outputs.",
    };
  }
  if (hasRun || ["running", "started"].includes(status)) {
    return {
      available: true,
      label: "View startup",
      detail: "The Agent run exists and its conversation is being attached.",
    };
  }
  if (["queued", "draft", "ready", "accepted"].includes(status)) {
    return {
      available: true,
      label: "View assignment",
      detail: "This Agent is assigned but has not started yet.",
    };
  }
  return {
    available: true,
    label: "Inspect step",
    detail: "Inspect the durable assignment and current execution state.",
  };
}

export function groupTaskOutputs(items = []) {
  const final = [];
  const supporting = [];
  const unclassified = [];
  for (const item of Array.isArray(items) ? items : []) {
    const metadata = item?.metadata && typeof item.metadata === "object" ? item.metadata : {};
    const role = String(metadata.output_role || metadata.role || item?.role || "").toLowerCase();
    const isFinal = item?.final === true || metadata.final === true || ["final", "deliverable", "primary"].includes(role);
    (isFinal ? final : supporting).push(item);
    if (!isFinal && !role && item?.final !== false && metadata.final !== false) unclassified.push(item);
  }
  if (!final.length && unclassified.length) {
    const promoted = new Set(unclassified.slice(0, 3));
    final.push(...promoted);
    for (let index = supporting.length - 1; index >= 0; index -= 1) {
      if (promoted.has(supporting[index])) supporting.splice(index, 1);
    }
  }
  return { final, supporting };
}

export function taskOutputKeys(item = {}) {
  const metadata = item?.metadata && typeof item.metadata === "object" ? item.metadata : {};
  const keys = [];
  const add = (prefix, value) => {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized) keys.push(`${prefix}:${normalized}`);
  };
  add("artifact", item.artifact_id || item.artifactId);
  add("uri", item.storage_uri || item.uri || metadata.storage_uri);
  add("path", item.path || item.relativePath || metadata.path || (item.kind === "workspace_file" ? metadata.workspace_relative_path : ""));
  if (keys.length) return [...new Set(keys)];
  const name = String(item.name || item.title || "").trim().toLowerCase();
  const kind = String(item.mime_type || item.mimeType || item.kind || "").trim().toLowerCase();
  return name ? [`name:${name}:${kind}`] : [];
}

export function taskOutputIdentity(item = {}) {
  return taskOutputKeys(item)[0] || "";
}

export function canPreviewAppliedWorkspaceHtml({
  relativePath = "",
  changeKind = "",
  changeSetStatus = "",
  sourceRoot = "",
  currentWorkspaceRoot = "",
} = {}) {
  return (
    String(changeSetStatus).toLowerCase() === "applied" &&
    String(changeKind).toLowerCase() !== "deleted" &&
    /\.html?$/iu.test(String(relativePath)) &&
    Boolean(String(sourceRoot).trim()) &&
    String(sourceRoot).toLocaleLowerCase() === String(currentWorkspaceRoot).toLocaleLowerCase()
  );
}

export function groupAgentOutputs(agentArtifacts = [], delegations = []) {
  const grouped = groupTaskOutputs(agentArtifacts);
  const finalKeys = new Set(grouped.final.flatMap(taskOutputKeys));
  const supportingKeys = new Set();
  const supportingDelegations = [];
  for (const delegation of Array.isArray(delegations) ? delegations : []) {
    const artifacts = (Array.isArray(delegation?.artifacts) ? delegation.artifacts : []).filter((artifact) => {
      const keys = taskOutputKeys(artifact);
      if (keys.some((key) => finalKeys.has(key) || supportingKeys.has(key))) return false;
      for (const key of keys) supportingKeys.add(key);
      return true;
    });
    if (artifacts.length || delegation?.latest_summary) supportingDelegations.push({ ...delegation, artifacts });
  }
  return { finalArtifacts: grouped.final, supportingDelegations };
}

export function shouldMountTaskPreview({
  previewSessionId = "",
  previewTaskId = "",
  previewStatus = "ready",
  focusedTaskId = "",
  hasSlot = false,
  overlayOpen = false,
} = {}) {
  return Boolean(
    previewSessionId &&
    previewTaskId &&
    ["ready", "loading"].includes(String(previewStatus || "").toLowerCase()) &&
    previewTaskId === focusedTaskId &&
    hasSlot &&
    !overlayOpen
  );
}

export function isTaskWorkspaceActivePhase(phase) {
  return ACTIVE_PHASES.has(String(phase || "").toLowerCase());
}

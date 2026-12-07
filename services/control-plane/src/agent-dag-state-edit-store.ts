import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AGENT_DAGS_DIR, AGENT_DAG_STATE_EDITS_DIR } from "./config.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, invalidateDependencyResultBindingsForRevision, listAgentDags, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentResult, saveAgentTask } from "./agent-orchestration-store.js";
import { createAgentRun, saveAgentRun } from "./agent-runtime-store.js";
import type {
  AgentDagRecord,
  AgentDagStateEditRecord,
  AgentDagStateEditResumeStrategy,
  AgentDagStateEditStatus,
} from "./types.js";
import { getJsonStorageBackend, runJsonStorageTransaction } from "./storage-backend.js";
import { acquireAgentDagLease, releaseAgentDagLease } from "./agent-dag-lease-store.js";
import { isPlainObject, nowIso } from "./utils.js";
import { listPrimaryStateEdits, readPrimaryStateEdit, writePrimaryStateEdit } from "./relational/workflow/legacy-primary-store.js";
import { dependencyResultDigest, validateDependencyResultBinding } from "./dependency-result-content.js";
import { getSession, saveSession } from "./session-store.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "./conversation-turn-lease-store.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { optionalWorkspaceInputPaths, resolveForRead } from "./workspace-path-guard.js";
import { isCheckpointReusableReadOnlyTool } from "./capability-registry.js";
import { conversationWorkspaceRoot } from "./conversation-coding-workspace.js";

const storage = () => getJsonStorageBackend();
const scopedPath = (workspaceId: string, editId: string) => path.join(AGENT_DAG_STATE_EDITS_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(editId)}.json`);

function write<T>(file: string, value: T): T { storage().writeJson(file, value); return value; }
function read<T>(file: string): T | null { return storage().exists(file) ? storage().readJson<T>(file) : null; }

function normalizePath(value: string): string {
  return value.trim().replace(/^\$\.?/u, "").replace(/^\.+|\.+$/gu, "");
}

function pathParts(value: string): string[] {
  const normalized = normalizePath(value);
  if (!normalized || normalized.split(".").some((part) => !part || part === "__proto__" || part === "constructor" || part === "prototype")) {
    throw Object.assign(new Error(`Invalid state path: ${value}`), { code: "agent_dag_state_path_invalid" });
  }
  return normalized.split(".");
}

function valueAtPath(state: Record<string, unknown>, pathValue: string): unknown {
  let current: unknown = state;
  for (const part of pathParts(pathValue)) {
    if (!current || typeof current !== "object" || !(part in (current as Record<string, unknown>))) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function assignAtPath(state: Record<string, unknown>, pathValue: string, value: unknown): void {
  const parts = pathParts(pathValue);
  let current = state;
  for (const part of parts.slice(0, -1)) {
    const existing = current[part];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  current[parts.at(-1)!] = structuredClone(value);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function pathAllowed(pathValue: string, editablePaths: string[]): boolean {
  const normalized = normalizePath(pathValue);
  return editablePaths.some((candidate) => {
    const allowed = normalizePath(candidate);
    if (!allowed) return false;
    if (allowed.endsWith(".*")) return normalized === allowed.slice(0, -2) || normalized.startsWith(`${allowed.slice(0, -2)}.`);
    return normalized === allowed || normalized.startsWith(`${allowed}.`);
  });
}

function relatedPath(pathValue: string, candidate: string): boolean {
  const left = normalizePath(pathValue);
  const right = normalizePath(candidate);
  return left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);
}

function downstreamNodeIds(dag: AgentDagRecord, roots: string[]): string[] {
  const affected = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of dag.nodes) {
      if (affected.has(node.node_id)) continue;
      if (node.depends_on.some((dependency) => affected.has(dependency))) {
        affected.add(node.node_id);
        changed = true;
      }
    }
  }
  return [...affected];
}

function affectedNodes(dag: AgentDagRecord, changedPaths: string[], nodeId: string | null): string[] {
  const roots = dag.nodes
    .filter((node) => {
      if (nodeId && node.node_id === nodeId) return true;
      const statePaths = [
        ...Object.values(node.state_input || {}),
        ...node.state_output.map((mapping) => mapping.target_path),
        ...(node.condition?.path ? [node.condition.path] : []),
      ];
      return statePaths.some((pathValue) => changedPaths.some((changed) => relatedPath(changed, pathValue)));
    })
    .map((node) => node.node_id);
  return downstreamNodeIds(dag, roots.length ? roots : dag.nodes.filter((node) => node.status === "queued" || node.status === "running").map((node) => node.node_id));
}

function normalizeEdit(edit: AgentDagStateEditRecord): AgentDagStateEditRecord {
  return {
    ...edit,
    changed_paths: Array.isArray(edit.changed_paths) ? edit.changed_paths.map(normalizePath).filter(Boolean) : [],
    affected_nodes: Array.isArray(edit.affected_nodes) ? [...new Set(edit.affected_nodes)] : [],
    before_state: edit.before_state && typeof edit.before_state === "object" ? edit.before_state : {},
    proposed_state: edit.proposed_state && typeof edit.proposed_state === "object" ? edit.proposed_state : {},
  };
}

export function getAgentDagStateEdit(workspaceId: string, editId: string): AgentDagStateEditRecord | null {
  const primary = readPrimaryStateEdit<AgentDagStateEditRecord>(workspaceId, editId);
  if (primary !== undefined) return primary ? normalizeEdit(primary) : null;
  const edit = read<AgentDagStateEditRecord>(scopedPath(workspaceId, editId));
  return edit ? normalizeEdit(edit) : null;
}

export function listAgentDagStateEdits(workspaceId: string, dagId?: string): AgentDagStateEditRecord[] {
  const primary = listPrimaryStateEdits<AgentDagStateEditRecord>(workspaceId, dagId);
  if (primary !== undefined) return primary.map(normalizeEdit);
  return storage().listJsonFiles(path.join(AGENT_DAG_STATE_EDITS_DIR, encodeURIComponent(workspaceId)))
    .map((file) => normalizeEdit(storage().readJson<AgentDagStateEditRecord>(file)))
    .filter((edit) => !dagId || edit.dag_id === dagId)
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
}

export function createAgentDagStateEdit(input: {
  workspaceId: string;
  dagId: string;
  nodeId?: string | null;
  checkpointId?: string | null;
  changes: Record<string, unknown>;
  reason: string;
  requestedBy: string;
  expectedStateRevision?: number;
  resumeStrategy?: AgentDagStateEditResumeStrategy;
}): AgentDagStateEditRecord {
  const dag = getAgentDag(input.workspaceId, input.dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  const nodeId = input.nodeId || null;
  const node = nodeId ? dag.nodes.find((candidate) => candidate.node_id === nodeId) : null;
  if (nodeId && !node) throw Object.assign(new Error("Agent DAG node not found."), { code: "agent_dag_node_not_found" });
  const editablePaths = node?.human_gate?.editable_paths || [];
  if (!editablePaths.length) throw Object.assign(new Error("This Human Gate does not expose editable state paths."), { code: "agent_dag_state_edit_forbidden" });
  const changes = input.changes && typeof input.changes === "object" && !Array.isArray(input.changes) ? input.changes : {};
  const changedPaths = Object.keys(changes).map(normalizePath).filter(Boolean);
  if (!changedPaths.length) throw Object.assign(new Error("At least one state change is required."), { code: "agent_dag_state_edit_empty" });
  const disallowed = changedPaths.filter((pathValue) => !pathAllowed(pathValue, editablePaths));
  if (disallowed.length) throw Object.assign(new Error(`State paths are not editable: ${disallowed.join(", ")}`), { code: "agent_dag_state_edit_path_forbidden", paths: disallowed });
  const expectedRevision = Number.isInteger(input.expectedStateRevision) ? input.expectedStateRevision! : dag.state_revision;
  if (expectedRevision !== dag.state_revision) throw Object.assign(new Error("The DAG state changed; refresh the checkpoint before editing."), { code: "agent_dag_state_revision_conflict" });
  const beforeState = structuredClone(dag.state);
  const proposedState = structuredClone(dag.state);
  for (const [pathValue, value] of Object.entries(changes)) assignAtPath(proposedState, pathValue, value);
  const affected = affectedNodes(dag, changedPaths, nodeId);
  const edit: AgentDagStateEditRecord = {
    schema_version: 1,
    edit_id: `state_edit_${randomUUID()}`,
    workspace_id: input.workspaceId,
    dag_id: input.dagId,
    checkpoint_id: input.checkpointId || null,
    node_id: nodeId,
    status: "pending",
    requested_by: input.requestedBy,
    reason: input.reason.trim().slice(0, 2_000),
    expected_state_revision: expectedRevision,
    before_digest: digest(beforeState),
    after_digest: digest(proposedState),
    before_state: beforeState,
    proposed_state: proposedState,
    changed_paths: changedPaths,
    affected_nodes: affected,
    resume_strategy: input.resumeStrategy || "resume",
    created_at: nowIso(),
    reviewed_at: null,
    reviewed_by: null,
    applied_at: null,
    applied_by: null,
  };
  writePrimaryStateEdit(edit as unknown as Record<string, unknown>);
  write(scopedPath(edit.workspace_id, edit.edit_id), edit);
  appendAgentDagEvent({ workspaceId: edit.workspace_id, dagId: edit.dag_id, nodeId: edit.node_id || edit.dag_id, stateRevision: dag.state_revision, type: "state.edit.proposed", payload: { edit_id: edit.edit_id, changed_paths: edit.changed_paths, affected_nodes: edit.affected_nodes, before_digest: edit.before_digest, after_digest: edit.after_digest }, idempotencyKey: `state.edit.proposed:${edit.edit_id}` });
  return edit;
}

export function rejectAgentDagStateEdit(input: { workspaceId: string; editId: string; reviewedBy: string; reason?: string }): AgentDagStateEditRecord {
  const edit = getAgentDagStateEdit(input.workspaceId, input.editId);
  if (!edit) throw Object.assign(new Error("State edit not found."), { code: "agent_dag_state_edit_not_found" });
  if (edit.status !== "pending") throw Object.assign(new Error("State edit is no longer pending."), { code: "agent_dag_state_edit_not_pending" });
  edit.status = "rejected";
  edit.reason = input.reason?.trim().slice(0, 2_000) || edit.reason;
  edit.reviewed_at = nowIso();
  edit.reviewed_by = input.reviewedBy;
  writePrimaryStateEdit(edit as unknown as Record<string, unknown>);
  write(scopedPath(edit.workspace_id, edit.edit_id), edit);
  const dag = getAgentDag(edit.workspace_id, edit.dag_id);
  appendAgentDagEvent({ workspaceId: edit.workspace_id, dagId: edit.dag_id, nodeId: edit.node_id || edit.dag_id, stateRevision: dag?.state_revision || edit.expected_state_revision, type: "state.edit.rejected", payload: { edit_id: edit.edit_id, reason: edit.reason }, idempotencyKey: `state.edit.rejected:${edit.edit_id}` });
  return edit;
}

export function applyAgentDagStateEdit(input: { workspaceId: string; editId: string; appliedBy: string }): AgentDagStateEditRecord {
  const edit = getAgentDagStateEdit(input.workspaceId, input.editId);
  if (!edit) throw Object.assign(new Error("State edit not found."), { code: "agent_dag_state_edit_not_found" });
  if (edit.status === "applied") return edit;
  const lease = acquireAgentDagLease({ workspaceId: input.workspaceId, dagId: edit.dag_id, ownerId: `state-edit:${process.pid}:${randomUUID()}` });
  if (!lease) throw Object.assign(new Error("The DAG is owned by another executor; pause it before applying a state edit."), { code: "agent_dag_state_edit_lease_unavailable" });
  try {
    return runJsonStorageTransaction(() => applyStateEdit(input, { lease_id: lease.lease_id, fencing_token: lease.fencing_token }));
  } finally { releaseAgentDagLease(lease); }
}

function applyStateEdit(input: { workspaceId: string; editId: string; appliedBy: string }, fence: { lease_id: string; fencing_token: number }): AgentDagStateEditRecord {
  const edit = getAgentDagStateEdit(input.workspaceId, input.editId);
  if (!edit) throw Object.assign(new Error("State edit not found."), { code: "agent_dag_state_edit_not_found" });
  if (edit.status === "applied") return edit;
  if (edit.status !== "pending" && edit.status !== "approved") throw Object.assign(new Error("State edit is not awaiting approval."), { code: "agent_dag_state_edit_not_pending" });
  const dag = getAgentDag(edit.workspace_id, edit.dag_id);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  if (dag.status === "cancelled" && edit.resume_strategy !== "fork") throw Object.assign(new Error("A cancelled DAG cannot be revised; fork it to continue."), { code: "agent_dag_state_edit_cancelled" });
  if (dag.state_revision !== edit.expected_state_revision || digest(dag.state) !== edit.before_digest) throw Object.assign(new Error("The DAG changed after this edit was proposed."), { code: "agent_dag_state_revision_conflict" });
  let forkedDag: AgentDagRecord | null = null;
  if (edit.resume_strategy === "fork") {
    forkedDag = forkAgentDag({ workspaceId: edit.workspace_id, dagId: edit.dag_id, checkpointId: edit.checkpoint_id, state: edit.proposed_state, idempotencyKey: `fork:${edit.edit_id}`, createdBy: input.appliedBy });
  } else {
    dag.state = structuredClone(edit.proposed_state);
    dag.state_revision += 1;
  }
  if (forkedDag) {
    edit.status = "applied";
    edit.reviewed_at = edit.reviewed_at || nowIso();
    edit.reviewed_by = edit.reviewed_by || input.appliedBy;
    edit.applied_at = nowIso();
    edit.applied_by = input.appliedBy;
    edit.forked_dag_id = forkedDag.dag_id;
    writePrimaryStateEdit(edit as unknown as Record<string, unknown>);
    write(scopedPath(edit.workspace_id, edit.edit_id), edit);
    appendAgentDagEvent({ workspaceId: edit.workspace_id, dagId: edit.dag_id, nodeId: edit.node_id || edit.dag_id, stateRevision: dag.state_revision, type: "state.edit.applied", payload: { edit_id: edit.edit_id, changed_paths: edit.changed_paths, affected_nodes: edit.affected_nodes, before_digest: edit.before_digest, after_digest: edit.after_digest, resume_strategy: edit.resume_strategy, forked_dag_id: forkedDag.dag_id }, idempotencyKey: `state.edit.applied:${edit.edit_id}` });
    return edit;
  }
  const affected = new Set(edit.affected_nodes);
  for (const node of dag.nodes) {
    if (!affected.has(node.node_id)) continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (node.node_id === edit.node_id && node.kind === "human_gate") {
      const pendingGate = listAgentDagGates(dag.workspace_id, dag.dag_id).find((gate) => gate.node_id === node.node_id && gate.status === "pending");
      if (pendingGate) resolveAgentDagGate({ workspaceId: dag.workspace_id, gateId: pendingGate.gate_id, approved: true, response: { state_edit_id: edit.edit_id, state_edit_applied: true }, resolvedBy: input.appliedBy });
      node.status = "completed";
      node.metadata = { ...node.metadata, state_edit_id: edit.edit_id, state_edit_applied: true, gate_status: "submitted" };
      if (task) {
        task.status = "completed";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
      }
      continue;
    }
    if (["completed", "failed", "skipped", "blocked"].includes(node.status)) {
      node.status = "queued";
      node.metadata = { ...node.metadata, next_execution_origin: "revision", state_edit_id: edit.edit_id, invalidated_at: nowIso(),
        completed_result_id: null, completion_attempts: 0, completion_resume_run_id: null,
        completion_limit_gate_id: null, completion_runtime_consumed_seconds: 0,
        completion_no_progress_count: 0, completion_last_progress_key: null, transport_interruption_count: 0,
        controlled_loop: null, loop_limit_gate_id: null, loop_decision_result_id: null,
        loop_stopped: null, loop_decision_gate_id: null,
        tool_budget_consumed_rounds: 0, tool_budget_resume_run_id: null,
        gate_id: null, gate_status: null, gate_response: null, rework_gate_id: null,
        error_code: null, error_message: null, retry_not_before: null };
      if (task) {
        task.status = "queued";
        task.assigned_agent_run_id = null;
        task.context = { ...task.context, completion_feedback: null, controlled_loop_feedback: null, controlled_loop_decision: null };
        saveAgentTask(task, { recovery: true });
      }
    }
  }
  invalidateDependencyResultBindingsForRevision(dag, affected);
  if (dag.status !== "cancelled") dag.status = "ready";
  saveAgentDag(dag, { recovery: true, stateEditId: edit.edit_id, fence });
  edit.status = "applied";
  edit.reviewed_at = edit.reviewed_at || nowIso();
  edit.reviewed_by = edit.reviewed_by || input.appliedBy;
  edit.applied_at = nowIso();
  edit.applied_by = input.appliedBy;
  writePrimaryStateEdit(edit as unknown as Record<string, unknown>);
  write(scopedPath(edit.workspace_id, edit.edit_id), edit);
  appendAgentDagEvent({ workspaceId: edit.workspace_id, dagId: edit.dag_id, nodeId: edit.node_id || edit.dag_id, stateRevision: dag.state_revision, type: "state.edit.applied", payload: { edit_id: edit.edit_id, changed_paths: edit.changed_paths, affected_nodes: edit.affected_nodes, before_digest: edit.before_digest, after_digest: edit.after_digest, resume_strategy: edit.resume_strategy }, idempotencyKey: `state.edit.applied:${edit.edit_id}` });
  return edit;
}

export function planPartialDeliveryRepair(dag: AgentDagRecord): { paths: string[]; rerun_node_ids: string[] } | null {
  if (dag.status !== "completed" || dag.parent_dag_id || dag.research_acceptance || dag.policy.require_reviewer ||
    dag.nodes.some(node => node.status !== "completed" || node.kind !== "agent_task" || node.role === "reviewer" || node.condition ||
      node.loop || node.rework || node.reviewer_node_id || node.state_output.length || Object.keys(node.state_input).length || node.join_policy !== "all" ||
      node.metadata.context_inheritance !== undefined) ||
    dag.edges.some(edge => edge.condition || edge.from_port !== "success") ||
    listAgentDags(dag.workspace_id, dag.session_id).some(other => other.parent_dag_id === dag.dag_id)) return null;
  const rerun = new Set<string>();
  const paths = new Set<string>();
  for (const node of dag.nodes) {
    const result = listAgentResults(node.task_id).find(item => item.result_id === node.metadata.completed_result_id);
    if (!result || result.verification.status !== "verified") return null;
    if (result.status === "completed") continue;
    const acceptance = result.verification.evidence.partial_acceptance;
    if (result.status !== "partial" || !isPlainObject(acceptance) || acceptance.reason !== "approved_optional_workspace_inputs" ||
      !Array.isArray(acceptance.missing_workspace_inputs)) return null;
    const missing = optionalWorkspaceInputPaths(acceptance.missing_workspace_inputs.map(item => isPlainObject(item) ? item.path : null));
    const approved = optionalWorkspaceInputPaths(node.metadata.optional_workspace_inputs);
    if (!missing.length || missing.some(file => !approved.includes(file))) return null;
    for (const file of missing) paths.add(file);
    rerun.add(node.node_id);
  }
  if (!rerun.size) return null;
  // Readiness is based on result dependencies. Every downstream reader must
  // bind the new version, including readers several steps away.
  for (let size = -1; size !== rerun.size;) {
    size = rerun.size;
    for (const node of dag.nodes) if (node.depends_on.some(id => rerun.has(id))) rerun.add(node.node_id);
  }
  for (const nodeId of rerun) {
    const node = dag.nodes.find(item => item.node_id === nodeId)!;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (!task || task.permission_ceiling.workspace_write || task.context.context_inheritance !== undefined || task.context.code_task_lane === true ||
      task.permission_ceiling.allowed_tools.some(tool => tool !== "tool_result_read" && !isCheckpointReusableReadOnlyTool(tool, dag.workspace_id))) return null;
  }
  return { paths: [...paths], rerun_node_ids: [...rerun] };
}

export function startPartialDeliveryRepair(input: { workspaceId: string; dagId: string; createdBy: string }): AgentDagRecord {
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
  const source = getAgentDag(input.workspaceId, input.dagId);
  if (!source) return fail("agent_dag_not_found", "Workflow not found.");
  const idempotencyKey = `fork:partial-delivery:${source.dag_id}`;
  const current = getSession(source.session_id);
  const currentDag = current && typeof current.metadata.latest_agent_dag_id === "string"
    ? getAgentDag(input.workspaceId, current.metadata.latest_agent_dag_id) : null;
  if (current && !current.archived && current.workspace_id === input.workspaceId && currentDag?.session_id === source.session_id &&
    currentDag.idempotency_key === idempotencyKey) return currentDag;
  const lease = acquireConversationTurnLease({ workspaceId: input.workspaceId, sessionId: source.session_id });
  if (!lease) return fail("conversation_turn_in_progress", "Wait for the current conversation turn before continuing the workflow.");
  try {
    return runJsonStorageTransaction(() => {
      const owner = getSession(source.session_id);
      if (!owner || owner.archived || owner.workspace_id !== input.workspaceId) return fail("agent_dag_not_found", "Workflow not found.");
      const prior = listAgentDags(input.workspaceId, source.session_id).find(dag => dag.idempotency_key === idempotencyKey);
      if (prior && owner.metadata.latest_agent_dag_id === prior.dag_id) return prior;
      const delivery = owner.metadata.agent_dag_delivery;
      if (owner.status !== "completed" || owner.metadata.latest_agent_dag_id !== source.dag_id || !isPlainObject(delivery) ||
        delivery.status !== "partial" || delivery.dag_id !== source.dag_id || delivery.state_revision !== source.state_revision) {
        return fail("agent_dag_partial_repair_stale", "Continue only the latest delivered partial workflow.");
      }
      const repair = planPartialDeliveryRepair(source);
      if (!repair) return fail("agent_dag_partial_repair_unsupported", "This partial delivery cannot safely rerun selected steps.");
      const binding = getActiveSessionWorkspaceBinding(source.session_id);
      if (!binding || binding.workspace_id !== input.workspaceId || (source.workspace_binding_id && binding.binding_id !== source.workspace_binding_id)) {
        return fail("agent_dag_partial_repair_workspace_changed", "Reconnect the original workspace before continuing this workflow.");
      }
      const root = conversationWorkspaceRoot(source.session_id, binding);
      const unavailable = repair.paths.filter(file => {
        try { return !fs.statSync(resolveForRead(root, file)).isFile(); } catch { return true; }
      });
      if (unavailable.length) return fail("agent_dag_partial_repair_input_missing", `Add these files before continuing: ${unavailable.join(", ")}.`);
      const fork = forkAgentDag({ ...input, idempotencyKey, repair: { ...repair, workspaceBindingId: binding.binding_id } });
      owner.status = "draft";
      saveSession(owner, { recovery: true });
      owner.status = "running";
      owner.metadata = { ...owner.metadata, latest_agent_dag_id: fork.dag_id, latest_agent_dag_status: fork.status,
        active_agent_dag_ids: [fork.dag_id], agent_dag_delivery: null, latest_agent_dag_aggregation_status: "not_started",
        latest_agent_dag_aggregation_error: null, pending_decision: null, latest_orchestrator_intent: "agent_dag_partial_repair_started" };
      owner.updated_at = nowIso();
      saveSession(owner);
      return fork;
    });
  } finally {
    releaseConversationTurnLease(lease);
  }
}

export function forkAgentDag(input: {
  workspaceId: string;
  dagId: string;
  checkpointId?: string | null;
  state?: Record<string, unknown>;
  idempotencyKey: string;
  createdBy: string;
  repair?: { rerun_node_ids: string[]; workspaceBindingId: string };
}): AgentDagRecord {
  const source = getAgentDag(input.workspaceId, input.dagId);
  if (!source) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  const existing = listAgentDagsForFork(input.workspaceId, input.idempotencyKey);
  if (existing) return existing;
  const fork = createAgentDag({
    workspaceId: input.workspaceId,
    sessionId: source.session_id,
    sourceMessageId: source.source_message_id,
    idempotencyKey: input.idempotencyKey,
    teamId: source.team_id,
    title: input.repair ? `${source.title.replace(/ \(Updated\)$/u, "")} (Updated)` : `${source.title} (Fork)`,
    objective: source.objective,
    executionContract: source.execution_contract,
    orchestratorBinding: source.orchestrator_binding,
    parentDagId: input.repair ? null : source.dag_id,
    workspaceBindingId: input.repair?.workspaceBindingId,
    delegationDepth: source.delegation_depth,
    policy: source.policy,
    stateSchema: source.state_schema,
    initialState: structuredClone(input.state || source.state),
    createdBy: input.createdBy,
  });
  const rerun = new Set(input.repair?.rerun_node_ids || []);
  const nodeMap = new Map<string, string>();
  const taskMap = new Map<string, NonNullable<ReturnType<typeof getAgentTask>>>();
  const taskIdMap = new Map<string, string>();
  const remainingNodes = [...source.nodes];
  const orderedNodes: typeof source.nodes = [];
  while (remainingNodes.length) {
    const ready = remainingNodes.filter((node) => node.depends_on.every((dependency) => nodeMap.has(dependency)));
    if (!ready.length) {
      throw Object.assign(new Error("Source Agent DAG dependencies cannot be reconstructed for Fork."), { code: "agent_dag_fork_dependency_invalid" });
    }
    for (const node of ready) {
      remainingNodes.splice(remainingNodes.indexOf(node), 1);
      orderedNodes.push(node);
      const sourceTask = getAgentTask(source.workspace_id, node.task_id);
      if (!sourceTask) throw Object.assign(new Error(`Source AgentTask ${node.task_id} is missing.`), { code: "agent_dag_task_reference_mismatch" });
      const dependencies = node.depends_on.map((dependency) => {
        const mapped = nodeMap.get(dependency);
        if (!mapped) throw Object.assign(new Error(`Source Agent DAG dependency ${dependency} was not cloned.`), { code: "agent_dag_fork_dependency_invalid" });
        return mapped;
      });
      const cloned = addAgentDagTask({
        dag: fork,
        name: sourceTask.title,
        objective: sourceTask.objective,
        binding: node.binding_snapshot,
        role: node.role,
        dependsOn: dependencies,
        expectedOutput: sourceTask.expected_output,
        acceptanceCriteria: sourceTask.acceptance_criteria,
        verificationSteps: sourceTask.verification_steps,
        context: structuredClone(sourceTask.context),
        requestedAutonomy: sourceTask.permission_ceiling.autonomy_mode,
        allowedTools: sourceTask.permission_ceiling.allowed_tools,
        maxToolRounds: sourceTask.budget.max_tool_rounds,
        maxRuntimeSeconds: sourceTask.budget.max_runtime_seconds,
        idempotencyKey: `${input.idempotencyKey}:${node.node_id}`,
        reviewerNodeId: null,
        kind: node.kind,
        joinPolicy: node.join_policy,
        joinQuorum: node.join_quorum,
        condition: node.condition,
        stateInput: node.state_input,
        stateOutput: node.state_output,
        humanGate: node.human_gate,
        loop: node.loop,
        retryPolicy: node.retry_policy,
      });
      nodeMap.set(node.node_id, cloned.node.node_id);
      taskMap.set(node.node_id, cloned.task);
      taskIdMap.set(sourceTask.task_id, cloned.task.task_id);
      const metadata = input.repair ? Object.fromEntries(Object.entries(node.metadata).filter(([key]) => [
        "execution_purpose", "final_aggregate", "entry_policy", "required_workspace_inputs", "optional_workspace_inputs",
        "evidence_mode", "requires_upstream_evidence", "partial_result_policy", "definition_node_id", "requires_live_verification",
        "requires_verified_citations", "max_completion_attempts", "completion_no_progress_limit",
      ].includes(key))) : node.metadata;
      cloned.node.metadata = { ...cloned.node.metadata, ...metadata, forked_from_node_id: node.node_id, next_execution_origin: "fork" };
    }
  }
  for (const sourceNode of orderedNodes) {
    const sourceTask = getAgentTask(source.workspace_id, sourceNode.task_id);
    if (!sourceTask) throw Object.assign(new Error(`Source AgentTask ${sourceNode.task_id} is missing.`), { code: "agent_dag_task_reference_mismatch" });
    const clonedNode = fork.nodes.find((node) => node.metadata.forked_from_node_id === sourceNode.node_id);
    const clonedTask = taskMap.get(sourceNode.node_id);
    if (!clonedNode || !clonedTask) throw Object.assign(new Error(`Forked AgentTask ${sourceTask.task_id} is missing.`), { code: "agent_dag_fork_task_missing" });
    if (sourceTask.parent_task_id) {
      const parentTaskId = taskIdMap.get(sourceTask.parent_task_id);
      if (!parentTaskId) throw Object.assign(new Error(`Source parent AgentTask ${sourceTask.parent_task_id} was not cloned.`), { code: "agent_dag_fork_parent_invalid" });
      const parentTask = [...taskMap.values()].find((task) => task.task_id === parentTaskId);
      if (!parentTask) throw Object.assign(new Error(`Forked parent AgentTask ${parentTaskId} is missing.`), { code: "agent_dag_fork_parent_invalid" });
      clonedTask.parent_task_id = parentTaskId;
      clonedTask.depth = parentTask.depth + 1;
    } else {
      clonedTask.parent_task_id = null;
      clonedTask.depth = sourceTask.depth;
    }
    const context = structuredClone(clonedTask.context);
    if (input.repair) for (const key of ["execution_context_snapshot", "execution_context_inline", "completion_feedback", "workspace_recovery",
      "controlled_loop_feedback", "controlled_loop_decision", "review_feedback", "review_result_bindings"]) delete context[key];
    if (typeof context.review_task_id === "string") {
      context.review_task_id = taskIdMap.get(context.review_task_id) || context.review_task_id;
    }
    if (Array.isArray(context.review_task_ids)) {
      context.review_task_ids = context.review_task_ids.map((taskId) =>
        typeof taskId === "string" ? taskIdMap.get(taskId) || taskId : taskId
      );
    }
    if (typeof context.parent_task_id === "string") {
      context.parent_task_id = taskIdMap.get(context.parent_task_id) || context.parent_task_id;
    }
    clonedTask.context = context;
    clonedNode.reviewer_node_id = sourceNode.reviewer_node_id
      ? nodeMap.get(sourceNode.reviewer_node_id) || null
      : null;
    saveAgentTask(clonedTask, { recovery: true, fork: true });
  }
  fork.edges = source.edges.map((edge) => {
    const fromNodeId = nodeMap.get(edge.from_node_id);
    const toNodeId = nodeMap.get(edge.to_node_id);
    if (!fromNodeId || !toNodeId) {
      throw Object.assign(new Error(`Source edge ${edge.edge_id} has an unmapped endpoint.`), { code: "agent_dag_fork_edge_invalid" });
    }
    return {
      ...edge,
      edge_id: `${input.idempotencyKey}:${edge.edge_id}`,
      from_node_id: fromNodeId,
      to_node_id: toNodeId,
    };
  });
  fork.state = structuredClone(input.state || source.state);
  if (input.repair && isPlainObject(fork.state.nodes)) delete fork.state.nodes;
  fork.state_revision = source.state_revision;
  const preservedResults = new Map<string, ReturnType<typeof saveAgentResult>>();
  for (const sourceNode of orderedNodes) {
    const sourceTask = getAgentTask(source.workspace_id, sourceNode.task_id);
    const clonedNode = fork.nodes.find((node) => node.metadata.forked_from_node_id === sourceNode.node_id);
    const clonedTask = taskMap.get(sourceNode.node_id);
    if (!sourceTask || !clonedNode || !clonedTask) continue;
    if (!rerun.has(sourceNode.node_id) && (sourceNode.status === "completed" || sourceNode.status === "skipped")) {
      clonedNode.status = sourceNode.status;
      clonedNode.metadata = { ...clonedNode.metadata, execution_origin: "fork", fork_preserved_status: sourceNode.status };
      clonedTask.status = sourceNode.status;
      const requiresResult = typeof sourceNode.metadata.completed_result_id === "string"
        || ["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"].includes(sourceNode.kind);
      if (sourceNode.status === "completed" && requiresResult) {
        const completedResultId = typeof sourceNode.metadata.completed_result_id === "string"
          ? sourceNode.metadata.completed_result_id
          : null;
        const fallbackBindings = completedResultId
          ? []
          : source.nodes.flatMap((candidate) => {
              const bindings = candidate.metadata.dependency_result_bindings;
              const binding = bindings && typeof bindings === "object" && !Array.isArray(bindings)
                ? (bindings as Record<string, unknown>)[sourceNode.node_id]
                : null;
              return binding && typeof binding === "object" && !Array.isArray(binding) && typeof (binding as Record<string, unknown>).result_id === "string"
                ? [binding as Record<string, unknown>]
                : [];
            });
        const fallbackResultIds = [...new Set(fallbackBindings.map((binding) => String(binding.result_id)))];
        if (fallbackResultIds.length > 1) {
          throw Object.assign(new Error(`Completed source node ${sourceNode.node_id} has conflicting legacy result pins.`), {
            code: "agent_dag_fork_result_binding_ambiguous",
          });
        }
        const selectedFallbackBinding = fallbackBindings[0] || null;
        const selectedResultId = completedResultId || fallbackResultIds[0] || null;
        const sourceResult = selectedResultId
          ? listAgentResults(sourceTask.task_id).find((result) => result.result_id === selectedResultId) || null
          : null;
        if (!sourceResult || sourceResult.status !== "completed") {
          throw Object.assign(new Error(`Completed source node ${sourceNode.node_id} has no durable result to fork.`), {
            code: "agent_dag_fork_result_missing",
          });
        }
        validateDependencyResultBinding({
          binding: selectedFallbackBinding || { result_id: sourceResult.result_id },
          result: sourceResult,
          expectedNode: sourceNode,
          expectedTaskId: sourceTask.task_id,
          context: "dependency",
        });
        // AgentResult has a durable AgentRun foreign key. A fork snapshot is
        // local provenance, not a replay of the source provider invocation.
        const snapshotRun = createAgentRun({
          workspaceId: fork.workspace_id,
          kind: "workflow_node",
          bindingSnapshot: clonedTask.binding_snapshot,
          workflowRunId: fork.dag_id,
          nodeRunId: clonedNode.node_id,
          attempt: 1,
          executionOrigin: "fork",
          metadata: {
            fork_snapshot: true,
            provider_invocation: false,
            budgeted: false,
            execution_boundary: "fork-snapshot",
            source_dag_id: source.dag_id,
            source_node_id: sourceNode.node_id,
            source_task_id: sourceTask.task_id,
            source_result_id: sourceResult.result_id,
            source_agent_run_id: sourceResult.agent_run_id,
          },
        });
        snapshotRun.status = "completed";
        snapshotRun.finished_at = nowIso();
        saveAgentRun(snapshotRun, { recovery: true });
        const clonedResult = saveAgentResult({
          task_id: clonedTask.task_id,
          agent_run_id: snapshotRun.agent_run_id,
          producer_node_id: clonedNode.node_id,
          producer_task_id: clonedTask.task_id,
          status: sourceResult.status,
          summary: sourceResult.summary,
          output: structuredClone(sourceResult.output),
          typed_output: structuredClone(sourceResult.typed_output ?? sourceResult.output),
          artifact_refs: structuredClone(sourceResult.artifact_refs),
          evidence_refs: structuredClone(sourceResult.evidence_refs || []),
          verification: structuredClone(sourceResult.verification),
          error_code: sourceResult.error_code,
          state_revision: sourceResult.state_revision,
          generated_at: sourceResult.generated_at ?? sourceResult.created_at,
        });
        preservedResults.set(clonedNode.node_id, clonedResult);
        clonedNode.metadata = { ...clonedNode.metadata, completed_result_id: clonedResult.result_id };
        if (input.repair) assignAtPath(fork.state, `nodes.${clonedNode.node_id}`, { summary: clonedResult.summary, output: clonedResult.output, artifact_refs: clonedResult.artifact_refs });
      }
      saveAgentTask(clonedTask, { recovery: true, fork: true });
    }
  }
  for (const clonedNode of fork.nodes) {
    const bindings = clonedNode.depends_on.reduce<Record<string, unknown>>((current, dependencyId) => {
      const result = preservedResults.get(dependencyId);
      const dependency = fork.nodes.find((node) => node.node_id === dependencyId);
      if (!result || !dependency) return current;
      current[dependencyId] = {
        result_id: result.result_id,
        state_revision: result.state_revision ?? null,
        generated_at: result.generated_at ?? result.created_at,
        producer_node_id: dependency.node_id,
        producer_task_id: dependency.task_id,
        result_digest: dependencyResultDigest(result),
        agent_run_id: result.agent_run_id,
        bound_at: nowIso(),
      };
      return current;
    }, {});
    if (Object.keys(bindings).length) {
      clonedNode.metadata = {
        ...clonedNode.metadata,
        dependency_result_bindings: {
          ...(typeof clonedNode.metadata.dependency_result_bindings === "object" && clonedNode.metadata.dependency_result_bindings !== null
            ? clonedNode.metadata.dependency_result_bindings as Record<string, unknown>
            : {}),
          ...bindings,
        },
      };
    }
  }
  fork.status = "ready";
  fork.revision += 1;
  saveAgentDag(fork, { recovery: true, fork: true });
  appendAgentDagEvent({ workspaceId: fork.workspace_id, dagId: fork.dag_id, nodeId: fork.dag_id, stateRevision: fork.state_revision, type: "dag.forked", payload: { source_dag_id: source.dag_id, checkpoint_id: input.checkpointId || null, preserved_nodes: source.nodes.filter((node) => !rerun.has(node.node_id) && (node.status === "completed" || node.status === "skipped")).map((node) => node.node_id), queued_nodes: fork.nodes.filter((node) => node.status === "queued").map((node) => node.node_id), ...(input.repair ? { reason: "partial_delivery_repair" } : {}) }, idempotencyKey: `dag.forked:${input.idempotencyKey}` });
  return fork;
}

function listAgentDagsForFork(workspaceId: string, idempotencyKey: string): AgentDagRecord | null {
  const directory = path.join(AGENT_DAGS_DIR, encodeURIComponent(workspaceId));
  return storage().listJsonFiles(directory)
    .map((file) => storage().readJson<AgentDagRecord>(file))
    .find((dag) => dag.idempotency_key === idempotencyKey) || null;
}

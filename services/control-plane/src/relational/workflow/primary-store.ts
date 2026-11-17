import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../../config.js";
import { openRelationalDatabase, type RelationalDatabase } from "../../db/sqlite-database.js";
import { getJsonStorageBackendKind } from "../../storage-backend.js";
import { activeWorkflowRuntimeTransactionDatabase, withWorkflowRuntimeTransactionScope } from "./transaction-scope.js";
import type { AgentDagGateRecord, AgentDagRecord, AgentMessageEnvelope, AgentResultRecord, AgentRunRecord, AgentTaskRecord, NodeRunRecord, RuntimeHumanGateRecord } from "../../types.js";
import type { RuntimeJobRecord } from "../../runtime/runtime-job-store.js";
import type { RuntimeWorkerRecord } from "../../runtime/runtime-worker-store.js";
import type { WorkerEvidence } from "../../runtime-protocol.js";
import type { RuntimeEventCursorRecord } from "../../runtime/runtime-event-cursor-store.js";
import type { WorkerLeaseRecord } from "../../runtime/worker-lease-store.js";

const PRIMARY_PHASES = new Set(["relational_primary", "relational_only", "compatibility_removed"]);

function databasePath(): string {
  return path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
}

function asRow(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseEnvelope<T>(value: unknown, entity: string): T {
  if (typeof value !== "string") throw new Error(`Workflow relational ${entity} envelope is missing.`);
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as T;
  } catch (error) {
    throw new Error(`Workflow relational ${entity} envelope is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isInternalPlaceholder(value: unknown): boolean {
  const record = asRow(value);
  return record?.legacy_placeholder === true || record?.legacy_runtime_topology === true;
}

function parsePublicEnvelope<T extends object>(value: unknown, entity: string): T | null {
  const parsed = parseEnvelope<Record<string, unknown>>(value, entity);
  return isInternalPlaceholder(parsed) ? null : parsed as T;
}

function publicEnvelopes<T extends object>(values: readonly unknown[], column: string, entity: string): T[] {
  return values.flatMap((value) => {
    const source = asRow(value);
    if (!source) throw new Error(`Workflow relational ${entity} query returned an invalid row.`);
    const parsed = parsePublicEnvelope<T>(source[column], entity);
    return parsed ? [parsed] : [];
  });
}

function isPrimary(database: RelationalDatabase): boolean {
  const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='domain_cutovers'").get();
  if (!table) return false;
  const state = asRow(database.prepare("SELECT phase, primary_source, watermark FROM domain_cutovers WHERE domain='workflow-runtime'").get());
  if (!state || !PRIMARY_PHASES.has(String(state.phase))) return false;
  if (state.primary_source !== "relational" || typeof state.watermark !== "string" || !state.watermark) {
    throw new Error("WORKFLOW_RUNTIME_RELATIONAL_CUTOVER_INCOMPLETE: relational source watermark is missing.");
  }
  for (const tableName of ["relational_workflow_runs", "relational_agent_dags", "relational_agent_dag_nodes", "relational_agent_dag_events", "relational_agent_dag_execution_leases", "relational_workflow_authority_claims", "relational_agent_dag_budget_reservations", "relational_agent_dag_evidence", "relational_agent_runs", "relational_agent_run_events", "relational_agent_tasks", "relational_agent_messages", "relational_agent_results", "relational_node_runs", "relational_runtime_workers", "relational_runtime_jobs", "relational_worker_evidence", "relational_agent_dag_gate_context", "relational_worker_lease_records", "relational_runtime_event_cursor_records", "relational_runtime_human_gate_records", "relational_runs", "relational_events"]) {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName)) {
      throw new Error(`WORKFLOW_RUNTIME_RELATIONAL_CUTOVER_INCOMPLETE: required table ${tableName} is missing.`);
    }
  }
  return true;
}

export function withWorkflowRuntimeRelationalPrimary<T>(operation: (database: RelationalDatabase) => T): T | undefined {
  const scoped = activeWorkflowRuntimeTransactionDatabase(databasePath());
  if (scoped) return operation(scoped);
  if (getJsonStorageBackendKind() !== "sqlite") return undefined;
  const target = databasePath();
  if (!fs.existsSync(target)) return undefined;
  const database = openRelationalDatabase(target);
  try {
    if (!isPrimary(database)) return undefined;
    return operation(database);
  } finally {
    database.close();
  }
}

/**
 * Runs one narrowly-scoped workflow repair with both relational records and
 * SQLite JSON/KV mirrors on the same connection. Existing primary store
 * methods compose through savepoints inside this scope.
 */
export function withWorkflowRuntimeRelationalTransaction<T>(operation: () => T): T | undefined {
  if (getJsonStorageBackendKind() !== "sqlite") return undefined;
  const target = databasePath();
  if (!fs.existsSync(target)) return undefined;
  const database = openRelationalDatabase(target);
  try {
    if (!isPrimary(database)) return undefined;
    const scoped = database.transaction(() => withWorkflowRuntimeTransactionScope(database, operation));
    for (const callback of scoped.afterCommit) callback();
    return scoped.value;
  } finally {
    database.close();
  }
}

export function isWorkflowRuntimeRelationalPrimaryAdapterActive(input: { readonly database: RelationalDatabase }): boolean {
  if (getJsonStorageBackendKind() !== "sqlite") return false;
  const tablesPresent = ["relational_workflow_runs", "relational_agent_dags", "relational_agent_dag_nodes", "relational_agent_dag_edges", "relational_agent_dag_events", "relational_agent_dag_execution_leases", "relational_workflow_authority_claims", "relational_agent_dag_budget_reservations", "relational_agent_dag_evidence", "relational_agent_dag_gates", "relational_agent_runs", "relational_agent_run_events", "relational_agent_results", "relational_node_runs", "relational_runtime_workers", "relational_runtime_jobs", "relational_worker_leases", "relational_worker_evidence", "relational_runtime_event_cursors", "relational_runtime_human_gates", "relational_agent_dag_gate_context", "relational_worker_lease_records", "relational_runtime_event_cursor_records", "relational_runtime_human_gate_records", "relational_runs", "relational_events"]
    .every((name) => Boolean(input.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)));
  if (!tablesPresent) return false;
  const checks: readonly {
    table: string;
    idColumn: string;
    workspaceColumn?: string;
    envelopeColumn: string;
    envelopeId: string;
    envelopeWorkspace?: string;
    entity: string;
  }[] = [
    { table: "relational_agent_dags", idColumn: "dag_id", workspaceColumn: "workspace_id", envelopeColumn: "state_json", envelopeId: "dag_id", envelopeWorkspace: "workspace_id", entity: "agent DAG" },
    { table: "relational_agent_runs", idColumn: "agent_run_id", workspaceColumn: "workspace_id", envelopeColumn: "metadata_json", envelopeId: "agent_run_id", envelopeWorkspace: "workspace_id", entity: "agent run" },
    { table: "relational_node_runs", idColumn: "node_run_id", envelopeColumn: "metadata_json", envelopeId: "node_run_id", entity: "node run" },
    { table: "relational_runtime_workers", idColumn: "worker_id", envelopeColumn: "metadata_json", envelopeId: "worker_id", entity: "runtime worker" },
    { table: "relational_runtime_jobs", idColumn: "job_id", envelopeColumn: "payload_json", envelopeId: "job_id", entity: "runtime job" },
  ];
  for (const check of checks) {
    const columns = [check.idColumn, check.workspaceColumn, check.envelopeColumn].filter((value): value is string => Boolean(value));
    for (const value of input.database.prepare(`SELECT ${columns.join(",")} FROM ${check.table}`).all()) {
      const source = asRow(value);
      if (!source) throw new Error(`Workflow relational ${check.entity} query returned an invalid row.`);
      const envelope = parseEnvelope<Record<string, unknown>>(source[check.envelopeColumn], check.entity);
      if (isInternalPlaceholder(envelope)) continue;
      const identityMatches = envelope[check.envelopeId] === source[check.idColumn] &&
        (!check.envelopeWorkspace || envelope[check.envelopeWorkspace] === source[check.workspaceColumn!]);
      if (!identityMatches || typeof envelope.status !== "string" || !envelope.status) {
        throw new Error(`Workflow relational ${check.entity} envelope does not match relational identity columns.`);
      }
    }
  }
  return true;
}

export function readPrimaryAgentRun(agentRunId: string): AgentRunRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const value = database.prepare("SELECT metadata_json FROM relational_agent_runs WHERE agent_run_id=?").get(agentRunId);
    return value ? parsePublicEnvelope<AgentRunRecord>((value as Record<string, unknown>).metadata_json, "agent run") : null;
  });
}

export function listPrimaryAgentRuns(workspaceId: string, filters: { workflowRunId?: string; status?: AgentRunRecord["status"] } = {}): AgentRunRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const clauses = ["workspace_id=?"];
    const params: string[] = [workspaceId];
    if (filters.workflowRunId) { clauses.push("workflow_run_id=?"); params.push(filters.workflowRunId); }
    if (filters.status) { clauses.push("status=?"); params.push(filters.status); }
    return publicEnvelopes<AgentRunRecord>(database.prepare(`SELECT metadata_json FROM relational_agent_runs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, agent_run_id DESC`).all(...params), "metadata_json", "agent run");
  });
}

export function writePrimaryAgentRun(run: AgentRunRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => {
    // Root/aggregation runs can belong to a workflow without belonging to a
    // graph node. Populate the composite DAG/node FK only for node-owned runs.
    if (run.node_run_id && !run.workflow_run_id) {
      throw new Error("WORKFLOW_RUNTIME_AGENT_RUN_TOPOLOGY_INCOMPLETE: node_run_id requires workflow_run_id.");
    }
    const dagId = run.node_run_id ? run.workflow_run_id : null;
    const nodeId = run.node_run_id ? run.node_run_id : null;
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id, workflow_run_id, dag_id, node_id, workspace_id, parent_agent_run_id, attempt, kind, status,
      binding_snapshot_id, input_digest, output_digest, error_code, error_message, metadata_json,
      created_at, started_at, finished_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(agent_run_id) DO UPDATE SET workflow_run_id=excluded.workflow_run_id, dag_id=excluded.dag_id,
      node_id=excluded.node_id, workspace_id=excluded.workspace_id, parent_agent_run_id=excluded.parent_agent_run_id,
      attempt=excluded.attempt, kind=excluded.kind, status=excluded.status, binding_snapshot_id=excluded.binding_snapshot_id,
      input_digest=excluded.input_digest, output_digest=excluded.output_digest, error_code=excluded.error_code,
      error_message=excluded.error_message, metadata_json=excluded.metadata_json, started_at=excluded.started_at,
      finished_at=excluded.finished_at`).run(
      run.agent_run_id, run.workflow_run_id, dagId, nodeId,
      run.workspace_id, run.parent_agent_run_id, run.attempt, run.kind, run.status, run.binding_snapshot.binding_id,
      run.input_digest, run.output_digest, run.error_code, run.error_message, JSON.stringify(run), run.created_at, run.started_at, run.finished_at,
    );
    return true;
  });
  return result === true;
}

export function readPrimaryAgentDag(workspaceId: string, dagId: string): AgentDagRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const value = database.prepare("SELECT state_json FROM relational_agent_dags WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId);
    return value ? parsePublicEnvelope<AgentDagRecord>((value as Record<string, unknown>).state_json, "agent DAG") : null;
  });
}

export function listPrimaryAgentDags(workspaceId: string): AgentDagRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => publicEnvelopes<AgentDagRecord>(
    database.prepare("SELECT state_json FROM relational_agent_dags WHERE workspace_id=? ORDER BY updated_at DESC, dag_id DESC").all(workspaceId),
    "state_json", "agent DAG",
  ));
}

export function listAllPrimaryAgentDags(): AgentDagRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => publicEnvelopes<AgentDagRecord>(
    database.prepare("SELECT state_json FROM relational_agent_dags ORDER BY updated_at DESC, dag_id DESC").all(),
    "state_json", "agent DAG",
  ));
}

function upsertPrimaryAgentDag(database: RelationalDatabase, dag: AgentDagRecord): void {
    database.prepare(`INSERT INTO relational_workflow_runs(workflow_run_id,workspace_id,session_id,status,revision,created_at,updated_at,finished_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(workflow_run_id) DO UPDATE SET workspace_id=excluded.workspace_id, session_id=excluded.session_id,
      status=excluded.status, revision=excluded.revision, updated_at=excluded.updated_at, finished_at=excluded.finished_at, metadata_json=excluded.metadata_json`).run(
      dag.dag_id, dag.workspace_id, dag.session_id, dag.status, Math.max(1, dag.revision), dag.created_at, dag.updated_at,
      ["completed", "failed", "cancelled", "rejected"].includes(dag.status) ? dag.updated_at : null, JSON.stringify({ dag_id: dag.dag_id }),
    );
    database.prepare(`INSERT INTO relational_agent_dags(dag_id,workflow_run_id,workspace_id,status,revision,state_json,created_at,updated_at,finished_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(dag_id) DO UPDATE SET workflow_run_id=excluded.workflow_run_id, workspace_id=excluded.workspace_id,
      status=excluded.status, revision=excluded.revision, state_json=excluded.state_json, updated_at=excluded.updated_at, finished_at=excluded.finished_at`).run(
      dag.dag_id, dag.dag_id, dag.workspace_id, dag.status, Math.max(1, dag.revision), JSON.stringify(dag), dag.created_at, dag.updated_at,
      ["completed", "failed", "cancelled", "rejected"].includes(dag.status) ? dag.updated_at : null,
    );
    database.prepare(`UPDATE relational_agent_dag_nodes
      SET ordinal=?, status=?, input_json=?, updated_at=?
      WHERE dag_id=? AND node_id=? AND json_extract(input_json,'$.internal_run_event_anchor')=1`).run(
      dag.nodes.length, dag.status, JSON.stringify({ internal_run_event_anchor: true, dag_id: dag.dag_id }), dag.updated_at, dag.dag_id, dag.dag_id,
    );
    for (const [ordinal, node] of dag.nodes.entries()) {
      database.prepare(`INSERT INTO relational_agent_dag_nodes(dag_id,node_id,ordinal,status,agent_binding_snapshot_id,input_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dag_id,node_id) DO UPDATE SET ordinal=excluded.ordinal,status=excluded.status,
        agent_binding_snapshot_id=excluded.agent_binding_snapshot_id,input_json=excluded.input_json,updated_at=excluded.updated_at`).run(
        dag.dag_id, node.node_id, ordinal, node.status, node.binding_snapshot.binding_id, JSON.stringify(node), dag.created_at, dag.updated_at,
      );
    }
    for (const edge of dag.edges) {
      database.prepare(`INSERT INTO relational_agent_dag_edges(dag_id,from_node_id,to_node_id,edge_kind,join_policy,condition_json,created_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(dag_id,from_node_id,to_node_id,edge_kind) DO UPDATE SET join_policy=excluded.join_policy,condition_json=excluded.condition_json`).run(
        dag.dag_id, edge.from_node_id, edge.to_node_id, edge.edge_id, edge.label || null, edge.condition ? JSON.stringify(edge.condition) : null, dag.created_at,
      );
    }
}

function upsertPrimaryAgentTask(database: RelationalDatabase, task: AgentTaskRecord): boolean {
  if (!database.prepare("SELECT 1 FROM relational_agent_dag_nodes WHERE dag_id=? AND node_id=?").get(task.dag_id, task.node_id)) return false;
  database.prepare(`INSERT INTO relational_agent_tasks(task_id,workspace_id,dag_id,dag_run_id,node_id,parent_task_id,depth,status,title,objective,assigned_agent_run_id,idempotency_key,record_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET dag_run_id=excluded.dag_run_id,status=excluded.status,title=excluded.title,
    objective=excluded.objective,assigned_agent_run_id=excluded.assigned_agent_run_id,record_json=excluded.record_json,updated_at=excluded.updated_at`).run(
    task.task_id, task.workspace_id, task.dag_id, task.dag_run_id, task.node_id, task.parent_task_id, task.depth, task.status, task.title,
    task.objective, task.assigned_agent_run_id, task.idempotency_key, JSON.stringify(task), task.created_at, task.updated_at,
  );
  return true;
}

export function writePrimaryAgentDag(dag: AgentDagRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    upsertPrimaryAgentDag(database, dag);
    return true;
  }));
  return result === true;
}

export function writePrimaryAgentDagAndTask(dag: AgentDagRecord, task: AgentTaskRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    upsertPrimaryAgentDag(database, dag);
    if (!upsertPrimaryAgentTask(database, task)) throw new Error("WORKFLOW_RUNTIME_AGENT_TASK_TOPOLOGY_INCOMPLETE");
    return true;
  }));
  return result === true;
}

export function readPrimaryAgentTask(workspaceId: string, taskId: string): AgentTaskRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const value = database.prepare("SELECT record_json FROM relational_agent_tasks WHERE workspace_id=? AND task_id=?").get(workspaceId, taskId);
    return value ? parseEnvelope<AgentTaskRecord>((value as Record<string, unknown>).record_json, "agent task") : null;
  });
}

export function listPrimaryAgentTasks(workspaceId: string, dagId?: string): AgentTaskRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const statement = dagId ? database.prepare("SELECT record_json FROM relational_agent_tasks WHERE workspace_id=? AND dag_id=? ORDER BY updated_at ASC, task_id ASC") : database.prepare("SELECT record_json FROM relational_agent_tasks WHERE workspace_id=? ORDER BY updated_at ASC, task_id ASC");
    return (dagId ? statement.all(workspaceId, dagId) : statement.all(workspaceId)).map((value) => parseEnvelope<AgentTaskRecord>((value as Record<string, unknown>).record_json, "agent task"));
  });
}

export function writePrimaryAgentTask(task: AgentTaskRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => {
    // A task is initially staged just before its node is added to a DAG. The
    // DAG write persists both atomically enough for the durable model; defer
    // this relational projection until that node exists rather than bypassing
    // the FK with a made-up node.
    return upsertPrimaryAgentTask(database, task);
  });
  return result === true;
}

export function writePrimaryAgentMessage(message: AgentMessageEnvelope): AgentMessageEnvelope | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    const duplicate = database.prepare("SELECT message_id FROM relational_agent_messages WHERE workspace_id=? AND idempotency_key=?").get(message.workspace_id, message.idempotency_key);
    if (duplicate) return { ...message, message_id: String((duplicate as Record<string, unknown>).message_id) };
    database.prepare(`INSERT INTO relational_agent_messages(message_id,workspace_id,dag_id,dag_run_id,task_id,message_type,from_agent_run_id,to_agent_run_id,correlation_id,causation_id,idempotency_key,payload_json,artifact_refs_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(message.message_id, message.workspace_id, message.dag_id, message.dag_run_id, message.task_id,
      message.message_type, message.from_agent_run_id, message.to_agent_run_id, message.correlation_id, message.causation_id, message.idempotency_key,
      JSON.stringify(message.payload), JSON.stringify(message.artifact_refs), message.created_at);
    return message;
  }));
}

export function listPrimaryAgentMessages(workspaceId: string, dagId: string): AgentMessageEnvelope[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.prepare(`SELECT message_id,workspace_id,dag_id,dag_run_id,task_id,message_type,from_agent_run_id,to_agent_run_id,correlation_id,causation_id,idempotency_key,payload_json,artifact_refs_json,created_at
    FROM relational_agent_messages WHERE workspace_id=? AND dag_id=? ORDER BY created_at ASC,message_id ASC`).all(workspaceId, dagId).map((value) => {
      const row = value as Record<string, unknown>;
      return { schema_version: 1, message_id: String(row.message_id), message_type: row.message_type as AgentMessageEnvelope["message_type"], workspace_id: String(row.workspace_id), dag_id: String(row.dag_id), dag_run_id: row.dag_run_id as string | null,
        task_id: String(row.task_id), from_agent_run_id: row.from_agent_run_id as string | null, to_agent_run_id: row.to_agent_run_id as string | null, correlation_id: String(row.correlation_id), causation_id: row.causation_id as string | null,
        idempotency_key: String(row.idempotency_key), payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>, artifact_refs: JSON.parse(String(row.artifact_refs_json)) as AgentMessageEnvelope["artifact_refs"], created_at: String(row.created_at) };
    }));
}

export function readPrimaryAgentDagGate(workspaceId: string, gateId: string): AgentDagGateRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const value = database.prepare("SELECT record_json FROM relational_agent_dag_gate_context WHERE gate_id=? AND task_id IN (SELECT task_id FROM relational_agent_tasks WHERE workspace_id=?)").get(gateId, workspaceId);
    return value ? parseEnvelope<AgentDagGateRecord>((value as Record<string, unknown>).record_json, "agent DAG gate") : null;
  });
}

export function listPrimaryAgentDagGates(workspaceId: string, dagId?: string): AgentDagGateRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const rows = dagId
      ? database.prepare("SELECT c.record_json FROM relational_agent_dag_gate_context c JOIN relational_agent_dag_gates g ON g.gate_id=c.gate_id WHERE g.dag_id=? AND g.gate_id IN (SELECT gate_id FROM relational_agent_dag_gates WHERE dag_id=?) ORDER BY g.requested_at DESC").all(dagId, dagId)
      : database.prepare("SELECT c.record_json FROM relational_agent_dag_gate_context c JOIN relational_agent_dag_gates g ON g.gate_id=c.gate_id WHERE g.dag_id IN (SELECT dag_id FROM relational_agent_dags WHERE workspace_id=?) ORDER BY g.requested_at DESC").all(workspaceId);
    return rows.map((value) => parseEnvelope<AgentDagGateRecord>((value as Record<string, unknown>).record_json, "agent DAG gate"));
  });
}

export function writePrimaryAgentDagGate(gate: AgentDagGateRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    database.prepare(`INSERT INTO relational_agent_dag_gates(gate_id,dag_id,node_id,gate_type,status,decision_json,idempotency_key,requested_at,resolved_at,resolved_by)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(gate_id) DO UPDATE SET status=excluded.status,decision_json=excluded.decision_json,resolved_at=excluded.resolved_at,resolved_by=excluded.resolved_by`).run(
      gate.gate_id, gate.dag_id, gate.node_id, gate.gate_type, gate.status === "submitted" ? "approved" : gate.status, gate.response ? JSON.stringify(gate.response) : null,
      `gate:${gate.gate_id}`, gate.created_at, gate.resolved_at, gate.resolved_by,
    );
    database.prepare(`INSERT INTO relational_agent_dag_gate_context(gate_id,task_id,category,prompt,input_schema_json,auto_resume,record_json)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(gate_id) DO UPDATE SET category=excluded.category,prompt=excluded.prompt,input_schema_json=excluded.input_schema_json,auto_resume=excluded.auto_resume,record_json=excluded.record_json`).run(
      gate.gate_id, gate.task_id, gate.category, gate.prompt, JSON.stringify(gate.input_schema), gate.auto_resume ? 1 : 0, JSON.stringify(gate),
    );
    return true;
  }));
  return result === true;
}

export function listPrimaryAgentResults(taskId: string): AgentResultRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.prepare("SELECT result_id,task_id,agent_run_id,status,summary,output_json,artifact_refs_json,verification_json,error_code,created_at FROM relational_agent_results WHERE task_id=? ORDER BY created_at ASC,result_id ASC").all(taskId).map((value) => {
    const row = value as Record<string, unknown>;
    const output = JSON.parse(String(row.output_json)) as Record<string, unknown>;
    const verification = JSON.parse(String(row.verification_json)) as AgentResultRecord["verification"];
    const protocol = verification.evidence?.dependency_protocol;
    const protocolFields = protocol && typeof protocol === "object" && !Array.isArray(protocol)
      ? protocol as Partial<Pick<AgentResultRecord, "schema_version" | "producer_node_id" | "producer_task_id" | "producer_result_id" | "typed_output" | "evidence_refs" | "state_revision" | "generated_at">>
      : {};
    return { result_id: String(row.result_id), task_id: String(row.task_id), agent_run_id: String(row.agent_run_id), status: String(row.status) as AgentResultRecord["status"], summary: String(row.summary), output, artifact_refs: JSON.parse(String(row.artifact_refs_json)), verification, error_code: (row.error_code as string | null) || null, created_at: String(row.created_at), ...protocolFields } as AgentResultRecord;
  }));
}

export function writePrimaryAgentResult(result: AgentResultRecord): boolean {
  const value = withWorkflowRuntimeRelationalPrimary((database) => {
    const verification = {
      ...result.verification,
      evidence: {
        ...result.verification.evidence,
        dependency_protocol: {
          schema_version: result.schema_version,
          producer_node_id: result.producer_node_id,
          producer_task_id: result.producer_task_id,
          producer_result_id: result.producer_result_id,
          typed_output: result.typed_output,
          evidence_refs: result.evidence_refs,
          state_revision: result.state_revision,
          generated_at: result.generated_at,
        },
      },
    };
    database.prepare(`INSERT INTO relational_agent_results(result_id,task_id,agent_run_id,status,summary,output_json,artifact_refs_json,verification_json,error_code,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,agent_run_id) DO NOTHING`).run(result.result_id, result.task_id, result.agent_run_id, result.status, result.summary, JSON.stringify(result.output), JSON.stringify(result.artifact_refs), JSON.stringify(verification), result.error_code, result.created_at);
    return true;
  });
  return value === true;
}

/** Attach the downstream Reviewer verdict without changing the produced result. */
export function updatePrimaryAgentResultVerification(
  resultId: string,
  verification: AgentResultRecord["verification"],
): boolean | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const changes = database.prepare("UPDATE relational_agent_results SET verification_json=? WHERE result_id=?")
      .run(JSON.stringify(verification), resultId) as { changes?: number | bigint };
    return Number(changes.changes || 0) === 1;
  });
}

/**
 * Runtime records still carry their complete DTO in a JSON envelope while
 * identity, lifecycle, and FK edges live in the relational columns.  The
 * legacy runtime files do not carry a DAG id, so use the same deterministic
 * synthetic topology as the backfill for NodeRun/RuntimeJob compatibility.
 */
function ensureRuntimeTopology(database: RelationalDatabase, input: {
  runId: string;
  nodeRunId: string;
  nodeId?: string | null;
  createdAt: string;
}): { dagId: string; nodeId: string } {
  const dagId = `legacy-runtime:${input.runId}`;
  const nodeId = input.nodeId || input.nodeRunId;
  database.prepare(`INSERT OR IGNORE INTO relational_workflow_runs
    (workflow_run_id, workspace_id, status, revision, created_at, updated_at, metadata_json)
    VALUES (?, 'legacy-runtime', 'legacy', 1, ?, ?, ?)`)
    .run(input.runId, input.createdAt, input.createdAt, JSON.stringify({ legacy_runtime_topology: true }));
  database.prepare(`INSERT OR IGNORE INTO relational_agent_dags
    (dag_id, workflow_run_id, workspace_id, status, revision, state_json, created_at, updated_at)
    VALUES (?, ?, 'legacy-runtime', 'legacy', 1, ?, ?, ?)`)
    .run(dagId, input.runId, JSON.stringify({ legacy_runtime_topology: true, dag_id: dagId }), input.createdAt, input.createdAt);
  const ordinal = Number(asRow(database.prepare("SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM relational_agent_dag_nodes WHERE dag_id=?").get(dagId))?.ordinal || 0);
  database.prepare(`INSERT OR IGNORE INTO relational_agent_dag_nodes
    (dag_id, node_id, ordinal, status, input_json, created_at, updated_at)
    VALUES (?, ?, ?, 'legacy', ?, ?, ?)`)
    .run(dagId, nodeId, ordinal, JSON.stringify({ legacy_runtime_topology: true, node_id: nodeId }), input.createdAt, input.createdAt);
  return { dagId, nodeId };
}

export function readPrimaryNodeRun(runId: string, nodeRunId: string): NodeRunRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare("SELECT metadata_json FROM relational_node_runs WHERE workflow_run_id=? AND node_run_id=?").get(runId, nodeRunId));
    return row ? parsePublicEnvelope<NodeRunRecord>(row.metadata_json, "node run") : null;
  });
}

export function listPrimaryNodeRuns(runId: string): NodeRunRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => publicEnvelopes<NodeRunRecord>(database.prepare(
    "SELECT metadata_json FROM relational_node_runs WHERE workflow_run_id=? ORDER BY node_run_id ASC",
  ).all(runId), "metadata_json", "node run"));
}

export function writePrimaryNodeRuns(runId: string, nodeRuns: readonly NodeRunRecord[]): boolean | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    for (const nodeRun of nodeRuns) {
      const createdAt = nodeRun.started_at || nodeRun.finished_at || "1970-01-01T00:00:00.000Z";
      const topology = ensureRuntimeTopology(database, { runId: nodeRun.run_id || runId, nodeRunId: nodeRun.node_run_id, createdAt });
      database.prepare(`INSERT INTO relational_node_runs
        (node_run_id, workflow_run_id, dag_id, node_id, attempt, status, metadata_json, created_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_run_id) DO UPDATE SET workflow_run_id=excluded.workflow_run_id, dag_id=excluded.dag_id,
          node_id=excluded.node_id, attempt=excluded.attempt, status=excluded.status, metadata_json=excluded.metadata_json,
          started_at=excluded.started_at, finished_at=excluded.finished_at`).run(
        nodeRun.node_run_id, nodeRun.run_id || runId, topology.dagId, topology.nodeId, Math.max(1, nodeRun.attempt || 1),
        nodeRun.status, JSON.stringify(nodeRun), createdAt, nodeRun.started_at ?? null, nodeRun.finished_at ?? null,
      );
      database.prepare("UPDATE relational_agent_dag_nodes SET status=?, updated_at=? WHERE dag_id=? AND node_id=?")
        .run(nodeRun.status, nodeRun.finished_at || nodeRun.started_at || createdAt, topology.dagId, topology.nodeId);
    }
    return true;
  }));
}

export function readPrimaryRuntimeJob(runId: string, jobId: string): RuntimeJobRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare("SELECT payload_json FROM relational_runtime_jobs WHERE workflow_run_id=? AND job_id=?").get(runId, jobId));
    return row ? parsePublicEnvelope<RuntimeJobRecord>(row.payload_json, "runtime job") : null;
  });
}

export function listPrimaryRuntimeJobs(runId: string): RuntimeJobRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => publicEnvelopes<RuntimeJobRecord>(database.prepare(
    "SELECT payload_json FROM relational_runtime_jobs WHERE workflow_run_id=? ORDER BY created_at ASC, dispatch_sequence ASC, job_id ASC",
  ).all(runId), "payload_json", "runtime job"));
}

export function writePrimaryRuntimeJob(record: RuntimeJobRecord): boolean | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    const createdAt = record.created_at || "1970-01-01T00:00:00.000Z";
    const topology = ensureRuntimeTopology(database, { runId: record.run_id, nodeRunId: record.node_run_id, nodeId: record.job.node_id, createdAt });
    const nodeRunExists = database.prepare("SELECT 1 FROM relational_node_runs WHERE node_run_id=?").get(record.node_run_id);
    if (!nodeRunExists) {
      database.prepare(`INSERT INTO relational_node_runs
        (node_run_id, workflow_run_id, dag_id, node_id, attempt, status, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, 'legacy', '{}', ?)`)
        .run(record.node_run_id, record.run_id, topology.dagId, topology.nodeId, Math.max(1, record.attempt || 1), createdAt);
    }
    // Recovery can race with another ready-node queue. Keep the existing job
    // and advance only a newly-created job when its per-node sequence is used.
    const existingByJob = asRow(database.prepare(
      "SELECT dispatch_sequence FROM relational_runtime_jobs WHERE job_id=?",
    ).get(record.job_id));
    let dispatchSequence = Math.max(1, record.dispatch_sequence || 1);
    if (existingByJob) {
      dispatchSequence = Math.max(1, Number(existingByJob.dispatch_sequence) || dispatchSequence);
    } else {
      const conflicting = asRow(database.prepare(
        "SELECT job_id FROM relational_runtime_jobs WHERE workflow_run_id=? AND node_run_id=? AND dispatch_sequence=?",
      ).get(record.run_id, record.node_run_id, dispatchSequence));
      if (conflicting && conflicting.job_id !== record.job_id) {
        dispatchSequence = Number(asRow(database.prepare(
          "SELECT COALESCE(MAX(dispatch_sequence), 0) + 1 AS next_sequence FROM relational_runtime_jobs WHERE workflow_run_id=? AND node_run_id=?",
        ).get(record.run_id, record.node_run_id))?.next_sequence) || dispatchSequence + 1;
      }
    }
    record.dispatch_sequence = dispatchSequence;
    record.job.dispatch_sequence = dispatchSequence;
    database.prepare(`INSERT INTO relational_runtime_jobs
      (job_id, node_run_id, workflow_run_id, dag_id, node_id, dispatch_sequence, status, provider_request_id,
       external_idempotency_key, payload_json, created_at, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET node_run_id=excluded.node_run_id, workflow_run_id=excluded.workflow_run_id,
        dag_id=excluded.dag_id, node_id=excluded.node_id, dispatch_sequence=excluded.dispatch_sequence,
        status=excluded.status, provider_request_id=excluded.provider_request_id,
        external_idempotency_key=excluded.external_idempotency_key, payload_json=excluded.payload_json,
        started_at=excluded.started_at, finished_at=excluded.finished_at`).run(
      record.job_id, record.node_run_id, record.run_id, topology.dagId, topology.nodeId, dispatchSequence,
      record.status, record.last_event_id, record.identity_digest || `legacy:runtime-job:${record.job_id}`, JSON.stringify(record),
      createdAt, record.accepted_at, record.finished_at,
    );
    return true;
  }));
}

export function readPrimaryRuntimeWorker(workerId: string): RuntimeWorkerRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare("SELECT metadata_json FROM relational_runtime_workers WHERE worker_id=?").get(workerId));
    return row ? parsePublicEnvelope<RuntimeWorkerRecord>(row.metadata_json, "runtime worker") : null;
  });
}

export function listPrimaryRuntimeWorkers(): RuntimeWorkerRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => publicEnvelopes<RuntimeWorkerRecord>(database.prepare(
    "SELECT metadata_json FROM relational_runtime_workers ORDER BY COALESCE(last_heartbeat_at, updated_at) DESC, worker_id ASC",
  ).all(), "metadata_json", "runtime worker"));
}

export function writePrimaryRuntimeWorker(record: RuntimeWorkerRecord): boolean | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const at = record.last_heartbeat_at || record.registered_at || record.expected_at || "1970-01-01T00:00:00.000Z";
    database.prepare(`INSERT INTO relational_runtime_workers
      (worker_id, status, capacity, last_heartbeat_at, metadata_json, created_at, updated_at)
      VALUES (?, ?, 0, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET status=excluded.status, last_heartbeat_at=excluded.last_heartbeat_at,
        metadata_json=excluded.metadata_json, updated_at=excluded.updated_at`).run(
      record.worker_id, record.status, at, JSON.stringify(record), at, at,
    );
    return true;
  });
}

export function readPrimaryWorkerEvidence(runId: string, evidenceId: string): WorkerEvidence | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare(`SELECT e.payload_json FROM relational_worker_evidence e
      JOIN relational_runtime_jobs j ON j.job_id=e.job_id
      WHERE j.workflow_run_id=? AND e.evidence_id=?`).get(runId, evidenceId));
    return row ? parseEnvelope<WorkerEvidence>(row.payload_json, "worker evidence") : null;
  });
}

export function listPrimaryWorkerEvidence(runId: string, nodeRunId?: string): WorkerEvidence[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const rows = nodeRunId
      ? database.prepare(`SELECT e.payload_json FROM relational_worker_evidence e JOIN relational_runtime_jobs j ON j.job_id=e.job_id
          WHERE j.workflow_run_id=? AND j.node_run_id=? ORDER BY e.created_at ASC, e.evidence_id ASC`).all(runId, nodeRunId)
      : database.prepare(`SELECT e.payload_json FROM relational_worker_evidence e JOIN relational_runtime_jobs j ON j.job_id=e.job_id
          WHERE j.workflow_run_id=? ORDER BY e.created_at ASC, e.evidence_id ASC`).all(runId);
    return rows.map((value) => parseEnvelope<WorkerEvidence>((value as Record<string, unknown>).payload_json, "worker evidence"));
  });
}

export function writePrimaryWorkerEvidence(record: WorkerEvidence): WorkerEvidence | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    const existing = asRow(database.prepare("SELECT payload_json FROM relational_worker_evidence WHERE evidence_id=?").get(record.evidence_id));
    if (existing) return parseEnvelope<WorkerEvidence>(existing.payload_json, "worker evidence");
    const createdAt = record.created_at || "1970-01-01T00:00:00.000Z";
    const topology = ensureRuntimeTopology(database, { runId: record.run_id, nodeRunId: record.node_run_id, createdAt });
    const jobExists = database.prepare("SELECT 1 FROM relational_runtime_jobs WHERE job_id=?").get(record.job_id);
    if (!jobExists) {
      database.prepare(`INSERT INTO relational_node_runs
        (node_run_id, workflow_run_id, dag_id, node_id, attempt, status, metadata_json, created_at)
        VALUES (?, ?, ?, ?, 1, 'legacy', '{}', ?)
        ON CONFLICT(node_run_id) DO NOTHING`).run(record.node_run_id, record.run_id, topology.dagId, topology.nodeId, createdAt);
      database.prepare(`INSERT INTO relational_runtime_jobs
        (job_id, node_run_id, workflow_run_id, dag_id, node_id, dispatch_sequence, status, external_idempotency_key, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, 1, 'legacy', ?, '{}', ?)`).run(record.job_id, record.node_run_id, record.run_id, topology.dagId, topology.nodeId, `legacy:runtime-job:${record.job_id}`, createdAt);
    }
    const idempotencyKey = record.source?.native_event_id || `legacy:evidence:${record.evidence_id}`;
    const duplicate = asRow(database.prepare("SELECT payload_json FROM relational_worker_evidence WHERE job_id=? AND idempotency_key=?").get(record.job_id, idempotencyKey));
    if (duplicate) return parseEnvelope<WorkerEvidence>(duplicate.payload_json, "worker evidence");
    database.prepare(`INSERT INTO relational_worker_evidence
      (evidence_id, job_id, agent_run_id, kind, digest, payload_json, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`)
      .run(record.evidence_id, record.job_id, null, record.kind, JSON.stringify(record), idempotencyKey, createdAt);
    return record;
  }));
}

export function readPrimaryWorkerLease(runId: string, leaseId: string): WorkerLeaseRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare("SELECT record_json FROM relational_worker_lease_records WHERE run_id=? AND lease_id=?").get(runId, leaseId));
    return row ? parseEnvelope<WorkerLeaseRecord>(row.record_json, "worker lease") : null;
  });
}

export function listPrimaryWorkerLeases(runId?: string): WorkerLeaseRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const rows = runId
      ? database.prepare("SELECT record_json FROM relational_worker_lease_records WHERE run_id=? ORDER BY acquired_at ASC, lease_id ASC").all(runId)
      : database.prepare("SELECT record_json FROM relational_worker_lease_records ORDER BY acquired_at ASC, lease_id ASC").all();
    return rows.map((value) => parseEnvelope<WorkerLeaseRecord>((value as Record<string, unknown>).record_json, "worker lease"));
  });
}

export function writePrimaryWorkerLease(record: WorkerLeaseRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_worker_lease_records(
      lease_id,job_id,worker_id,run_id,node_run_id,target_kind,status,container_id,acquired_at,last_heartbeat_at,expires_at,released_at,
      release_reason,last_error,execution_ref_json,cleanup_json,metadata_json,record_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(lease_id) DO UPDATE SET job_id=excluded.job_id,worker_id=excluded.worker_id,run_id=excluded.run_id,node_run_id=excluded.node_run_id,
      target_kind=excluded.target_kind,status=excluded.status,container_id=excluded.container_id,acquired_at=excluded.acquired_at,
      last_heartbeat_at=excluded.last_heartbeat_at,expires_at=excluded.expires_at,released_at=excluded.released_at,release_reason=excluded.release_reason,
      last_error=excluded.last_error,execution_ref_json=excluded.execution_ref_json,cleanup_json=excluded.cleanup_json,metadata_json=excluded.metadata_json,
      record_json=excluded.record_json`).run(
      record.lease_id, record.job_id, record.worker_id, record.run_id, record.node_run_id, record.target_kind, record.status, record.container_id,
      record.acquired_at, record.last_heartbeat_at, record.expires_at, record.released_at, record.release_reason, record.last_error,
      record.execution_ref === null ? null : JSON.stringify(record.execution_ref), record.cleanup == null ? null : JSON.stringify(record.cleanup),
      JSON.stringify(record.metadata), JSON.stringify(record),
    );
    return true;
  });
  return result === true;
}

export function readPrimaryRuntimeEventCursor(jobId: string): RuntimeEventCursorRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare("SELECT record_json FROM relational_runtime_event_cursor_records WHERE job_id=?").get(jobId));
    return row ? parseEnvelope<RuntimeEventCursorRecord>(row.record_json, "runtime event cursor") : null;
  });
}

export function listPrimaryRuntimeEventCursors(runId?: string): RuntimeEventCursorRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const rows = runId
      ? database.prepare("SELECT record_json FROM relational_runtime_event_cursor_records WHERE run_id=? ORDER BY updated_at ASC, job_id ASC").all(runId)
      : database.prepare("SELECT record_json FROM relational_runtime_event_cursor_records ORDER BY updated_at ASC, job_id ASC").all();
    return rows.map((value) => parseEnvelope<RuntimeEventCursorRecord>((value as Record<string, unknown>).record_json, "runtime event cursor"));
  });
}

export function writePrimaryRuntimeEventCursor(record: RuntimeEventCursorRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => {
    const existingRow = asRow(database.prepare("SELECT record_json FROM relational_runtime_event_cursor_records WHERE job_id=?").get(record.job_id));
    if (existingRow) {
      const existing = parseEnvelope<RuntimeEventCursorRecord>(existingRow.record_json, "runtime event cursor");
      if (existing.run_id !== record.run_id || existing.node_run_id !== record.node_run_id) {
        throw Object.assign(new Error("Runtime event cursor identity conflicts with the existing job cursor."), { code: "runtime_cursor_identity_conflict" });
      }
      // A late process-restart writer must not move a cursor backwards or
      // erase a terminal/idempotency fact committed by the current owner.
      record = {
        ...record,
        last_sequence: Math.max(existing.last_sequence, record.last_sequence),
        terminal_event_id: existing.terminal_event_id || record.terminal_event_id,
        applied_idempotency_keys: [...new Set([...existing.applied_idempotency_keys, ...record.applied_idempotency_keys])].slice(-256),
        ignored_event_count: Math.max(existing.ignored_event_count, record.ignored_event_count),
        updated_at: existing.updated_at.localeCompare(record.updated_at) > 0 ? existing.updated_at : record.updated_at,
      };
    }
    database.prepare(`INSERT INTO relational_runtime_event_cursor_records(
      job_id,run_id,node_run_id,last_sequence,terminal_event_id,applied_idempotency_keys_json,ignored_event_count,updated_at,record_json
    ) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(job_id) DO UPDATE SET run_id=excluded.run_id,node_run_id=excluded.node_run_id,last_sequence=excluded.last_sequence,
      terminal_event_id=excluded.terminal_event_id,applied_idempotency_keys_json=excluded.applied_idempotency_keys_json,
      ignored_event_count=excluded.ignored_event_count,updated_at=excluded.updated_at,record_json=excluded.record_json`).run(
      record.job_id, record.run_id, record.node_run_id, record.last_sequence, record.terminal_event_id, JSON.stringify(record.applied_idempotency_keys),
      record.ignored_event_count, record.updated_at, JSON.stringify(record),
    );
    return true;
  });
  return result === true;
}

export function readPrimaryRuntimeHumanGate(runId: string, gateId: string): RuntimeHumanGateRecord | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    const row = asRow(database.prepare("SELECT record_json FROM relational_runtime_human_gate_records WHERE run_id=? AND gate_id=?").get(runId, gateId));
    return row ? parseEnvelope<RuntimeHumanGateRecord>(row.record_json, "runtime human gate") : null;
  });
}

export function listPrimaryRuntimeHumanGates(runId: string): RuntimeHumanGateRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.prepare("SELECT record_json FROM relational_runtime_human_gate_records WHERE run_id=? ORDER BY requested_at ASC, gate_id ASC").all(runId)
    .map((value) => parseEnvelope<RuntimeHumanGateRecord>((value as Record<string, unknown>).record_json, "runtime human gate")));
}

export function writePrimaryRuntimeHumanGate(record: RuntimeHumanGateRecord): boolean {
  const result = withWorkflowRuntimeRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_runtime_human_gate_records(
      gate_id,kind,lifecycle_status,transport,run_id,node_run_id,job_id,worker_id,summary,input_schema_json,request_payload_json,
      response_payload_json,requested_at,suspended_at,resolved_at,control_id,last_error,record_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(gate_id) DO UPDATE SET kind=excluded.kind,lifecycle_status=excluded.lifecycle_status,transport=excluded.transport,
      run_id=excluded.run_id,node_run_id=excluded.node_run_id,job_id=excluded.job_id,worker_id=excluded.worker_id,summary=excluded.summary,
      input_schema_json=excluded.input_schema_json,request_payload_json=excluded.request_payload_json,response_payload_json=excluded.response_payload_json,
      requested_at=excluded.requested_at,suspended_at=excluded.suspended_at,resolved_at=excluded.resolved_at,control_id=excluded.control_id,
      last_error=excluded.last_error,record_json=excluded.record_json`).run(
      record.gate_id, record.kind, record.status, record.transport, record.run_id, record.node_run_id, record.job_id, record.worker_id, record.summary,
      record.input_schema === null ? null : JSON.stringify(record.input_schema), record.request_payload === null ? null : JSON.stringify(record.request_payload),
      record.response_payload === null ? null : JSON.stringify(record.response_payload), record.requested_at, record.suspended_at, record.resolved_at,
      record.control_id, record.last_error, JSON.stringify(record),
    );
    return true;
  });
  return result === true;
}

export { asRow, parseEnvelope };

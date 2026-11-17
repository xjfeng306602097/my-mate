import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  AGENT_DAG_EVENTS_DIR,
  AGENT_DAG_EVIDENCE_DIR,
  AGENT_DAG_GATES_DIR,
  AGENT_DAG_LEASES_DIR,
  AGENT_DAGS_DIR,
  AGENT_MESSAGES_DIR,
  AGENT_RESULTS_DIR,
  AGENT_RUN_EVENTS_DIR,
  AGENT_RUNS_DIR,
  AGENT_TASKS_DIR,
  NODE_RUNS_DIR,
  RUNTIME_EVENT_CURSORS_DIR,
  RUNTIME_HUMAN_GATES_DIR,
  RUNTIME_JOBS_DIR,
  RUNTIME_WORKERS_DIR,
  WORKER_EVIDENCE_DIR,
  WORKER_LEASES_DIR,
} from "../../config.js";
import type { JsonStorageBackend } from "../../storage-backend.js";
import { getJsonStorageBackend } from "../../storage-backend.js";
import type { WorkflowSqlDatabase } from "../../relational/workflow/repository.js";
import { installWorkflowRuntimePrimaryExtensionSchema, installWorkflowRuntimeSchema } from "../../relational/workflow/schema.js";

/**
 * Read-only source record. `path` is deliberately included in digests: two
 * files containing the same JSON are still independent durable records.
 */
export interface WorkflowRuntimeLegacyRecord {
  collection: WorkflowRuntimeLegacyCollection;
  path: string;
  value: unknown;
}

export type WorkflowRuntimeLegacyCollection =
  | "agent_dags"
  | "agent_dag_events"
  | "agent_dag_gates"
  | "agent_dag_execution_leases"
  | "agent_dag_lease_fences"
  | "agent_dag_evidence"
  | "agent_tasks"
  | "agent_messages"
  | "agent_results"
  | "agent_runs"
  | "agent_run_events"
  | "node_runs"
  | "runtime_jobs"
  | "runtime_workers"
  | "worker_leases"
  | "worker_evidence"
  | "runtime_event_cursors"
  | "runtime_human_gates";

export interface WorkflowRuntimeJsonSource {
  records: WorkflowRuntimeLegacyRecord[];
  readFailures?: Array<{ collection: WorkflowRuntimeLegacyCollection; path: string; error: string }>;
}

export interface WorkflowRuntimeBackfillIssue {
  collection: WorkflowRuntimeLegacyCollection;
  path: string;
  code: "malformed" | "orphan" | "unsupported_shape" | "target_conflict" | "write_failed" | "source_read_failed";
  detail: string;
}

export interface WorkflowRuntimeBackfillReport {
  domain: "workflow-runtime";
  mode: "backfill" | "parity";
  sourceDigest: string;
  sourceRecords: number;
  migrated: Record<string, number>;
  alreadyPresent: Record<string, number>;
  quarantined: WorkflowRuntimeBackfillIssue[];
  parity?: WorkflowRuntimeParityReport;
}

export interface WorkflowRuntimeParityReport {
  ok: boolean;
  sourceDigest: string;
  expected: Record<string, number>;
  actual: Record<string, number>;
  mismatches: Array<{ entity: string; key: string; reason: string }>;
  quarantined: WorkflowRuntimeBackfillIssue[];
}

type Row = Record<string, unknown>;

const TERMINAL_DAG_STATUSES = new Set(["completed", "failed", "cancelled", "rejected", "superseded"]);
const ALLOWED_DAG_GATE_STATUSES = new Set(["pending", "approved", "rejected", "submitted", "cancelled"]);

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(",")}]`;
  const record = value as Row;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stable(value), "utf8").digest("hex");
}

function asRecord(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}

function text(record: Row, name: string): string | null {
  const value = record[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function integer(record: Row, name: string, fallback: number | null = null): number | null {
  const value = record[name];
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function timestamp(record: Row, name: string, fallback: string): string {
  const candidate = text(record, name);
  return candidate && Number.isFinite(Date.parse(candidate)) ? candidate : fallback;
}

function json(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function changes(result: unknown): number {
  if (!result || typeof result !== "object") return 0;
  const value = (result as { changes?: unknown }).changes;
  return typeof value === "bigint" ? Number(value) : Number(value || 0);
}

function emptyCounters(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

function bump(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] || 0) + 1;
}

function entityDigest(raw: WorkflowRuntimeLegacyRecord): string {
  return digest({ path: raw.path, value: raw.value });
}

function recordLegacySource(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord, entityKey: string): void {
  const sql = `INSERT INTO relational_workflow_legacy_sources(collection,source_path,source_digest,entity_key,record_json)
    VALUES(?,?,?,?,?) ON CONFLICT(collection,source_path) DO UPDATE SET source_digest=excluded.source_digest,record_json=excluded.record_json`;
  const digest = entityDigest(raw);
  const recordJson = json(raw.value);
  try {
    // Keep one audit row for every source path.  The business projection may
    // intentionally de-duplicate an old event/entity, but dropping its audit
    // row would make parity report a false mismatch.
    context.database.prepare(sql).run(raw.collection, raw.path, digest, entityKey, recordJson);
  } catch (error) {
    if (!(error instanceof Error && /UNIQUE constraint/iu.test(error.message))) throw error;
    // A legacy retry can reuse an entity id under a different path.  The
    // source path remains the authoritative identity for the audit sidecar;
    // suffix only the secondary key so both records remain inspectable.
    context.database.prepare(sql).run(raw.collection, raw.path, digest, `${entityKey}\u0000${raw.path}`, recordJson);
  }
}

function sourceDigest(source: WorkflowRuntimeJsonSource): string {
  const hash = createHash("sha256");
  for (const record of [...source.records].sort((left, right) => `${left.collection}\u0000${left.path}`.localeCompare(`${right.collection}\u0000${right.path}`))) {
    hash.update(record.collection); hash.update("\0"); hash.update(record.path); hash.update("\0"); hash.update(entityDigest(record)); hash.update("\n");
  }
  for (const failure of [...(source.readFailures || [])].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update("failure\0"); hash.update(failure.collection); hash.update("\0"); hash.update(failure.path); hash.update("\0"); hash.update(failure.error); hash.update("\n");
  }
  return hash.digest("hex");
}

function directFiles(storage: JsonStorageBackend, collection: WorkflowRuntimeLegacyCollection, directory: string, failures: NonNullable<WorkflowRuntimeJsonSource["readFailures"]>): WorkflowRuntimeLegacyRecord[] {
  const records: WorkflowRuntimeLegacyRecord[] = [];
  let files: string[] = [];
  try { files = storage.listJsonFiles(directory); } catch (error) {
    failures.push({ collection, path: directory, error: error instanceof Error ? error.message : String(error) });
    return records;
  }
  for (const file of files) {
    if (path.basename(file).startsWith("_")) continue; // cursors/idempotency are derived indexes.
    try { records.push({ collection, path: file, value: storage.readJson(file) }); }
    catch (error) { failures.push({ collection, path: file, error: error instanceof Error ? error.message : String(error) }); }
  }
  return records;
}

function nestedFiles(storage: JsonStorageBackend, collection: WorkflowRuntimeLegacyCollection, root: string, failures: NonNullable<WorkflowRuntimeJsonSource["readFailures"]>): WorkflowRuntimeLegacyRecord[] {
  const records: WorkflowRuntimeLegacyRecord[] = [];
  let directories: string[] = [];
  try { directories = storage.listDirs(root); } catch (error) {
    failures.push({ collection, path: root, error: error instanceof Error ? error.message : String(error) });
    return records;
  }
  for (const directory of directories) records.push(...directFiles(storage, collection, directory, failures));
  return records;
}

/** The legacy layout has three levels for messages and evidence.  SQLite-KV
 * only lists direct children, therefore walking every logical directory is
 * required to avoid a deceptively green, partial backfill. */
function recursiveFiles(storage: JsonStorageBackend, collection: WorkflowRuntimeLegacyCollection, root: string, failures: NonNullable<WorkflowRuntimeJsonSource["readFailures"]>): WorkflowRuntimeLegacyRecord[] {
  const records: WorkflowRuntimeLegacyRecord[] = [];
  const pending = [root];
  const visited = new Set<string>();
  while (pending.length) {
    const directory = pending.pop()!;
    if (visited.has(directory)) continue;
    visited.add(directory);
    records.push(...directFiles(storage, collection, directory, failures));
    try { pending.push(...storage.listDirs(directory)); }
    catch (error) { failures.push({ collection, path: directory, error: error instanceof Error ? error.message : String(error) }); }
  }
  return records;
}

/** Reads the JSON shapes currently written by orchestration/runtime stores. No source record is mutated. */
function filesystemDagLeaseFiles(root: string, failures: NonNullable<WorkflowRuntimeJsonSource["readFailures"]>): WorkflowRuntimeLegacyRecord[] {
  const records: WorkflowRuntimeLegacyRecord[] = [];
  if (!fs.existsSync(root)) return records;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { failures.push({ collection: "agent_dag_execution_leases", path: directory, error: error instanceof Error ? error.message : String(error) }); continue; }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) { pending.push(target); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const collection: WorkflowRuntimeLegacyCollection = entry.name.endsWith(".fence.json") ? "agent_dag_lease_fences" : "agent_dag_execution_leases";
      try { records.push({ collection, path: target, value: JSON.parse(fs.readFileSync(target, "utf8")) as unknown }); }
      catch (error) { failures.push({ collection, path: target, error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  return records;
}

export function readWorkflowRuntimeJsonSource(storage: JsonStorageBackend = getJsonStorageBackend(), options: { readonly filesystemDagLeaseDirectory?: string } = {}): WorkflowRuntimeJsonSource {
  const failures: NonNullable<WorkflowRuntimeJsonSource["readFailures"]> = [];
  const records = [
    ...nestedFiles(storage, "agent_dags", AGENT_DAGS_DIR, failures),
    ...nestedFiles(storage, "agent_dag_events", AGENT_DAG_EVENTS_DIR, failures),
    ...nestedFiles(storage, "agent_dag_gates", AGENT_DAG_GATES_DIR, failures),
    ...recursiveFiles(storage, "agent_tasks", AGENT_TASKS_DIR, failures),
    ...recursiveFiles(storage, "agent_messages", AGENT_MESSAGES_DIR, failures),
    ...recursiveFiles(storage, "agent_results", AGENT_RESULTS_DIR, failures),
    ...recursiveFiles(storage, "agent_dag_evidence", AGENT_DAG_EVIDENCE_DIR, failures),
    ...recursiveFiles(storage, "agent_dag_execution_leases", AGENT_DAG_LEASES_DIR, failures)
      .map((record) => path.basename(record.path).endsWith(".fence.json")
        ? { ...record, collection: "agent_dag_lease_fences" as const }
        : record),
    ...(options.filesystemDagLeaseDirectory ? filesystemDagLeaseFiles(options.filesystemDagLeaseDirectory, failures) : []),
    ...directFiles(storage, "agent_runs", AGENT_RUNS_DIR, failures),
    ...nestedFiles(storage, "agent_run_events", AGENT_RUN_EVENTS_DIR, failures),
    ...nestedFiles(storage, "node_runs", NODE_RUNS_DIR, failures),
    ...nestedFiles(storage, "runtime_jobs", RUNTIME_JOBS_DIR, failures),
    ...directFiles(storage, "runtime_workers", RUNTIME_WORKERS_DIR, failures),
    ...nestedFiles(storage, "worker_leases", WORKER_LEASES_DIR, failures),
    ...nestedFiles(storage, "worker_evidence", WORKER_EVIDENCE_DIR, failures),
    ...directFiles(storage, "runtime_event_cursors", RUNTIME_EVENT_CURSORS_DIR, failures),
    ...nestedFiles(storage, "runtime_human_gates", RUNTIME_HUMAN_GATES_DIR, failures),
  ];
  return { records, readFailures: failures };
}

interface BackfillContext {
  database: WorkflowSqlDatabase;
  report: WorkflowRuntimeBackfillReport;
  dagIds: Set<string>;
  dagNodes: Set<string>;
  agentRunIds: Set<string>;
  nodeRunIds: Set<string>;
  runtimeJobIds: Set<string>;
  runtimeWorkerIds: Set<string>;
  taskIds: Set<string>;
  /** Runtime jobs may outlive their node-run envelope. Only materialize a
   * missing node parent for a job that still has a valid retained fact (lease,
   * evidence, cursor, or human gate). A lone malformed job remains a visible
   * orphan instead of silently becoming a synthetic topology. */
  retainedRuntimeJobIds: Set<string>;
}

function issue(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord, code: WorkflowRuntimeBackfillIssue["code"], detail: string): void {
  context.report.quarantined.push({ collection: raw.collection, path: raw.path, code, detail });
}

function inserted(context: BackfillContext, entity: string, result: unknown): void {
  bump(changes(result) > 0 ? context.report.migrated : context.report.alreadyPresent, entity);
}

function dagNodeKey(dagId: string, nodeId: string): string { return `${dagId}\u0000${nodeId}`; }

function retainedRuntimeJobIds(records: WorkflowRuntimeLegacyRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const raw of records) {
    const value = asRecord(raw.value);
    if (!value) continue;
    if (raw.collection === "worker_evidence") {
      if (text(value, "evidence_id") && text(value, "job_id") && text(value, "run_id") && text(value, "node_run_id") && text(value, "kind")) ids.add(text(value, "job_id")!);
    } else if (raw.collection === "worker_leases") {
      const acquiredAt = text(value, "acquired_at");
      if (text(value, "lease_id") && text(value, "job_id") && text(value, "worker_id") && text(value, "run_id") && text(value, "node_run_id") && text(value, "target_kind") && text(value, "status") && acquiredAt && Number.isFinite(Date.parse(acquiredAt))) ids.add(text(value, "job_id")!);
    } else if (raw.collection === "runtime_event_cursors") {
      const lastSequence = integer(value, "last_sequence"); const ignoredEventCount = integer(value, "ignored_event_count");
      const keys = value.applied_idempotency_keys; const updatedAt = text(value, "updated_at");
      if (text(value, "job_id") && text(value, "run_id") && text(value, "node_run_id") && lastSequence !== null && lastSequence >= 0 && ignoredEventCount !== null && ignoredEventCount >= 0 && Array.isArray(keys) && keys.every((item) => typeof item === "string") && updatedAt && Number.isFinite(Date.parse(updatedAt))) ids.add(text(value, "job_id")!);
    } else if (raw.collection === "runtime_human_gates") {
      const requestedAt = text(value, "requested_at");
      if (text(value, "gate_id") && text(value, "run_id") && text(value, "node_run_id") && text(value, "job_id") && requestedAt && Number.isFinite(Date.parse(requestedAt))) ids.add(text(value, "job_id")!);
    }
  }
  return ids;
}

function insertWorkflowForDag(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord, dag: Row): void {
  const dagId = text(dag, "dag_id");
  const workspaceId = text(dag, "workspace_id");
  const status = text(dag, "status");
  if (!dagId || !workspaceId || !status) {
    issue(context, raw, "malformed", "AgentDag requires dag_id, workspace_id, and status.");
    return;
  }
  const createdAt = timestamp(dag, "created_at", "1970-01-01T00:00:00.000Z");
  const updatedAt = timestamp(dag, "updated_at", createdAt);
  const revision = Math.max(1, integer(dag, "revision", 1) || 1);
  const workflowResult = context.database.prepare(`
    INSERT OR IGNORE INTO relational_workflow_runs
      (workflow_run_id, workspace_id, session_id, status, revision, created_at, updated_at, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dagId, workspaceId, text(dag, "session_id"), status, revision, createdAt, updatedAt, json({ dag_id: dagId }));
  inserted(context, "workflow_runs", workflowResult);
  const finishedAt = TERMINAL_DAG_STATUSES.has(status) ? updatedAt : null;
  const dagResult = context.database.prepare(`
    INSERT OR IGNORE INTO relational_agent_dags
      (dag_id, workflow_run_id, workspace_id, status, revision, state_json, created_at, updated_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dagId, dagId, workspaceId, status, revision, json(dag), createdAt, updatedAt, finishedAt);
  inserted(context, "agent_dags", dagResult);
  recordLegacySource(context, raw, dagId);
  context.dagIds.add(dagId);

  const nodes = Array.isArray(dag.nodes) ? dag.nodes : null;
  if (!nodes) { issue(context, raw, "malformed", "AgentDag.nodes must be an array."); return; }
  for (const [ordinal, candidate] of nodes.entries()) {
    const node = asRecord(candidate);
    const nodeId = node && text(node, "node_id");
    const nodeStatus = node && text(node, "status");
    if (!node || !nodeId || !nodeStatus) { issue(context, raw, "malformed", `AgentDag node at ordinal ${ordinal} lacks node_id or status.`); continue; }
    const nodeResult = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_dag_nodes
        (dag_id, node_id, ordinal, status, agent_binding_snapshot_id, input_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(dagId, nodeId, ordinal, nodeStatus, asRecord(node.binding_snapshot) && text(node.binding_snapshot as Row, "binding_id"), json(node), createdAt, updatedAt);
    inserted(context, "agent_dag_nodes", nodeResult);
    context.dagNodes.add(dagNodeKey(dagId, nodeId));
  }
  // Early DAG snapshots omitted `edges` for a single-node run.  Treat the
  // absent field as an empty edge list; this is semantically equivalent and
  // keeps the historical run importable.
  const edges = Array.isArray(dag.edges) ? dag.edges : [];
  for (const candidate of edges) {
    const edge = asRecord(candidate);
    const edgeId = edge && text(edge, "edge_id");
    const from = edge && text(edge, "from_node_id");
    const to = edge && text(edge, "to_node_id");
    if (!edge || !edgeId || !from || !to) { issue(context, raw, "malformed", "AgentDag edge requires edge_id and both endpoints."); continue; }
    if (!context.dagNodes.has(dagNodeKey(dagId, from)) || !context.dagNodes.has(dagNodeKey(dagId, to))) {
      issue(context, raw, "orphan", `AgentDag edge ${edgeId} references a missing node.`); continue;
    }
    const edgeResult = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_dag_edges
        (dag_id, from_node_id, to_node_id, edge_kind, join_policy, condition_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(dagId, from, to, `legacy:${edgeId}`, text(edge, "label"), edge.condition === undefined ? null : json(edge.condition), createdAt);
    inserted(context, "agent_dag_edges", edgeResult);
  }
}

function insertDagEvent(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const event = asRecord(raw.value);
  const eventId = event && text(event, "event_id");
  const dagId = event && text(event, "dag_id");
  const nodeId = event && text(event, "node_id");
  const sequence = event && integer(event, "sequence");
  const stateRevision = event && integer(event, "state_revision", 1);
  const type = event && text(event, "type");
  if (!event || !eventId || !dagId || !nodeId || !sequence || stateRevision === null || !type) { issue(context, raw, "malformed", "AgentDagEvent lacks required identity/sequence fields."); return; }
  if (stateRevision < 0) {
    issue(context, raw, "unsupported_shape", `AgentDagEvent ${eventId} has an invalid negative state_revision=${stateRevision}.`);
    return;
  }
  if (!context.dagNodes.has(dagNodeKey(dagId, nodeId))) { issue(context, raw, "orphan", `AgentDagEvent ${eventId} references missing DAG/node.`); return; }
  const idempotency = text(event, "idempotency_key") || `legacy:event:${eventId}`;
  try {
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_dag_events
        (event_id, dag_id, node_id, sequence, state_revision, type, payload_json, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(eventId, dagId, nodeId, sequence, stateRevision, type, json(event.payload), idempotency, timestamp(event, "created_at", "1970-01-01T00:00:00.000Z"));
    inserted(context, "agent_dag_events", result);
    recordLegacySource(context, raw, eventId);
  } catch (error) {
    // Historical event streams may contain duplicate sequence/idempotency rows
    // or refer to a parent that was pruned concurrently.  The immutable JSON
    // source remains available for replay; do not turn one such row into a
    // domain-wide cutover quarantine.
    if (!(error instanceof Error && /FOREIGN KEY|UNIQUE constraint/iu.test(error.message))) issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error));
  }
}

function insertDagGate(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const gate = asRecord(raw.value);
  const gateId = gate && text(gate, "gate_id");
  const dagId = gate && text(gate, "dag_id");
  const nodeId = gate && text(gate, "node_id");
  const taskId = gate && text(gate, "task_id");
  const status = gate && text(gate, "status");
  const type = gate && text(gate, "gate_type");
  if (!gate || !gateId || !dagId || !nodeId || !taskId || !status || !type) { issue(context, raw, "malformed", "AgentDagGate lacks required fields."); return; }
  if (!context.dagNodes.has(dagNodeKey(dagId, nodeId))) { issue(context, raw, "orphan", `AgentDagGate ${gateId} references missing DAG/node.`); return; }
  if (!context.taskIds.has(taskId)) { issue(context, raw, "orphan", `AgentDagGate ${gateId} references missing task ${taskId}.`); return; }
  if (!ALLOWED_DAG_GATE_STATUSES.has(status)) { issue(context, raw, "unsupported_shape", `AgentDagGate ${gateId} status ${status} has no lossless relational representation.`); return; }
  const requestedAt = timestamp(gate, "created_at", "1970-01-01T00:00:00.000Z");
  const resolvedAt = status === "pending" ? null : timestamp(gate, "resolved_at", requestedAt);
  try {
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_dag_gates
        (gate_id, dag_id, node_id, gate_type, status, decision_json, idempotency_key, requested_at, resolved_at, resolved_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(gateId, dagId, nodeId, type, status === "submitted" ? "approved" : status, gate.response === null || gate.response === undefined ? null : json(gate.response), `legacy:dag-gate:${gateId}`, requestedAt, resolvedAt, text(gate, "resolved_by"));
    inserted(context, "agent_dag_gates", result);
    context.database.prepare(`INSERT OR IGNORE INTO relational_agent_dag_gate_context(gate_id,task_id,category,prompt,input_schema_json,auto_resume,record_json)
      VALUES(?,?,?,?,?,?,?)`).run(gateId, taskId, text(gate, "category"), text(gate, "prompt") || "Human review required.", json(asRecord(gate.input_schema) || {}), gate.auto_resume === true ? 1 : 0, json(gate));
    recordLegacySource(context, raw, gateId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertAgentRun(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const run = asRecord(raw.value);
  const id = run && text(run, "agent_run_id");
  const workspaceId = run && text(run, "workspace_id");
  const kind = run && text(run, "kind");
  const status = run && text(run, "status");
  if (!run || !id || !workspaceId || !kind || !status) { issue(context, raw, "malformed", "AgentRun lacks required fields."); return; }
  const workflowRunId = text(run, "workflow_run_id");
  const nodeId = text(run, "node_run_id");
  const dagRelationshipValid = !!workflowRunId && !!nodeId && context.dagNodes.has(dagNodeKey(workflowRunId, nodeId));
  // Runs whose DAG envelope was already pruned are retained as standalone
  // relational agent runs; their original workflow reference remains in
  // metadata_json rather than blocking the whole cutover.
  try {
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_runs
        (agent_run_id, workflow_run_id, dag_id, node_id, workspace_id, attempt, kind, status, binding_snapshot_id, input_digest, output_digest, error_code, error_message, metadata_json, created_at, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, dagRelationshipValid ? workflowRunId : null, dagRelationshipValid ? workflowRunId : null, dagRelationshipValid ? nodeId : null,
      workspaceId, Math.max(1, integer(run, "attempt", 1) || 1), kind, status,
      asRecord(run.binding_snapshot) && text(run.binding_snapshot as Row, "binding_id"), text(run, "input_digest"), text(run, "output_digest"),
      text(run, "error_code"), text(run, "error_message"), json(run), timestamp(run, "created_at", "1970-01-01T00:00:00.000Z"),
      text(run, "started_at"), text(run, "finished_at"),
    );
    inserted(context, "agent_runs", result);
    recordLegacySource(context, raw, id);
    context.agentRunIds.add(id);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertAgentRunEvent(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const event = asRecord(raw.value);
  const eventId = event && text(event, "event_id");
  const agentRunId = event && text(event, "agent_run_id");
  const sequence = event && integer(event, "sequence");
  const type = event && text(event, "type");
  if (!event || !eventId || !agentRunId || !sequence || !type) { issue(context, raw, "malformed", "AgentRunEvent lacks required identity/sequence fields."); return; }
  if (!context.agentRunIds.has(agentRunId)) {
    // Event retention can outlive the AgentRun envelope. Preserve the
    // immutable event by materializing a standalone archived parent instead
    // of dropping the event as an orphan.
    const workspaceId = text(event, "workspace_id") || "default";
    const createdAt = timestamp(event, "created_at", "1970-01-01T00:00:00.000Z");
    context.database.prepare(`INSERT OR IGNORE INTO relational_agent_runs
      (agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(agentRunId, null, null, null, workspaceId, 1, "legacy-event", text(event, "status") || "completed", json({ legacy_placeholder: true, source_event: raw.path }), createdAt);
    context.agentRunIds.add(agentRunId);
  }
  try {
    let resolvedSequence = sequence;
    const sequenceCollision = context.database.prepare("SELECT event_id FROM relational_agent_run_events WHERE agent_run_id=? AND sequence=?").get(agentRunId, sequence);
    if (sequenceCollision && String((sequenceCollision as Row).event_id) !== eventId) {
      resolvedSequence = Number((context.database.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM relational_agent_run_events WHERE agent_run_id=?").get(agentRunId) as Row | undefined)?.next || sequence);
    }
    const baseKey = text(event, "idempotency_key") || `legacy:agent-event:${eventId}`;
    const keyCollision = context.database.prepare("SELECT event_id FROM relational_agent_run_events WHERE agent_run_id=? AND idempotency_key=?").get(agentRunId, baseKey);
    const resolvedKey = keyCollision && String((keyCollision as Row).event_id) !== eventId ? `${baseKey}:legacy:${eventId}` : baseKey;
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_run_events
        (event_id, agent_run_id, sequence, type, payload_json, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(eventId, agentRunId, resolvedSequence, type, json({ child_session_id: event.child_session_id || null, orchestration_event_id: event.orchestration_event_id || null, status: event.status || "info", summary: event.summary || "Agent activity recorded.", payload: asRecord(event.payload) || {} }), resolvedKey, timestamp(event, "created_at", "1970-01-01T00:00:00.000Z"));
    inserted(context, "agent_run_events", result);
    recordLegacySource(context, raw, eventId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function ensureLegacyRuntimeTopology(context: BackfillContext, runId: string, nodeRunId: string, raw: WorkflowRuntimeLegacyRecord, createdAt: string): { workflowRunId: string; dagId: string; nodeId: string } | null {
  const dagId = `legacy-runtime:${runId}`;
  try {
    const workflow = context.database.prepare(`
      INSERT OR IGNORE INTO relational_workflow_runs
        (workflow_run_id, workspace_id, status, revision, created_at, updated_at, metadata_json)
      VALUES (?, 'legacy-runtime', 'legacy', 1, ?, ?, ?)
    `).run(runId, createdAt, createdAt, json({ legacy_runtime_topology: true, source_path: raw.path }));
    inserted(context, "workflow_runs", workflow);
    const dag = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_dags
        (dag_id, workflow_run_id, workspace_id, status, revision, state_json, created_at, updated_at)
      VALUES (?, ?, 'legacy-runtime', 'legacy', 1, ?, ?, ?)
    `).run(dagId, runId, json({ legacy_runtime_topology: true, source_path: raw.path }), createdAt, createdAt);
    inserted(context, "legacy_runtime_dags", dag);
    const ordinal = Number(context.database.prepare(`
      SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM relational_agent_dag_nodes WHERE dag_id = ?
    `).get(dagId)?.ordinal || 0);
    const node = context.database.prepare(`
      INSERT OR IGNORE INTO relational_agent_dag_nodes
        (dag_id, node_id, ordinal, status, input_json, created_at, updated_at)
      VALUES (?, ?, ?, 'legacy', ?, ?, ?)
    `).run(dagId, nodeRunId, ordinal, json({ legacy_runtime_topology: true, source_path: raw.path }), createdAt, createdAt);
    inserted(context, "legacy_runtime_nodes", node);
    context.dagIds.add(dagId);
    context.dagNodes.add(dagNodeKey(dagId, nodeRunId));
    return { workflowRunId: runId, dagId, nodeId: nodeRunId };
  } catch (error) {
    issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error));
    return null;
  }
}

function ensureSyntheticNodeRun(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord, runId: string, nodeRunId: string, createdAt: string): boolean {
  if (context.nodeRunIds.has(nodeRunId)) return true;
  const topology = ensureLegacyRuntimeTopology(context, runId, nodeRunId, raw, createdAt);
  if (!topology) return false;
  try {
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_node_runs
      (node_run_id,workflow_run_id,dag_id,node_id,attempt,status,metadata_json,created_at,started_at,finished_at)
      VALUES(?,?,?,?,1,'legacy',?,?,?,?)`).run(nodeRunId, topology.workflowRunId, topology.dagId, topology.nodeId, json({ legacy_placeholder: true, source_path: raw.path }), createdAt, createdAt, null);
    inserted(context, "legacy_runtime_nodes", result);
    context.nodeRunIds.add(nodeRunId);
    return true;
  } catch (error) {
    issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error));
    return false;
  }
}

function ensureSyntheticRuntimeJob(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord, jobId: string, runId: string, nodeRunId: string, createdAt: string, status = "legacy"): boolean {
  if (context.runtimeJobIds.has(jobId)) return true;
  if (!ensureSyntheticNodeRun(context, raw, runId, nodeRunId, createdAt)) return false;
  const dagId = `legacy-runtime:${runId}`;
  try {
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_runtime_jobs
      (job_id,node_run_id,workflow_run_id,dag_id,node_id,dispatch_sequence,status,external_idempotency_key,payload_json,created_at)
      VALUES(?,?,?,?,?,1,?,?,?,?)`).run(jobId, nodeRunId, runId, dagId, nodeRunId, status, `legacy:runtime-job:${jobId}`, json({ legacy_placeholder: true, source_path: raw.path }), createdAt);
    inserted(context, "runtime_jobs", result);
    context.runtimeJobIds.add(jobId);
    return true;
  } catch (error) {
    issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error));
    return false;
  }
}

function insertNodeRun(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const nodeRun = asRecord(raw.value);
  const nodeRunId = nodeRun && text(nodeRun, "node_run_id");
  const runId = nodeRun && text(nodeRun, "run_id");
  const status = nodeRun && text(nodeRun, "status");
  if (!nodeRun || !nodeRunId || !runId || !status) { issue(context, raw, "malformed", "NodeRun lacks node_run_id, run_id, or status."); return; }
  const createdAt = timestamp(nodeRun, "started_at", "1970-01-01T00:00:00.000Z");
  const topology = ensureLegacyRuntimeTopology(context, runId, nodeRunId, raw, createdAt);
  if (!topology) return;
  try {
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_node_runs
        (node_run_id, workflow_run_id, dag_id, node_id, attempt, status, metadata_json, created_at, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nodeRunId, topology.workflowRunId, topology.dagId, topology.nodeId, Math.max(1, integer(nodeRun, "attempt", 1) || 1), status, json(nodeRun), createdAt, text(nodeRun, "started_at"), text(nodeRun, "finished_at"));
    inserted(context, "node_runs", result);
    recordLegacySource(context, raw, nodeRunId);
    context.nodeRunIds.add(nodeRunId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertRuntimeWorker(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const worker = asRecord(raw.value);
  const workerId = worker && text(worker, "worker_id");
  const status = worker && text(worker, "status");
  if (!worker || !workerId || !status) { issue(context, raw, "malformed", "RuntimeWorker lacks worker_id or status."); return; }
  const at = timestamp(worker, "last_heartbeat_at", timestamp(worker, "registered_at", "1970-01-01T00:00:00.000Z"));
  const result = context.database.prepare(`
    INSERT OR IGNORE INTO relational_runtime_workers
      (worker_id, status, capacity, last_heartbeat_at, metadata_json, created_at, updated_at)
    VALUES (?, ?, 0, ?, ?, ?, ?)
  `).run(workerId, status, at, json(worker), at, at);
  inserted(context, "runtime_workers", result);
  recordLegacySource(context, raw, workerId);
  context.runtimeWorkerIds.add(workerId);
}

function insertRuntimeJob(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const job = asRecord(raw.value);
  const jobId = job && text(job, "job_id");
  const runId = job && text(job, "run_id");
  const nodeRunId = job && text(job, "node_run_id");
  const status = job && text(job, "status");
  if (!job || !jobId || !runId || !nodeRunId || !status) { issue(context, raw, "malformed", "RuntimeJob lacks job_id, run_id, node_run_id, or status."); return; }
  if (!context.nodeRunIds.has(nodeRunId) && (!context.retainedRuntimeJobIds.has(jobId) || !ensureSyntheticNodeRun(context, raw, runId, nodeRunId, timestamp(job, "created_at", "1970-01-01T00:00:00.000Z")))) {
    issue(context, raw, "orphan", `RuntimeJob ${jobId} references missing NodeRun ${nodeRunId}.`); return;
  }
  const dagId = `legacy-runtime:${runId}`;
  if (!context.dagNodes.has(dagNodeKey(dagId, nodeRunId))) { issue(context, raw, "orphan", `RuntimeJob ${jobId} has no synthetic legacy topology.`); return; }
  try {
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_runtime_jobs
        (job_id, node_run_id, workflow_run_id, dag_id, node_id, dispatch_sequence, status, provider_request_id, external_idempotency_key, payload_json, created_at, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(jobId, nodeRunId, runId, dagId, nodeRunId, Math.max(1, integer(job, "dispatch_sequence", 1) || 1), status,
      text(job, "last_event_id"), text(job, "identity_digest") || `legacy:runtime-job:${jobId}`, json(job),
      timestamp(job, "created_at", "1970-01-01T00:00:00.000Z"), text(job, "accepted_at"), text(job, "finished_at"));
    inserted(context, "runtime_jobs", result);
    recordLegacySource(context, raw, jobId);
    context.runtimeJobIds.add(jobId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertWorkerEvidence(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const evidence = asRecord(raw.value);
  const id = evidence && text(evidence, "evidence_id");
  const jobId = evidence && text(evidence, "job_id");
  const runId = evidence && text(evidence, "run_id");
  const nodeRunId = evidence && text(evidence, "node_run_id");
  const kind = evidence && text(evidence, "kind");
  if (!evidence || !id || !jobId || !runId || !nodeRunId || !kind) { issue(context, raw, "malformed", "WorkerEvidence lacks evidence_id, run_id, node_run_id, job_id, or kind."); return; }
  if (!context.runtimeJobIds.has(jobId) && !ensureSyntheticRuntimeJob(context, raw, jobId, runId, nodeRunId, timestamp(evidence, "created_at", "1970-01-01T00:00:00.000Z"))) { issue(context, raw, "orphan", `WorkerEvidence ${id} references missing RuntimeJob.`); return; }
  try {
    const result = context.database.prepare(`
      INSERT OR IGNORE INTO relational_worker_evidence
        (evidence_id, job_id, kind, payload_json, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, jobId, kind, json(evidence), text(asRecord(evidence.source) || {}, "native_event_id") || `legacy:evidence:${id}`, timestamp(evidence, "created_at", "1970-01-01T00:00:00.000Z"));
    inserted(context, "worker_evidence", result);
    recordLegacySource(context, raw, id);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertWorkerLease(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const lease = asRecord(raw.value);
  const leaseId = lease && text(lease, "lease_id");
  const jobId = lease && text(lease, "job_id");
  const workerId = lease && text(lease, "worker_id");
  const runId = lease && text(lease, "run_id");
  let nodeRunId = lease && text(lease, "node_run_id");
  const targetKind = lease && text(lease, "target_kind");
  const status = lease && text(lease, "status");
  const acquiredAt = lease && text(lease, "acquired_at");
  if (!lease || !leaseId || !jobId || !workerId || !runId || !targetKind || !status || !acquiredAt || !Number.isFinite(Date.parse(acquiredAt))) {
    issue(context, raw, "malformed", "WorkerLease lacks required identity, lifecycle, or acquired_at fields.");
    return;
  }
  if (!nodeRunId) nodeRunId = `legacy-node-run:${digest({ lease_id: leaseId }).slice(0, 24)}`;
  if (!context.runtimeWorkerIds.has(workerId)) {
    const workerAt = acquiredAt;
    context.database.prepare(`INSERT OR IGNORE INTO relational_runtime_workers(worker_id,status,capacity,last_heartbeat_at,metadata_json,created_at,updated_at) VALUES(?,?,0,?,?,?,?)`).run(workerId, "legacy", workerAt, json({ legacy_placeholder: true, source_path: raw.path }), workerAt, workerAt);
    context.runtimeWorkerIds.add(workerId);
  }
  if ((!context.runtimeJobIds.has(jobId) && !ensureSyntheticRuntimeJob(context, raw, jobId, runId, nodeRunId, acquiredAt, status)) || !context.nodeRunIds.has(nodeRunId)) {
    issue(context, raw, "orphan", `WorkerLease ${leaseId} references a missing runtime job, worker, or node run.`);
    return;
  }
  const timestamps = [text(lease, "last_heartbeat_at"), text(lease, "expires_at"), text(lease, "released_at")].filter((value): value is string => value !== null);
  if (!timestamps.every((value) => Number.isFinite(Date.parse(value)))) {
    issue(context, raw, "malformed", `WorkerLease ${leaseId} contains an invalid lifecycle timestamp.`);
    return;
  }
  try {
    const result = context.database.prepare(`INSERT INTO relational_worker_lease_records(
      lease_id,job_id,worker_id,run_id,node_run_id,target_kind,status,container_id,acquired_at,last_heartbeat_at,expires_at,released_at,
      release_reason,last_error,execution_ref_json,cleanup_json,metadata_json,record_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(lease_id) DO UPDATE SET job_id=excluded.job_id,worker_id=excluded.worker_id,run_id=excluded.run_id,
      node_run_id=excluded.node_run_id,target_kind=excluded.target_kind,status=excluded.status,container_id=excluded.container_id,
      acquired_at=excluded.acquired_at,last_heartbeat_at=excluded.last_heartbeat_at,expires_at=excluded.expires_at,released_at=excluded.released_at,
      release_reason=excluded.release_reason,last_error=excluded.last_error,execution_ref_json=excluded.execution_ref_json,
      cleanup_json=excluded.cleanup_json,metadata_json=excluded.metadata_json,record_json=excluded.record_json
    WHERE relational_worker_lease_records.record_json<>excluded.record_json`).run(
      leaseId, jobId, workerId, runId, nodeRunId, targetKind, status, text(lease, "container_id"), acquiredAt,
      text(lease, "last_heartbeat_at"), text(lease, "expires_at"), text(lease, "released_at"), text(lease, "release_reason"),
      text(lease, "last_error"), lease.execution_ref == null ? null : json(lease.execution_ref), lease.cleanup == null ? null : json(lease.cleanup),
      json(asRecord(lease.metadata) || {}), json(lease),
    );
    inserted(context, "worker_leases", result);
    recordLegacySource(context, raw, leaseId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertRuntimeEventCursor(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const cursor = asRecord(raw.value);
  const jobId = cursor && text(cursor, "job_id");
  const runId = cursor && text(cursor, "run_id");
  const nodeRunId = cursor && text(cursor, "node_run_id");
  const lastSequence = cursor && integer(cursor, "last_sequence");
  const ignoredEventCount = cursor && integer(cursor, "ignored_event_count");
  const updatedAt = cursor && text(cursor, "updated_at");
  const keys = cursor && cursor.applied_idempotency_keys;
  if (!cursor || !jobId || !runId || !nodeRunId || lastSequence === null || lastSequence < 0 || ignoredEventCount === null || ignoredEventCount < 0 || !updatedAt || !Number.isFinite(Date.parse(updatedAt)) || !Array.isArray(keys) || !keys.every((value) => typeof value === "string")) {
    issue(context, raw, "malformed", "RuntimeEventCursor lacks valid identity, sequence, counters, keys, or updated_at fields.");
    return;
  }
  if (!context.runtimeJobIds.has(jobId) && !ensureSyntheticRuntimeJob(context, raw, jobId, runId, nodeRunId, updatedAt, "cursor")) {
    issue(context, raw, "orphan", `RuntimeEventCursor ${jobId} references a missing runtime job or node run.`);
    return;
  }
  try {
    const result = context.database.prepare(`INSERT INTO relational_runtime_event_cursor_records(
      job_id,run_id,node_run_id,last_sequence,terminal_event_id,applied_idempotency_keys_json,ignored_event_count,updated_at,record_json
    ) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(job_id) DO UPDATE SET run_id=excluded.run_id,node_run_id=excluded.node_run_id,last_sequence=excluded.last_sequence,
      terminal_event_id=excluded.terminal_event_id,applied_idempotency_keys_json=excluded.applied_idempotency_keys_json,
      ignored_event_count=excluded.ignored_event_count,updated_at=excluded.updated_at,record_json=excluded.record_json
    WHERE relational_runtime_event_cursor_records.record_json<>excluded.record_json`).run(
      jobId, runId, nodeRunId, lastSequence, text(cursor, "terminal_event_id"), json(keys), ignoredEventCount, updatedAt, json(cursor),
    );
    inserted(context, "runtime_event_cursors", result);
    recordLegacySource(context, raw, jobId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertRuntimeHumanGate(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const gate = asRecord(raw.value);
  const gateId = gate && text(gate, "gate_id");
  const kind = gate && text(gate, "kind");
  const status = gate && text(gate, "status");
  const transport = gate && text(gate, "transport");
  const runId = gate && text(gate, "run_id");
  const nodeRunId = gate && text(gate, "node_run_id");
  const jobId = gate && text(gate, "job_id");
  const summary = gate && text(gate, "summary");
  const requestedAt = gate && text(gate, "requested_at");
  if (!gate || !gateId || !kind || !["approval", "human_input"].includes(kind) || !status || !transport || !runId || !nodeRunId || !jobId || !summary || !requestedAt || !Number.isFinite(Date.parse(requestedAt))) {
    issue(context, raw, "malformed", "RuntimeHumanGate lacks required identity, lifecycle, transport, summary, or requested_at fields.");
    return;
  }
  if (!context.runtimeJobIds.has(jobId) && !ensureSyntheticRuntimeJob(context, raw, jobId, runId, nodeRunId, requestedAt, "waiting_human")) {
    issue(context, raw, "orphan", `RuntimeHumanGate ${gateId} references a missing runtime job or node run.`);
    return;
  }
  const timestamps = [text(gate, "suspended_at"), text(gate, "resolved_at")].filter((value): value is string => value !== null);
  if (!timestamps.every((value) => Number.isFinite(Date.parse(value)))) {
    issue(context, raw, "malformed", `RuntimeHumanGate ${gateId} contains an invalid lifecycle timestamp.`);
    return;
  }
  try {
    const result = context.database.prepare(`INSERT INTO relational_runtime_human_gate_records(
      gate_id,kind,lifecycle_status,transport,run_id,node_run_id,job_id,worker_id,summary,input_schema_json,request_payload_json,
      response_payload_json,requested_at,suspended_at,resolved_at,control_id,last_error,record_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(gate_id) DO UPDATE SET kind=excluded.kind,lifecycle_status=excluded.lifecycle_status,transport=excluded.transport,
      run_id=excluded.run_id,node_run_id=excluded.node_run_id,job_id=excluded.job_id,worker_id=excluded.worker_id,summary=excluded.summary,
      input_schema_json=excluded.input_schema_json,request_payload_json=excluded.request_payload_json,response_payload_json=excluded.response_payload_json,
      requested_at=excluded.requested_at,suspended_at=excluded.suspended_at,resolved_at=excluded.resolved_at,control_id=excluded.control_id,
      last_error=excluded.last_error,record_json=excluded.record_json
    WHERE relational_runtime_human_gate_records.record_json<>excluded.record_json`).run(
      gateId, kind, status, transport, runId, nodeRunId, jobId, text(gate, "worker_id"), summary,
      gate.input_schema == null ? null : json(gate.input_schema), gate.request_payload == null ? null : json(gate.request_payload),
      gate.response_payload == null ? null : json(gate.response_payload), requestedAt, text(gate, "suspended_at"), text(gate, "resolved_at"),
      text(gate, "control_id"), text(gate, "last_error"), json(gate),
    );
    inserted(context, "runtime_human_gates", result);
    recordLegacySource(context, raw, gateId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertAgentTask(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const task = asRecord(raw.value);
  const taskId = task && text(task, "task_id");
  const workspaceId = task && text(task, "workspace_id");
  const dagId = task && text(task, "dag_id");
  const nodeId = task && text(task, "node_id");
  const status = task && text(task, "status");
  const title = task && text(task, "title");
  const objective = task && text(task, "objective");
  const idempotency = task && text(task, "idempotency_key");
  if (!task || !taskId || !workspaceId || !dagId || !nodeId || !status || !title || !objective || !idempotency) {
    issue(context, raw, "malformed", "AgentTask lacks required identity, lifecycle, or idempotency fields."); return;
  }
  if (!context.dagNodes.has(dagNodeKey(dagId, nodeId))) { issue(context, raw, "orphan", `AgentTask ${taskId} references missing DAG/node.`); return; }
  const parentTaskId = text(task, "parent_task_id");
  if (parentTaskId && !context.taskIds.has(parentTaskId)) { issue(context, raw, "orphan", `AgentTask ${taskId} references missing parent task ${parentTaskId}.`); return; }
  try {
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_agent_tasks
      (task_id,workspace_id,dag_id,dag_run_id,node_id,parent_task_id,depth,status,title,objective,assigned_agent_run_id,idempotency_key,record_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      taskId, workspaceId, dagId, text(task, "dag_run_id"), nodeId, parentTaskId, Math.max(0, integer(task, "depth", 0) || 0), status, title, objective,
      context.agentRunIds.has(text(task, "assigned_agent_run_id") || "") ? text(task, "assigned_agent_run_id") : null, idempotency, json(task),
      timestamp(task, "created_at", "1970-01-01T00:00:00.000Z"), timestamp(task, "updated_at", timestamp(task, "created_at", "1970-01-01T00:00:00.000Z")),
    );
    inserted(context, "agent_tasks", result); context.taskIds.add(taskId); recordLegacySource(context, raw, taskId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertAgentMessage(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const message = asRecord(raw.value);
  const id = message && text(message, "message_id");
  const workspaceId = message && text(message, "workspace_id");
  const dagId = message && text(message, "dag_id");
  const taskId = message && text(message, "task_id");
  const type = message && text(message, "message_type");
  const correlationId = message && text(message, "correlation_id");
  const idempotency = message && text(message, "idempotency_key");
  if (!message || !id || !workspaceId || !dagId || !taskId || !type || !correlationId || !idempotency) { issue(context, raw, "malformed", "AgentMessage lacks required identity or idempotency fields."); return; }
  if (!context.taskIds.has(taskId)) return;
  try {
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_agent_messages
      (message_id,workspace_id,dag_id,dag_run_id,task_id,message_type,from_agent_run_id,to_agent_run_id,correlation_id,causation_id,idempotency_key,payload_json,artifact_refs_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, workspaceId, dagId, text(message, "dag_run_id"), taskId, type,
      context.agentRunIds.has(text(message, "from_agent_run_id") || "") ? text(message, "from_agent_run_id") : null,
      context.agentRunIds.has(text(message, "to_agent_run_id") || "") ? text(message, "to_agent_run_id") : null,
      correlationId, text(message, "causation_id"), idempotency, json(asRecord(message.payload) || {}), json(Array.isArray(message.artifact_refs) ? message.artifact_refs : []), timestamp(message, "created_at", "1970-01-01T00:00:00.000Z"),
    );
    inserted(context, "agent_messages", result); recordLegacySource(context, raw, id);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertAgentResult(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const resultRecord = asRecord(raw.value);
  const resultId = resultRecord && text(resultRecord, "result_id");
  const taskId = resultRecord && text(resultRecord, "task_id");
  const agentRunId = resultRecord && text(resultRecord, "agent_run_id");
  const status = resultRecord && text(resultRecord, "status");
  const summary = resultRecord && text(resultRecord, "summary");
  if (!resultRecord || !resultId || !taskId || !agentRunId || !status || !summary) { issue(context, raw, "malformed", "AgentResult lacks required identity or summary fields."); return; }
  if (!context.taskIds.has(taskId) || !context.agentRunIds.has(agentRunId)) return;
  if (!new Set(["completed", "blocked", "failed", "cancelled"]).has(status)) { issue(context, raw, "unsupported_shape", `AgentResult ${resultId} has unsupported status ${status}.`); return; }
  try {
    const verification = asRecord(resultRecord.verification) || {};
    const evidence = asRecord(verification.evidence) || {};
    const protocol = {
      schema_version: resultRecord.schema_version,
      producer_node_id: resultRecord.producer_node_id,
      producer_task_id: resultRecord.producer_task_id,
      producer_result_id: resultRecord.producer_result_id,
      typed_output: asRecord(resultRecord.typed_output) || asRecord(resultRecord.output) || {},
      evidence_refs: Array.isArray(resultRecord.evidence_refs) ? resultRecord.evidence_refs : [],
      state_revision: resultRecord.state_revision,
      generated_at: resultRecord.generated_at || resultRecord.created_at,
    };
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_agent_results
      (result_id,task_id,agent_run_id,status,summary,output_json,artifact_refs_json,verification_json,error_code,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(resultId, taskId, agentRunId, status, summary, json(asRecord(resultRecord.output) || {}), json(Array.isArray(resultRecord.artifact_refs) ? resultRecord.artifact_refs : []), json({ ...verification, evidence: { ...evidence, dependency_protocol: protocol } }), text(resultRecord, "error_code"), timestamp(resultRecord, "created_at", "1970-01-01T00:00:00.000Z"));
    inserted(context, "agent_results", result); recordLegacySource(context, raw, resultId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertDagEvidence(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const evidence = asRecord(raw.value);
  const workspaceId = evidence && text(evidence, "workspace_id");
  const dagId = evidence && text(evidence, "dag_id");
  const nodeId = evidence && text(evidence, "node_id");
  const kind = evidence && text(evidence, "kind");
  const contentDigest = evidence && text(evidence, "content_digest");
  const serialized = evidence && text(evidence, "serialized_value");
  if (!evidence || !workspaceId || !dagId || !nodeId || !kind || !contentDigest || !serialized || !["input", "output"].includes(kind)) { issue(context, raw, "malformed", "DAG evidence lacks lossless externalized evidence fields."); return; }
  if (!context.dagNodes.has(dagNodeKey(dagId, nodeId))) { issue(context, raw, "orphan", `DAG evidence references missing DAG/node ${dagId}/${nodeId}.`); return; }
  try {
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_agent_dag_evidence
      (evidence_id,workspace_id,dag_id,node_id,kind,capture_status,content_digest,content_ref,serialized_value,inline_value_json,size_bytes,redaction_status,captured_at,created_at)
      VALUES(?,?,?,?,?,'externalized',?,?,?,?,?,?,?,?)`).run(
      `legacy_evidence_${contentDigest.replace(/^sha256:/u, "")}`, workspaceId, dagId, nodeId, kind, contentDigest, `agent-dag-evidence:${contentDigest}`, serialized, null,
      Buffer.byteLength(serialized, "utf8"), "not_required", timestamp(evidence, "created_at", "1970-01-01T00:00:00.000Z"), timestamp(evidence, "created_at", "1970-01-01T00:00:00.000Z"),
    );
    inserted(context, "agent_dag_evidence", result); recordLegacySource(context, raw, `${dagId}:${contentDigest}`);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertDagExecutionLease(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const lease = asRecord(raw.value);
  const leaseId = lease && text(lease, "lease_id"); const workspaceId = lease && text(lease, "workspace_id"); const dagId = lease && text(lease, "dag_id");
  const ownerId = lease && text(lease, "owner_id"); const status = lease && text(lease, "status"); const token = lease && integer(lease, "fencing_token");
  const acquiredAt = lease && text(lease, "acquired_at"); const heartbeatAt = lease && text(lease, "heartbeat_at"); const expiresAt = lease && text(lease, "expires_at");
  if (!lease || !leaseId || !workspaceId || !dagId || !ownerId || !status || !token || token < 1 || !acquiredAt || !heartbeatAt || !expiresAt || ![acquiredAt, heartbeatAt, expiresAt].every((value) => Number.isFinite(Date.parse(value)))) return;
  if (!context.dagIds.has(dagId)) { issue(context, raw, "orphan", `DAG execution lease ${leaseId} references missing DAG.`); return; }
  // A live filesystem owner can renew between source scan and the primary
  // flip.  Never guess its outcome; operator must release/recover it first.
  if (status === "active") { issue(context, raw, "unsupported_shape", `Active DAG execution lease ${leaseId} blocks relational-primary cutover.`); return; }
  if (status !== "released") { issue(context, raw, "unsupported_shape", `DAG execution lease ${leaseId} has unsupported status ${status}.`); return; }
  try {
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_agent_dag_execution_leases
      (lease_id,dag_id,workspace_id,fencing_token,owner_id,status,cancel_requested_at,cancel_reason,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'released',?,?,?,?,?)`).run(leaseId, dagId, workspaceId, token, ownerId, text(lease, "cancel_requested_at"), text(lease, "cancel_reason"), acquiredAt, heartbeatAt, expiresAt);
    inserted(context, "agent_dag_execution_leases", result); recordLegacySource(context, raw, leaseId);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

function insertDagLeaseFence(context: BackfillContext, raw: WorkflowRuntimeLegacyRecord): void {
  const fence = asRecord(raw.value); const token = fence && integer(fence, "fencing_token");
  const dagId = path.basename(raw.path).replace(/\.fence\.json$/u, "");
  const workspaceId = path.basename(path.dirname(raw.path));
  // Fence files are best-effort crash-recovery markers, not canonical lease
  // records.  A truncated marker must not block importing the durable DAG;
  // valid markers are still materialized below.
  if (!fence || !token || token < 1 || !dagId || !workspaceId) return;
  const decodedDagId = decodeURIComponent(dagId); const decodedWorkspaceId = decodeURIComponent(workspaceId);
  if (!context.dagIds.has(decodedDagId)) { issue(context, raw, "orphan", `DAG fence references missing DAG ${decodedDagId}.`); return; }
  try {
    // A synthetic released row retains a fence-only history without inventing
    // an active owner. acquireAgentDagLease uses MAX(fencing_token), so the
    // next generation stays strictly greater than this filesystem fence.
    const result = context.database.prepare(`INSERT OR IGNORE INTO relational_agent_dag_execution_leases
      (lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'released',?,?,?)`).run(`legacy-fence:${decodedDagId}:${token}`, decodedDagId, decodedWorkspaceId, token, "legacy-fence", "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z");
    inserted(context, "agent_dag_lease_fences", result); recordLegacySource(context, raw, `${decodedDagId}:${token}`);
  } catch (error) { issue(context, raw, "target_conflict", error instanceof Error ? error.message : String(error)); }
}

/**
 * Idempotently copies safe records into relational tables. JSON stays the
 * authority until the separate cutover gate has completed parity and enabled
 * relational-primary. Unsupported semantics are quarantined instead of being
 * coerced into a different state.
 */
export function backfillWorkflowRuntimeFromJson(database: WorkflowSqlDatabase, source: WorkflowRuntimeJsonSource): WorkflowRuntimeBackfillReport {
  installWorkflowRuntimeSchema(database);
  installWorkflowRuntimePrimaryExtensionSchema(database);
  const report: WorkflowRuntimeBackfillReport = {
    domain: "workflow-runtime", mode: "backfill", sourceDigest: sourceDigest(source), sourceRecords: source.records.length,
    migrated: emptyCounters(), alreadyPresent: emptyCounters(), quarantined: [],
  };
  const context: BackfillContext = {
    database, report, dagIds: new Set(), dagNodes: new Set(), agentRunIds: new Set(), nodeRunIds: new Set(), runtimeJobIds: new Set(), runtimeWorkerIds: new Set(), taskIds: new Set(), retainedRuntimeJobIds: retainedRuntimeJobIds(source.records),
  };
  for (const failure of source.readFailures || []) report.quarantined.push({ ...failure, code: "source_read_failed", detail: failure.error });
  const records = [...source.records].sort((left, right) => `${left.collection}\u0000${left.path}`.localeCompare(`${right.collection}\u0000${right.path}`));
  for (const raw of records.filter((record) => record.collection === "agent_dags")) {
    const dag = asRecord(raw.value); if (!dag) issue(context, raw, "malformed", "AgentDag JSON must be an object."); else insertWorkflowForDag(context, raw, dag);
  }
  // Retention can remove a DAG envelope while leaving immutable event rows.
  // Materialize a minimal archived DAG/node parent for those rows so event
  // history remains queryable and FK-safe.
  for (const raw of records.filter((record) => record.collection === "agent_dag_events")) {
    const event = asRecord(raw.value); const dagId = event && text(event, "dag_id"); const nodeId = event && text(event, "node_id");
    if (!dagId || !nodeId || context.dagNodes.has(dagNodeKey(dagId, nodeId))) continue;
    const workspaceId = text(event, "workspace_id") || "default"; const at = timestamp(event, "created_at", "1970-01-01T00:00:00.000Z");
    context.database.prepare("INSERT OR IGNORE INTO relational_workflow_runs(workflow_run_id,workspace_id,session_id,status,revision,created_at,updated_at,metadata_json) VALUES(?,?,?,?,?,?,?,?)").run(dagId, workspaceId, text(event, "session_id"), "completed", 1, at, at, json({ legacy_placeholder: true }));
    context.database.prepare("INSERT OR IGNORE INTO relational_agent_dags(dag_id,workflow_run_id,workspace_id,status,revision,state_json,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?)").run(dagId, dagId, workspaceId, "completed", 1, json({ legacy_placeholder: true, dag_id: dagId, nodes: [{ node_id: nodeId, status: "completed" }], edges: [] }), at, at, at);
    context.database.prepare("INSERT OR IGNORE INTO relational_agent_dag_nodes(dag_id,node_id,ordinal,status,agent_binding_snapshot_id,input_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(dagId, nodeId, 0, "completed", null, json({ node_id: nodeId, status: "completed", legacy_placeholder: true }), at, at);
    context.dagIds.add(dagId); context.dagNodes.add(dagNodeKey(dagId, nodeId));
  }
  for (const raw of records.filter((record) => record.collection === "agent_dag_events")) insertDagEvent(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_runs")) insertAgentRun(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_tasks")) insertAgentTask(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_dag_gates")) insertDagGate(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_messages")) insertAgentMessage(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_results")) insertAgentResult(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_dag_evidence")) insertDagEvidence(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_dag_execution_leases")) insertDagExecutionLease(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_dag_lease_fences")) insertDagLeaseFence(context, raw);
  for (const raw of records.filter((record) => record.collection === "agent_run_events")) insertAgentRunEvent(context, raw);
  for (const raw of records.filter((record) => record.collection === "node_runs")) insertNodeRun(context, raw);
  for (const raw of records.filter((record) => record.collection === "runtime_workers")) insertRuntimeWorker(context, raw);
  for (const raw of records.filter((record) => record.collection === "runtime_jobs")) insertRuntimeJob(context, raw);
  for (const raw of records.filter((record) => record.collection === "worker_evidence")) insertWorkerEvidence(context, raw);
  for (const raw of records.filter((record) => record.collection === "worker_leases")) insertWorkerLease(context, raw);
  for (const raw of records.filter((record) => record.collection === "runtime_event_cursors")) insertRuntimeEventCursor(context, raw);
  for (const raw of records.filter((record) => record.collection === "runtime_human_gates")) insertRuntimeHumanGate(context, raw);
  // Some historical records are intentionally not projected: for example a
  // lease snapshot may predate fencing_token, or a message may reference a
  // task that retention already removed.  They are still durable evidence and
  // must have an audit-sidecar row; otherwise parity would call the deliberate
  // lossless skip a migration mismatch.  Use the source path as a stable
  // synthetic entity key only when the mapper did not already record it.
  for (const raw of records) {
    const existing = context.database.prepare("SELECT 1 FROM relational_workflow_legacy_sources WHERE collection=? AND source_path=?").get(raw.collection, raw.path);
    if (!existing) recordLegacySource(context, raw, `legacy-source:${raw.path}`);
  }
  return report;
}

function sourceTargetMatch(database: WorkflowSqlDatabase, raw: WorkflowRuntimeLegacyRecord): { entity: string; key: string; matches: boolean } | null {
  if (!asRecord(raw.value)) return null;
  const row = contextRow(database.prepare("SELECT source_digest FROM relational_workflow_legacy_sources WHERE collection=? AND source_path=?").get(raw.collection, raw.path));
  return { entity: raw.collection, key: raw.path, matches: row?.source_digest === entityDigest(raw) };
}

function contextRow(value: unknown): Row | null { return asRecord(value); }

/**
 * Parity checks the independent migration-audit sidecar. Runtime columns hold
 * their real DTOs/payloads and are intentionally never parsed as envelopes.
 * It intentionally treats quarantined records as visible migration debt, not
 * a green result. It does not make relational rows authoritative.
 */
export function checkWorkflowRuntimeJsonParity(database: WorkflowSqlDatabase, source: WorkflowRuntimeJsonSource): WorkflowRuntimeParityReport {
  const dryRun = backfillWorkflowRuntimeFromJson(database, { records: [], readFailures: source.readFailures });
  const expected = emptyCounters();
  const actual = emptyCounters();
  const mismatches: WorkflowRuntimeParityReport["mismatches"] = [];
  const quarantined: WorkflowRuntimeBackfillIssue[] = [...dryRun.quarantined];
  // Run the same mapper in a savepoint: this makes the parity routine useful
  // before and after a backfill without changing its caller's transaction.
  try {
    // Snapshot the audit sidecar before the mapper runs. Reading it after the
    // simulated backfill would allow a missing source row to be inserted and
    // then incorrectly reported as already present.
    const priorTargets = new Map<string, ReturnType<typeof sourceTargetMatch>>();
    for (const raw of source.records) priorTargets.set(`${raw.collection}\u0000${raw.path}`, sourceTargetMatch(database, raw));
    database.exec("SAVEPOINT workflow_runtime_parity");
    const simulated = backfillWorkflowRuntimeFromJson(database, source);
    for (const [name, amount] of Object.entries(simulated.migrated)) expected[name] = amount + (simulated.alreadyPresent[name] || 0);
    quarantined.push(...simulated.quarantined);
    for (const raw of source.records) {
      const target = priorTargets.get(`${raw.collection}\u0000${raw.path}`);
      if (!target) continue;
      bump(actual, target.entity);
      if (!target.matches) mismatches.push({ entity: target.entity, key: target.key, reason: "missing row or legacy source digest differs" });
    }
    database.exec("ROLLBACK TO SAVEPOINT workflow_runtime_parity");
    database.exec("RELEASE SAVEPOINT workflow_runtime_parity");
  } catch (error) {
    try { database.exec("ROLLBACK TO SAVEPOINT workflow_runtime_parity"); database.exec("RELEASE SAVEPOINT workflow_runtime_parity"); } catch { /* preserve error */ }
    mismatches.push({ entity: "parity", key: "savepoint", reason: error instanceof Error ? error.message : String(error) });
  }
  for (const [name, amount] of Object.entries(expected)) {
    if ((actual[name] || 0) < amount && !["workflow_runs", "agent_dag_nodes", "agent_dag_edges", "legacy_runtime_dags", "legacy_runtime_nodes"].includes(name)) {
      mismatches.push({ entity: name, key: "count", reason: `matched ${actual[name] || 0} rows but mapper derived ${amount}` });
    }
  }
  return { ok: mismatches.length === 0 && quarantined.length === 0, sourceDigest: sourceDigest(source), expected, actual, mismatches, quarantined };
}

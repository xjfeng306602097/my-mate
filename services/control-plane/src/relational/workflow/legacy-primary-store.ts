import { withWorkflowRuntimeRelationalPrimary } from "./primary-store.js";
import type { RelationalDatabase } from "../../db/sqlite-database.js";

type Row = Record<string, unknown>;
const required = ["relational_dag_proposals", "relational_run_plans", "relational_run_plan_initial", "relational_run_routes", "relational_run_initialization"];
function decode<T>(value: unknown, entity: string): T | null {
  if (!value) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Workflow relational ${entity} query returned an invalid row.`);
  const row = value as Row;
  try { return JSON.parse(String(row.record_json)) as T; } catch (error) { throw new Error(`Workflow relational ${entity} record is invalid: ${error instanceof Error ? error.message : String(error)}`); }
}
function tablesReady(database: { prepare(sql: string): { get(...args: unknown[]): unknown } }): boolean {
  return required.every((name) => Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)));
}
function withLegacy<T>(operation: (database: RelationalDatabase) => T): T | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => {
    if (!tablesReady(database)) throw new Error("WORKFLOW_RUNTIME_RELATIONAL_CUTOVER_INCOMPLETE: workflow legacy extension tables are missing.");
    return operation(database);
  });
}

export function readPrimaryDagProposal<T>(sessionId: string, proposalId: string): T | null | undefined {
  return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_dag_proposals WHERE session_id=? AND proposal_id=?").get(sessionId, proposalId), "DAG proposal"));
}
export function listPrimaryDagProposals<T>(sessionId: string): T[] | undefined {
  return withLegacy((db) => db.prepare("SELECT record_json FROM relational_dag_proposals WHERE session_id=? ORDER BY updated_at DESC, proposal_id DESC").all(sessionId).map((row) => decode<T>(row, "DAG proposal")!).filter(Boolean));
}
export function writePrimaryDagProposal(value: Record<string, unknown>): boolean {
  return withLegacy((db) => { db.prepare(`INSERT INTO relational_dag_proposals(proposal_id,session_id,mission_id,status,source_message_id,source_revision,source_option,compiled_agent_dag_id,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(proposal_id) DO UPDATE SET status=excluded.status,compiled_agent_dag_id=excluded.compiled_agent_dag_id,updated_at=excluded.updated_at,record_json=excluded.record_json`).run(value.proposal_id, value.session_id, value.mission_id || null, value.status, value.source_message_id || null, value.source_revision ?? null, value.source_option || null, value.compiled_agent_dag_id || null, value.created_at, value.updated_at, JSON.stringify(value)); return true; }) === true;
}

export function readPrimaryRunPlan<T>(runId: string): T | null | undefined {
  return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_run_plans WHERE run_id=?").get(runId), "run plan"));
}
export function listPrimaryRunPlans<T>(workspaceId?: string): T[] | undefined {
  return withLegacy((db) => (workspaceId ? db.prepare("SELECT record_json FROM relational_run_plans WHERE workspace_id=? ORDER BY created_at DESC, run_id DESC").all(workspaceId) : db.prepare("SELECT record_json FROM relational_run_plans ORDER BY created_at DESC, run_id DESC").all()).map((row) => decode<T>(row, "run plan")!).filter(Boolean));
}
export function writePrimaryRunPlan(value: Record<string, unknown>): boolean {
  return withLegacy((db) => { db.prepare(`INSERT INTO relational_run_plans(run_id,workspace_id,status,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET workspace_id=excluded.workspace_id,status=excluded.status,updated_at=excluded.updated_at,record_json=excluded.record_json`).run(value.run_id, value.workspace_id || null, value.status, value.created_at, value.updated_at || null, JSON.stringify(value)); return true; }) === true;
}

export function readPrimaryRunRoute<T>(runId: string): T | null | undefined {
  return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_run_routes WHERE run_id=?").get(runId), "run route"));
}
export function writePrimaryRunRoute(value: Record<string, unknown>): boolean {
  return withLegacy((db) => { db.prepare(`INSERT INTO relational_run_routes(run_id,route_kind,created_at,record_json) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET route_kind=excluded.route_kind,record_json=excluded.record_json`).run(value.run_id, value.route_kind || null, value.created_at || new Date().toISOString(), JSON.stringify(value)); return true; }) === true;
}

export function readPrimaryRunPlanInitial<T>(runId: string): T | null | undefined { return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_run_plan_initial WHERE run_id=?").get(runId), "initial run plan")); }
export function writePrimaryRunPlanInitial(value: Record<string, unknown>): boolean { return withLegacy((db) => { db.prepare(`INSERT INTO relational_run_plan_initial(run_id,workspace_id,created_at,record_json) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET record_json=excluded.record_json`).run(value.run_id, value.workspace_id || null, value.created_at || new Date().toISOString(), JSON.stringify(value)); return true; }) === true; }
export function readPrimaryRunInitialization<T>(runId: string): T | null | undefined { return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_run_initialization WHERE run_id=?").get(runId), "run initialization")); }
export function writePrimaryRunInitialization(value: Record<string, unknown>): boolean { return withLegacy((db) => { db.prepare(`INSERT INTO relational_run_initialization(run_id,created_at,record_json) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET record_json=excluded.record_json`).run(value.run_id, value.created_at || new Date().toISOString(), JSON.stringify(value)); return true; }) === true; }

export function readPrimaryDagPatch<T>(sessionId: string, patchId: string): T | null | undefined { return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_dag_patches WHERE session_id=? AND patch_id=?").get(sessionId, patchId), "DAG patch")); }
export function listPrimaryDagPatches<T>(sessionId: string): T[] | undefined { return withLegacy((db) => db.prepare("SELECT record_json FROM relational_dag_patches WHERE session_id=? ORDER BY created_at ASC, patch_id ASC").all(sessionId).map((row) => decode<T>(row, "DAG patch")!).filter(Boolean)); }
export function writePrimaryDagPatch(value: Record<string, unknown>): boolean { return withLegacy((db) => { db.prepare(`INSERT INTO relational_dag_patches(patch_id,session_id,run_id,status,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?,?) ON CONFLICT(patch_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,record_json=excluded.record_json`).run(value.patch_id, value.session_id, value.run_id || null, value.status, value.created_at, value.updated_at, JSON.stringify(value)); return true; }) === true; }

export function readPrimaryStateEdit<T>(workspaceId: string, editId: string): T | null | undefined { return withLegacy((db) => decode<T>(db.prepare("SELECT record_json FROM relational_agent_dag_state_edits WHERE workspace_id=? AND edit_id=?").get(workspaceId, editId), "DAG state edit")); }
export function listPrimaryStateEdits<T>(workspaceId: string, dagId?: string): T[] | undefined { return withLegacy((db) => (dagId ? db.prepare("SELECT record_json FROM relational_agent_dag_state_edits WHERE workspace_id=? AND dag_id=? ORDER BY created_at DESC, edit_id DESC").all(workspaceId, dagId) : db.prepare("SELECT record_json FROM relational_agent_dag_state_edits WHERE workspace_id=? ORDER BY created_at DESC, edit_id DESC").all(workspaceId)).map((row) => decode<T>(row, "DAG state edit")!).filter(Boolean)); }
export function writePrimaryStateEdit(value: Record<string, unknown>): boolean { return withLegacy((db) => { db.prepare(`INSERT INTO relational_agent_dag_state_edits(edit_id,workspace_id,dag_id,created_at,record_json) VALUES(?,?,?,?,?) ON CONFLICT(edit_id) DO UPDATE SET record_json=excluded.record_json`).run(value.edit_id, value.workspace_id, value.dag_id, value.created_at, JSON.stringify(value)); return true; }) === true; }

export function listPrimaryNodeHandoffs<T>(runId: string): T[] | undefined { return withLegacy((db) => db.prepare("SELECT record_json FROM relational_node_handoffs WHERE run_id=? ORDER BY created_at ASC, handoff_id ASC").all(runId).map((row) => decode<T>(row, "node handoff")!).filter(Boolean)); }
export function writePrimaryNodeHandoff(value: Record<string, unknown>): boolean { return withLegacy((db) => { db.prepare(`INSERT INTO relational_node_handoffs(handoff_id,run_id,job_id,node_run_id,created_at,record_json) VALUES(?,?,?,?,?,?) ON CONFLICT(handoff_id) DO NOTHING`).run(value.handoff_id, value.run_id, value.job_id, value.node_run_id, value.created_at, JSON.stringify(value)); return true; }) === true; }

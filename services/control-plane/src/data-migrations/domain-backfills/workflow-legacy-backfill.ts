import path from "node:path";
import {
  AGENT_DAG_STATE_EDITS_DIR, DAG_PATCHES_DIR, DAG_PROPOSALS_DIR, NODE_HANDOFFS_DIR,
  RUN_INITIALIZATION_DIR, RUN_PLAN_INITIAL_DIR, RUN_PLANS_DIR, RUN_ROUTES_DIR, AGENT_TEAMS_DIR,
} from "../../config.js";
import type { JsonStorageBackend } from "../../storage-backend.js";
import { getJsonStorageBackend } from "../../storage-backend.js";
import type { WorkflowSqlDatabase } from "../../relational/workflow/repository.js";
import { installWorkflowLegacySchema } from "../../relational/workflow/legacy-schema.js";

export type WorkflowLegacyCollection = "agent_dag_state_edits" | "node_handoffs" | "dag_proposals" | "dag_patches" | "run_plans" | "run_plan_initial" | "run_initialization" | "run_routes" | "agent_teams";
export interface WorkflowLegacyRecord { collection: WorkflowLegacyCollection; path: string; value: unknown; }
export interface WorkflowLegacyIssue { collection: WorkflowLegacyCollection; path: string; code: "malformed" | "write_failed"; detail: string; }
export interface WorkflowLegacyBackfillReport { domain: "workflow-runtime"; mode: "backfill" | "parity"; sourceRecords: number; migrated: Record<string, number>; alreadyPresent: Record<string, number>; quarantined: WorkflowLegacyIssue[]; }
export interface WorkflowLegacyParityReport { readonly ok: boolean; readonly mismatches: readonly string[]; readonly quarantined: readonly WorkflowLegacyIssue[]; }

const ROOTS: Array<[WorkflowLegacyCollection, string]> = [
  ["agent_dag_state_edits", AGENT_DAG_STATE_EDITS_DIR], ["node_handoffs", NODE_HANDOFFS_DIR],
  ["dag_proposals", DAG_PROPOSALS_DIR], ["dag_patches", DAG_PATCHES_DIR], ["run_plans", RUN_PLANS_DIR],
  ["run_plan_initial", RUN_PLAN_INITIAL_DIR], ["run_initialization", RUN_INITIALIZATION_DIR],
  ["run_routes", RUN_ROUTES_DIR], ["agent_teams", AGENT_TEAMS_DIR],
];

function record(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function text(value: unknown): string | null { return typeof value === "string" && value.trim() ? value.trim() : null; }
function direct(storage: JsonStorageBackend, collection: WorkflowLegacyCollection, root: string): WorkflowLegacyRecord[] {
  const output: WorkflowLegacyRecord[] = [];
  for (const file of storage.listJsonFiles(root)) {
    try { output.push({ collection, path: file, value: storage.readJson(file) }); } catch { /* reported by caller as absent */ }
  }
  return output;
}
function nested(storage: JsonStorageBackend, collection: WorkflowLegacyCollection, root: string): WorkflowLegacyRecord[] {
  const output: WorkflowLegacyRecord[] = [];
  for (const dir of storage.listDirs(root)) output.push(...direct(storage, collection, dir));
  return output;
}

export function readWorkflowLegacyJsonSource(storage: JsonStorageBackend = getJsonStorageBackend(), options: { dataDir?: string } = {}): WorkflowLegacyRecord[] {
  return ROOTS.flatMap(([collection, configuredRoot]) => {
    // SqliteKvSource rejects paths outside the cutover's data directory. The
    // process config can point at a different profile during cutover tests, so
    // derive each root from its stable basename when an explicit dataDir is
    // supplied rather than trusting the module-load-time DATA_DIR constant.
    const root = options.dataDir ? path.join(options.dataDir, path.basename(configuredRoot)) : configuredRoot;
    return collection === "run_plans" || collection === "run_plan_initial" || collection === "run_initialization" || collection === "run_routes" ? direct(storage, collection, root) : nested(storage, collection, root);
  });
}

function json(value: unknown): string { return JSON.stringify(value ?? {}); }
function result(report: WorkflowLegacyBackfillReport, collection: string, changed: number): void {
  const bucket = changed ? report.migrated : report.alreadyPresent;
  bucket[collection] = (bucket[collection] || 0) + 1;
}
function id(value: Record<string, unknown>, key: string): string | null { return text(value[key]); }
function timestamp(value: Record<string, unknown>, key: string): string { return text(value[key]) || "1970-01-01T00:00:00.000Z"; }

/** Lossless record envelope backfill. Structured identity columns are validated, while record_json preserves the complete DTO. */
export function backfillWorkflowLegacy(input: { database: WorkflowSqlDatabase; source?: WorkflowLegacyRecord[]; mode?: "backfill" | "parity" }): WorkflowLegacyBackfillReport {
  installWorkflowLegacySchema(input.database);
  const source = input.source || readWorkflowLegacyJsonSource();
  const report: WorkflowLegacyBackfillReport = { domain: "workflow-runtime", mode: input.mode || "backfill", sourceRecords: source.length, migrated: {}, alreadyPresent: {}, quarantined: [] };
  for (const raw of source) {
    const value = record(raw.value);
    if (!value) { report.quarantined.push({ collection: raw.collection, path: raw.path, code: "malformed", detail: "Legacy record must be an object." }); continue; }
    try {
      let changed = 0;
      switch (raw.collection) {
        case "dag_proposals": {
          const proposalId = id(value, "proposal_id"); const sessionId = id(value, "session_id");
          if (!proposalId || !sessionId) throw new Error("proposal_id and session_id are required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_dag_proposals(proposal_id,session_id,mission_id,status,source_message_id,source_revision,source_option,compiled_agent_dag_id,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(proposalId, sessionId, id(value, "mission_id"), id(value, "status") || "review_ready", id(value, "source_message_id"), typeof value.source_revision === "number" ? value.source_revision : null, id(value, "source_option"), id(value, "compiled_agent_dag_id"), timestamp(value, "created_at"), timestamp(value, "updated_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "run_plans": {
          const runId = id(value, "run_id"); if (!runId) throw new Error("run_id is required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_run_plans(run_id,workspace_id,status,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?)`).run(runId, id(value, "workspace_id"), id(value, "status") || "queued", timestamp(value, "created_at"), id(value, "updated_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "run_plan_initial": {
          const runId = id(value, "run_id"); if (!runId) throw new Error("run_id is required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_run_plan_initial(run_id,workspace_id,created_at,record_json) VALUES(?,?,?,?)`).run(runId, id(value, "workspace_id"), timestamp(value, "created_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "run_routes": {
          const runId = id(value, "run_id"); if (!runId) throw new Error("run_id is required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_run_routes(run_id,route_kind,created_at,record_json) VALUES(?,?,?,?)`).run(runId, id(value, "route_kind"), timestamp(value, "created_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "run_initialization": {
          const runId = id(value, "run_id"); if (!runId) throw new Error("run_id is required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_run_initialization(run_id,created_at,record_json) VALUES(?,?,?)`).run(runId, timestamp(value, "created_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "dag_patches": {
          const patchId = id(value, "patch_id"); const sessionId = id(value, "session_id"); if (!patchId || !sessionId) throw new Error("patch_id and session_id are required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_dag_patches(patch_id,session_id,run_id,status,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?,?)`).run(patchId, sessionId, id(value, "run_id"), id(value, "status") || "draft", timestamp(value, "created_at"), timestamp(value, "updated_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "agent_dag_state_edits": {
          const editId = id(value, "edit_id"); const workspaceId = id(value, "workspace_id"); const dagId = id(value, "dag_id"); if (!editId || !workspaceId || !dagId) throw new Error("edit_id, workspace_id and dag_id are required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_agent_dag_state_edits(edit_id,workspace_id,dag_id,created_at,record_json) VALUES(?,?,?,?,?)`).run(editId, workspaceId, dagId, timestamp(value, "created_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "node_handoffs": {
          const handoffId = id(value, "handoff_id"); const runId = id(value, "run_id"); const jobId = id(value, "job_id"); const nodeRunId = id(value, "node_run_id"); if (!handoffId || !runId || !jobId || !nodeRunId) throw new Error("handoff identity fields are required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_node_handoffs(handoff_id,run_id,job_id,node_run_id,created_at,record_json) VALUES(?,?,?,?,?,?)`).run(handoffId, runId, jobId, nodeRunId, timestamp(value, "created_at"), json(value)); changed = Number(r.changes || 0); break;
        }
        case "agent_teams": {
          const teamId = id(value, "team_id"); const workspaceId = id(value, "workspace_id"); if (!teamId || !workspaceId) throw new Error("team_id and workspace_id are required");
          const r = input.database.prepare(`INSERT OR IGNORE INTO relational_agent_teams(team_id,workspace_id,status,created_at,updated_at,record_json) VALUES(?,?,?,?,?,?)`).run(teamId, workspaceId, id(value, "status") || "active", timestamp(value, "created_at"), id(value, "updated_at"), json(value)); changed = Number(r.changes || 0); break;
        }
      }
      result(report, raw.collection, changed);
    } catch (error) { report.quarantined.push({ collection: raw.collection, path: raw.path, code: "write_failed", detail: error instanceof Error ? error.message : String(error) }); }
  }
  return report;
}

export function parityWorkflowLegacy(input: { database: WorkflowSqlDatabase; source?: WorkflowLegacyRecord[] }): WorkflowLegacyBackfillReport {
  return backfillWorkflowLegacy({ ...input, mode: "parity" });
}

/** Read-only parity check for rollback gates. Unlike the historical parity
 * adapter above, this never invokes the backfill mapper, so a missing target
 * row cannot be created and then incorrectly reported as present. */
export function checkWorkflowLegacyJsonParity(input: { database: WorkflowSqlDatabase; source?: WorkflowLegacyRecord[] }): WorkflowLegacyParityReport {
  const source = input.source || readWorkflowLegacyJsonSource();
  const specs: Record<WorkflowLegacyCollection, { table: string; key: string }> = {
    agent_dag_state_edits: { table: "relational_agent_dag_state_edits", key: "edit_id" },
    node_handoffs: { table: "relational_node_handoffs", key: "handoff_id" },
    dag_proposals: { table: "relational_dag_proposals", key: "proposal_id" },
    dag_patches: { table: "relational_dag_patches", key: "patch_id" },
    run_plans: { table: "relational_run_plans", key: "run_id" },
    run_plan_initial: { table: "relational_run_plan_initial", key: "run_id" },
    run_initialization: { table: "relational_run_initialization", key: "run_id" },
    run_routes: { table: "relational_run_routes", key: "run_id" },
    agent_teams: { table: "relational_agent_teams", key: "team_id" },
  };
  const mismatches: string[] = [];
  const quarantined: WorkflowLegacyIssue[] = [];
  for (const raw of source) {
    const value = record(raw.value);
    const spec = specs[raw.collection];
    const identity = value && id(value, spec.key);
    if (!value || !identity) {
      quarantined.push({ collection: raw.collection, path: raw.path, code: "malformed", detail: `${spec.key} is required` });
      continue;
    }
    const target = input.database.prepare(`SELECT record_json FROM ${spec.table} WHERE ${spec.key}=?`).get(identity) as { record_json?: unknown } | undefined;
    let matches = false;
    try { matches = Boolean(target) && JSON.stringify(JSON.parse(String(target?.record_json))) === JSON.stringify(value); } catch { /* reported as a mismatch */ }
    if (!matches) mismatches.push(`${raw.collection}:${identity}`);
  }
  return { ok: mismatches.length === 0 && quarantined.length === 0, mismatches, quarantined };
}

// Runs/events were historically maintained by separate stores. Re-export the
// additive adapter under the workflow legacy backfill module so callers can
// inventory the complete compatibility surface from one domain entrypoint.
export {
  backfillWorkflowRunEvents,
  parityWorkflowRunEvents,
  readWorkflowRunEventsJsonSource,
  type WorkflowRunEventsBackfillReport,
  type WorkflowRunEventsCollection,
  type WorkflowRunEventsRecord,
} from "./workflow-run-events-backfill.js";

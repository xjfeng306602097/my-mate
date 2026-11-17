import { createRequire } from "node:module";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const gatewayBase = (process.env.MY_MATE_UI_E2E_GATEWAY_URL || "http://127.0.0.1:6373").replace(/\/$/u, "");
const sessionId = required("MY_MATE_UI_E2E_SESSION_ID");
const dagId = required("MY_MATE_UI_E2E_DAG_ID");
const expectedWorkspaceId = process.env.MY_MATE_UI_E2E_WORKSPACE_ID || "default";
const expectedProjectId = required("MY_MATE_UI_E2E_PROJECT_ID");
const dataDir = process.env.MY_MATE_UI_E2E_DATA_DIR ? path.resolve(process.env.MY_MATE_UI_E2E_DATA_DIR) : null;
const databasePath = process.env.MY_MATE_UI_E2E_DB_PATH
  ? path.resolve(process.env.MY_MATE_UI_E2E_DB_PATH)
  : dataDir ? path.join(dataDir, "_storage", "control-plane.sqlite3") : null;
const configuredJoinNodeId = process.env.MY_MATE_UI_E2E_JOIN_NODE_ID || null;
const outputDir = path.resolve(process.env.MY_MATE_UI_E2E_EVIDENCE_OUT || "output/native-ui-local-provider-e2e");

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

async function getJson(pathname) {
  const response = await fetch(`${gatewayBase}${pathname}`, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`GET ${pathname} returned ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function loadResultsFromJson(taskIds) {
  if (!dataDir) return null;
  const results = [];
  for (const taskId of taskIds) {
    const directory = path.join(dataDir, "agent-results", encodeURIComponent(taskId));
    if (!await exists(directory)) continue;
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".json")) continue;
      const target = path.join(directory, name);
      results.push(parseJson(await readFile(target, "utf8"), target));
    }
  }
  return results;
}

async function loadTaskWorkspace() {
  if (databasePath && await exists(databasePath)) {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite");
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const hasJsonRecords = Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='json_records'").get());
      if (hasJsonRecords) {
        const row = database.prepare("SELECT json_text FROM json_records WHERE path=?").get(`task-workspaces/${sessionId}.json`);
        if (row?.json_text) return parseJson(String(row.json_text), `task workspace ${sessionId}`);
      }
    } finally {
      database.close();
    }
  }
  const target = dataDir ? path.join(dataDir, "task-workspaces", `${sessionId}.json`) : null;
  return target && await exists(target) ? parseJson(await readFile(target, "utf8"), target) : null;
}

async function loadResultsFromSqlite(taskIds) {
  if (!databasePath || !await exists(databasePath)) return null;
  const require = createRequire(import.meta.url);
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch (error) {
    throw new Error(`SQLite evidence requires node --experimental-sqlite: ${error instanceof Error ? error.message : String(error)}`);
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)));
    const cutover = tables.has("domain_cutovers")
      ? database.prepare("SELECT phase,primary_source,watermark FROM domain_cutovers WHERE domain='workflow-runtime'").get()
      : null;
    const relationalPrimary = !!cutover &&
      ["relational_primary", "relational_only", "compatibility_removed"].includes(String(cutover.phase)) &&
      cutover.primary_source === "relational" &&
      typeof cutover.watermark === "string" && cutover.watermark.length > 0;
    const placeholders = taskIds.map(() => "?").join(",");
    if (relationalPrimary && tables.has("relational_agent_results")) {
      const rows = database.prepare(`SELECT result_id,task_id,agent_run_id,status,summary,output_json,artifact_refs_json,verification_json,error_code,created_at
        FROM relational_agent_results WHERE task_id IN (${placeholders}) ORDER BY created_at ASC,result_id ASC`).all(...taskIds);
      return {
        source: "sqlite_relational_primary_read_only",
        results: rows.map((row) => {
          const verification = parseJson(String(row.verification_json), `result ${row.result_id} verification_json`);
          const protocol = verification?.evidence?.dependency_protocol;
          return {
            result_id: String(row.result_id), task_id: String(row.task_id), agent_run_id: String(row.agent_run_id), status: String(row.status),
            summary: String(row.summary), output: parseJson(String(row.output_json), `result ${row.result_id} output_json`),
            artifact_refs: parseJson(String(row.artifact_refs_json), `result ${row.result_id} artifact_refs_json`), verification,
            error_code: row.error_code || null, created_at: String(row.created_at), schema_version: protocol?.schema_version,
            producer_node_id: protocol?.producer_node_id, producer_task_id: protocol?.producer_task_id,
            producer_result_id: protocol?.producer_result_id, typed_output: protocol?.typed_output,
            evidence_refs: protocol?.evidence_refs, state_revision: protocol?.state_revision, generated_at: protocol?.generated_at,
          };
        }),
      };
    }
    if (tables.has("json_records")) {
      const results = taskIds.flatMap((taskId) => database.prepare("SELECT json_text FROM json_records WHERE path LIKE ? ORDER BY path").all(`agent-results/${encodeURIComponent(taskId)}/%`)
        .map((row) => parseJson(String(row.json_text), `SQLite JSON result for ${taskId}`)));
      return {
        source: relationalPrimary ? "sqlite_json_kv_read_only_relational_table_unavailable" : "sqlite_json_kv_read_only",
        results,
      };
    }
    return { source: "sqlite_without_result_storage", results: [] };
  } finally {
    database.close();
  }
}

function latestByTask(results) {
  const byTask = new Map();
  for (const result of results) {
    const previous = byTask.get(result.task_id);
    if (!previous || String(previous.created_at).localeCompare(String(result.created_at)) <= 0) byTask.set(result.task_id, result);
  }
  return byTask;
}

function dependencyBundle(inputEvidence) {
  const value = inputEvidence?.inline_value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const bundle = value.dependency_results;
  return bundle && typeof bundle === "object" && !Array.isArray(bundle) ? bundle : null;
}

function isoMillis(value) {
  const millis = Date.parse(String(value || ""));
  return Number.isFinite(millis) ? millis : null;
}

function check(name, passed, detail) {
  return { name, passed: Boolean(passed), detail };
}

const sessionDetail = await getJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
const session = sessionDetail.session || sessionDetail;
const taskWorkspace = await loadTaskWorkspace();
const dagDetail = await getJson(`/api/agent-dags/${encodeURIComponent(dagId)}`);
const dag = dagDetail.dag;
if (!dag || !Array.isArray(dag.nodes)) throw new Error("Agent DAG response is missing dag.nodes.");
const events = (await getJson(`/api/agent-dags/${encodeURIComponent(dagId)}/events?limit=500`)).items || [];
const messages = (await getJson(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=500`)).items || [];

const joinNode = configuredJoinNodeId
  ? dag.nodes.find((node) => node.node_id === configuredJoinNodeId)
  : dag.nodes.find((node) => node.join_policy === "all" && Array.isArray(node.depends_on) && node.depends_on.length === 4);
if (!joinNode) throw new Error("Could not identify an all-join node with four dependencies. Set MY_MATE_UI_E2E_JOIN_NODE_ID.");
const branchNodes = joinNode.depends_on.map((nodeId) => dag.nodes.find((node) => node.node_id === nodeId)).filter(Boolean);
if (branchNodes.length !== 4) throw new Error("The selected join node does not resolve exactly four branch nodes.");

const taskIds = dag.nodes.map((node) => node.task_id).filter(Boolean);
const sqliteEvidence = await loadResultsFromSqlite(taskIds);
const jsonResults = sqliteEvidence === null ? await loadResultsFromJson(taskIds) : null;
const resultSource = sqliteEvidence?.source || (jsonResults ? "file_json_read_only" : "unavailable");
const results = sqliteEvidence?.results || jsonResults || [];
const latestResults = latestByTask(results);
const joinEvidence = await getJson(`/api/agent-dags/${encodeURIComponent(dagId)}/nodes/${encodeURIComponent(joinNode.node_id)}/evidence`);
const bundle = dependencyBundle(joinEvidence.input);
const bundleBytes = bundle ? Buffer.byteLength(JSON.stringify(bundle), "utf8") : null;
const bindings = joinNode.metadata?.dependency_result_bindings || {};

const branchRuns = (dagDetail.agent_runs || []).filter((run) => branchNodes.some((node) => node.node_id === run.node_run_id));
const branchTimes = branchRuns.map((run) => ({
  node_id: run.node_run_id,
  agent_run_id: run.agent_run_id,
  started_at: run.started_at,
  finished_at: run.finished_at,
  start_ms: isoMillis(run.started_at),
  finish_ms: isoMillis(run.finished_at),
}));
const starts = branchTimes.map((item) => item.start_ms).filter((value) => value !== null);
const finishes = branchTimes.map((item) => item.finish_ms).filter((value) => value !== null);
const latestStart = starts.length ? Math.max(...starts) : null;
const earliestFinish = finishes.length ? Math.min(...finishes) : null;
const earliestStart = starts.length ? Math.min(...starts) : null;
const parallelOverlapMs = latestStart !== null && earliestFinish !== null ? earliestFinish - latestStart : null;
const parallelStartSkewMs = latestStart !== null && earliestStart !== null ? latestStart - earliestStart : null;

const resultChecks = branchNodes.map((node) => {
  const result = latestResults.get(node.task_id) || null;
  const binding = bindings[node.node_id] || null;
  const bundled = Array.isArray(bundle?.dependencies)
    ? bundle.dependencies.find((dependency) => dependency?.node_id === node.node_id)?.result || null
    : null;
  return {
    node_id: node.node_id,
    task_id: node.task_id,
    result_id: result?.result_id || null,
    result_status: result?.status || null,
    result_state_revision: result?.state_revision ?? null,
    binding_result_id: binding?.result_id || null,
    binding_state_revision: binding?.state_revision ?? null,
    bundle_result_id: bundled?.result_id || null,
    checks: [
      check("completed_result", result?.status === "completed", { result_id: result?.result_id || null }),
      check("binding_matches_result", typeof binding?.result_id === "string" && binding.result_id.length > 0 && typeof result?.result_id === "string" && result.result_id.length > 0 && binding.result_id === result.result_id, { binding_result_id: binding?.result_id || null, result_id: result?.result_id || null }),
      check("binding_matches_result_revision", typeof binding?.result_id === "string" && binding.result_id.length > 0 && typeof result?.result_id === "string" && result.result_id.length > 0 && binding.state_revision !== undefined && result.state_revision !== undefined && binding.state_revision === result.state_revision, { binding_state_revision: binding?.state_revision ?? null, result_state_revision: result?.state_revision ?? null }),
      check("bundle_matches_result", typeof bundled?.result_id === "string" && bundled.result_id.length > 0 && typeof result?.result_id === "string" && result.result_id.length > 0 && bundled.result_id === result.result_id, { bundle_result_id: bundled?.result_id || null, result_id: result?.result_id || null }),
    ],
  };
});
const resultCheckEntries = resultChecks.flatMap((item) => item.checks.map((itemCheck) => ({
  ...itemCheck,
  name: `${item.node_id}:${itemCheck.name}`,
})));

const checks = [
  check("session_workspace", (session.workspace_id || "default") === expectedWorkspaceId, { expected: expectedWorkspaceId, actual: session.workspace_id || "default" }),
  check("task_workspace_project_binding", (taskWorkspace?.workspace_id || "default") === expectedWorkspaceId && (!expectedProjectId || taskWorkspace?.project_id === expectedProjectId), { expected_workspace_id: expectedWorkspaceId, actual_workspace_id: taskWorkspace?.workspace_id || null, expected_project_id: expectedProjectId, actual_project_id: taskWorkspace?.project_id || null }),
  check("dag_workspace", dag.workspace_id === expectedWorkspaceId, { expected: expectedWorkspaceId, actual: dag.workspace_id }),
  check("dag_session", dag.session_id === sessionId, { expected: sessionId, actual: dag.session_id }),
  check("four_completed_branches", branchNodes.length === 4 && branchNodes.every((node) => node.status === "completed"), branchNodes.map((node) => ({ node_id: node.node_id, status: node.status }))),
  check("parallel_branch_timing", branchRuns.length === 4 && parallelOverlapMs !== null && parallelOverlapMs >= 0, { branch_runs: branchTimes, start_skew_ms: parallelStartSkewMs, overlap_ms: parallelOverlapMs }),
  check("dependency_bundle_present", bundle !== null, { capture_status: joinEvidence.input?.capture_status || null }),
  check("dependency_bundle_32KiB", bundleBytes !== null && bundleBytes <= 32 * 1024, { bytes: bundleBytes, limit: 32 * 1024 }),
  check("four_dependency_bindings", Object.keys(bindings).length >= 4 && branchNodes.every((node) => bindings[node.node_id]?.result_id), { binding_node_ids: Object.keys(bindings) }),
  check("final_join_completed", joinNode.status === "completed", { node_id: joinNode.node_id, status: joinNode.status }),
  check("dag_completed", dag.status === "completed", { status: dag.status }),
  check("main_session_completed", session.status === "completed", { status: session.status }),
  check("single_orchestration_summary", messages.filter((message) => message.content?.orchestration_summary === true && message.content?.agent_dag_id === dagId).length === 1, { count: messages.filter((message) => message.content?.orchestration_summary === true && message.content?.agent_dag_id === dagId).length }),
  check("no_cancellation_event_after_session_switch", !events.some((event) => /cancelled|cancel/u.test(String(event.type))), { event_types: events.map((event) => event.type) }),
  ...resultCheckEntries,
];

const report = {
  title: "native UI E2E with local deterministic Provider",
  generated_at: new Date().toISOString(),
  collection_mode: "read_only",
  endpoints: [
    `GET /api/sessions/${sessionId}`,
    `GET /api/agent-dags/${dagId}`,
    `GET /api/agent-dags/${dagId}/events`,
    `GET /api/agent-dags/${dagId}/nodes/${joinNode.node_id}/evidence`,
    `GET /api/sessions/${sessionId}/messages`,
  ],
  result_source: resultSource,
  identifiers: { workspace_id: expectedWorkspaceId, project_id: expectedProjectId, session_id: sessionId, dag_id: dagId, join_node_id: joinNode.node_id },
  timing: { branch_runs: branchTimes, parallel_start_skew_ms: parallelStartSkewMs, parallel_overlap_ms: parallelOverlapMs },
  dependency_bundle: { bytes: bundleBytes, dependency_count: Array.isArray(bundle?.dependencies) ? bundle.dependencies.length : null },
  result_bindings: resultChecks.map(({ checks: _checks, ...item }) => item),
  event_types: events.map((event) => event.type),
  checks,
  passed: checks.every((item) => item.passed),
  scope_note: "This verifies native UI-created durable workflow evidence against a local deterministic Provider. It does not assess real-model quality.",
};

await mkdir(outputDir, { recursive: true });
const reportPath = path.join(outputDir, "backend-evidence.json");
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ report_path: reportPath, passed: report.passed, failed_checks: checks.filter((item) => !item.passed).map((item) => item.name) }));
if (!report.passed) process.exitCode = 1;

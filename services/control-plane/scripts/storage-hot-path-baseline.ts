import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

type BackendKind = "file-json" | "sqlite";

interface StorageMetricsSample {
  backend: string;
  operations: number;
  full_lists: number;
  paged_lists: number;
  directory_entries: number;
  index_rows: number;
  paths: number;
  records: number;
  json_bytes: number;
  payload_bytes: number;
  storage_duration_ms: number;
}

interface QuerySample {
  duration_ms: number;
  payload_bytes: number;
  storage: StorageMetricsSample;
}

interface QueryBaseline {
  sample_count: number;
  duration_ms: { p50: number; p95: number; max: number };
  payload_bytes: { p50: number; max: number };
  storage_p50: StorageMetricsSample;
  storage_max: StorageMetricsSample;
}

interface BackendBaseline {
  schema_version: 1;
  backend: BackendKind;
  node: string;
  platform: string;
  generated_at: string;
  fixture: {
    estimated_input_tokens: number;
    session_messages: number;
    workflow_runs: number;
    unrelated_workflow_runs: number;
    agent_runs: number;
    dag_events: number;
    agent_run_events: number;
    change_sets: number;
  };
  warmup_count: number;
  sample_count: number;
  queries: Record<string, QueryBaseline>;
  fixture_root?: string;
}

const scriptPath = fileURLToPath(import.meta.url);
const serviceRoot = path.resolve(path.dirname(scriptPath), "..");
const repoRoot = path.resolve(serviceRoot, "../..");

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
}

function rounded(value: number): number {
  return Number(value.toFixed(3));
}

function percentile(values: number[], ratio: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)] || 0;
}

function metricFields(header: string, storageDurationMs: number): StorageMetricsSample {
  const fields = Object.fromEntries(header.split(";").map((field) => field.split("=", 2)));
  const numeric = (name: string): number => Number(fields[name] || 0);
  return {
    backend: fields.backend || "none",
    operations: numeric("operations"),
    full_lists: numeric("full_lists"),
    paged_lists: numeric("paged_lists"),
    directory_entries: numeric("directory_entries"),
    index_rows: numeric("index_rows"),
    paths: numeric("paths"),
    records: numeric("records"),
    json_bytes: numeric("json_bytes"),
    payload_bytes: numeric("payload_bytes"),
    storage_duration_ms: rounded(storageDurationMs),
  };
}

function aggregateStorage(samples: StorageMetricsSample[], ratio: number): StorageMetricsSample {
  const value = (key: keyof Omit<StorageMetricsSample, "backend">): number =>
    rounded(percentile(samples.map((sample) => Number(sample[key])), ratio));
  return {
    backend: samples[0]?.backend || "none",
    operations: value("operations"),
    full_lists: value("full_lists"),
    paged_lists: value("paged_lists"),
    directory_entries: value("directory_entries"),
    index_rows: value("index_rows"),
    paths: value("paths"),
    records: value("records"),
    json_bytes: value("json_bytes"),
    payload_bytes: value("payload_bytes"),
    storage_duration_ms: value("storage_duration_ms"),
  };
}

function aggregate(samples: QuerySample[]): QueryBaseline {
  return {
    sample_count: samples.length,
    duration_ms: {
      p50: rounded(percentile(samples.map((sample) => sample.duration_ms), 0.5)),
      p95: rounded(percentile(samples.map((sample) => sample.duration_ms), 0.95)),
      max: rounded(Math.max(...samples.map((sample) => sample.duration_ms))),
    },
    payload_bytes: {
      p50: percentile(samples.map((sample) => sample.payload_bytes), 0.5),
      max: Math.max(...samples.map((sample) => sample.payload_bytes)),
    },
    storage_p50: aggregateStorage(samples.map((sample) => sample.storage), 0.5),
    storage_max: aggregateStorage(samples.map((sample) => sample.storage), 1),
  };
}

function isoAt(index: number): string {
  return new Date(Date.UTC(2026, 7, 16, 0, 0, index)).toISOString();
}

function testBinding() {
  return {
    schema_version: 2 as const,
    binding_id: "binding_storage_baseline",
    binding_mode: "pinned" as const,
    agent_id: "storage-baseline-agent",
    agent_version: 1,
    agent_name: "Storage Baseline Agent",
    agent_role: "worker" as const,
    provider_id: "provider_storage_baseline",
    provider_connection_id: "connection_storage_baseline",
    connection_revision: "revision_storage_baseline",
    model_deployment_id: "deployment_storage_baseline",
    model: "storage-baseline-model",
    system_prompt: "Measure storage hot paths.",
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
    skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: false },
    memory_policy: { enabled: false, automatic_recall: false, write_mode: "disabled" as const },
    context_policy: { compression_enabled: true, compression_threshold_percent: 80, max_continuation_rounds: 2 },
    runtime_policy: { runtime: "native" as const, sandbox: "auto" as const, timeout_seconds: 60 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    autonomy_ceiling: "assisted" as const,
    artifact_policy: {},
    delivery_policy: {},
    snapshot_digest: "storage-baseline-digest",
    created_at: "2026-08-16T00:00:00.000Z",
  };
}

async function runBackend(backend: BackendKind): Promise<BackendBaseline> {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), `my-mate-storage-baseline-${backend}-`));
  process.env.MY_MATE_DATA_DIR = fixtureRoot;
  process.env.MY_MATE_STORAGE_BACKEND = backend;
  process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
  process.env.MY_MATE_PROVIDER_SECRET_KEY = "storage-baseline-provider-secret-key";
  if (backend === "sqlite") {
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
    process.env.MY_MATE_SQLITE_PATH = path.join(fixtureRoot, "_storage", "baseline.sqlite3");
  }

  const config = await import("../src/config.js");
  const { createApp } = await import("../src/app.js");
  const { createAgentDag } = await import("../src/agent-orchestration-store.js");
  const { listAgentDagEvents } = await import("../src/agent-dag-event-store.js");
  const { listAgentRunEvents } = await import("../src/agent-run-event-store.js");
  const { listWorkflowAgentRuns } = await import("../src/agent-runtime-store.js");
  const { createSession } = await import("../src/session-store.js");
  const { listSessionMessagePage } = await import("../src/session-message-store.js");
  const { getJsonStorageBackend } = await import("../src/storage-backend.js");
  const { captureStorageQueryMetricsSync } = await import("../src/storage-query-metrics.js");

  const storage = getJsonStorageBackend();
  const binding = testBinding();
  const session = createSession({ title: "1M token storage baseline", created_by: "benchmark" });
  const unrelatedSession = createSession({ title: "Unrelated storage baseline", created_by: "benchmark" });
  const targetDags = [];
  for (let index = 0; index < 20; index += 1) {
    targetDags.push(createAgentDag({
      workspaceId: "default",
      sessionId: session.session_id,
      idempotencyKey: `storage-target-${index}`,
      title: `Target workflow ${index}`,
      objective: "Measure Workflow Run projection hot paths.",
      orchestratorBinding: binding,
      createdBy: "benchmark",
    }));
  }
  for (let index = 0; index < 80; index += 1) {
    createAgentDag({
      workspaceId: "default",
      sessionId: unrelatedSession.session_id,
      idempotencyKey: `storage-unrelated-${index}`,
      title: `Unrelated workflow ${index}`,
      objective: "Provide unrelated history for scan-volume measurement.",
      orchestratorBinding: binding,
      createdBy: "benchmark",
    });
  }

  const targetDag = targetDags.at(-1)!;
  const targetAgentRunId = "agent_run_storage_target_0000";
  const largeMessage = "x".repeat(8_000);
  storage.transaction!(() => {
    for (let index = 0; index < 500; index += 1) {
      const messageId = `msg_storage_${String(index).padStart(6, "0")}`;
      storage.writeJson(path.join(config.SESSION_MESSAGES_DIR, encodeURIComponent(session.session_id), `${messageId}.json`), {
        message_id: messageId,
        session_id: session.session_id,
        role: index % 2 === 0 ? "user" : "assistant",
        kind: "text",
        content: { text: `${index}:${largeMessage}` },
        created_at: isoAt(index),
        linked_run_id: null,
        linked_node_run_id: null,
      });
    }
    for (let index = 0; index < targetDags.length; index += 1) {
      const messageId = `msg_storage_summary_${String(index).padStart(3, "0")}`;
      storage.writeJson(path.join(config.SESSION_MESSAGES_DIR, encodeURIComponent(session.session_id), `${messageId}.json`), {
        message_id: messageId,
        session_id: session.session_id,
        role: "assistant",
        kind: "text",
        content: {
          text: `Workflow ${index} summary`,
          orchestration_summary: true,
          agent_dag_id: targetDags[index].dag_id,
          completion_contract: { status: "satisfied" },
          active_skills: [],
        },
        created_at: isoAt(600 + index),
        linked_run_id: null,
        linked_node_run_id: null,
      });
    }
    for (let index = 1; index <= 1_000; index += 1) {
      const suffix = String(index).padStart(10, "0");
      storage.writeJson(path.join(config.AGENT_DAG_EVENTS_DIR, encodeURIComponent(targetDag.dag_id), `${suffix}-dag-event-${suffix}.json`), {
        event_id: `dag-event-${suffix}`,
        workspace_id: "default",
        dag_id: targetDag.dag_id,
        sequence: index,
        type: "node.progressed",
        node_id: "node-storage-baseline",
        state_revision: index,
        payload: { index, text: "d".repeat(256) },
        idempotency_key: `dag-event-${suffix}`,
        created_at: isoAt(index),
      });
      storage.writeJson(path.join(config.AGENT_RUN_EVENTS_DIR, encodeURIComponent(targetAgentRunId), `${suffix}-agent-event-${suffix}.json`), {
        event_id: `agent-event-${suffix}`,
        workspace_id: "default",
        dag_id: targetDag.dag_id,
        node_id: "node-storage-baseline",
        task_id: "task-storage-baseline",
        agent_run_id: targetAgentRunId,
        child_session_id: null,
        orchestration_event_id: null,
        sequence: index,
        type: "agent.progress",
        status: "running",
        summary: `Progress ${index}`,
        payload: { index, text: "a".repeat(256) },
        idempotency_key: null,
        created_at: isoAt(index),
      });
    }
    for (let index = 0; index < 1_000; index += 1) {
      const relevant = index < 100;
      const agentRunId = relevant ? `agent_run_storage_target_${String(index).padStart(4, "0")}` : `agent_run_storage_other_${String(index).padStart(4, "0")}`;
      storage.writeJson(path.join(config.AGENT_RUNS_DIR, `${agentRunId}.json`), {
        agent_run_id: agentRunId,
        workspace_id: "default",
        kind: "workflow_node",
        status: "completed",
        binding_snapshot: binding,
        session_id: relevant ? session.session_id : unrelatedSession.session_id,
        workflow_run_id: relevant ? targetDag.dag_id : `unrelated-workflow-${index}`,
        node_run_id: null,
        schedule_id: null,
        schedule_run_id: null,
        parent_agent_run_id: null,
        attempt: 1,
        execution_origin: "initial",
        input_digest: null,
        output_digest: null,
        error_code: null,
        error_message: null,
        created_at: isoAt(index),
        started_at: isoAt(index),
        finished_at: isoAt(index + 1),
        metadata: {},
      });
    }
    for (let index = 0; index < 2_000; index += 1) {
      const relevant = index < 100;
      const changeSetId = `change_set_storage_${String(index).padStart(5, "0")}`;
      storage.writeJson(path.join(config.RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${changeSetId}.json`), {
        schema_version: 1,
        change_set_id: changeSetId,
        run_id: relevant ? targetAgentRunId : `unrelated-run-${index}`,
        node_run_id: relevant ? "node-storage-baseline" : `unrelated-node-${index}`,
        job_id: `job-${index}`,
        origin: "runtime",
        session_id: relevant ? session.session_id : unrelatedSession.session_id,
        workspace_binding_id: null,
        source_root: fixtureRoot,
        sandbox_root: fixtureRoot,
        status: "applied",
        changes: [],
        blocked_reason: null,
        created_at: isoAt(index),
        resolved_at: isoAt(index + 1),
        resolved_by: "benchmark",
        resolution_comment: null,
      });
    }
  });

  const directSample = <T>(callback: () => T): QuerySample => {
    const startedAt = performance.now();
    const observed = captureStorageQueryMetricsSync(callback);
    const durationMs = performance.now() - startedAt;
    const payloadBytes = Buffer.byteLength(JSON.stringify(observed.result), "utf8");
    return {
      duration_ms: rounded(durationMs),
      payload_bytes: payloadBytes,
      storage: {
        backend: observed.metrics.backend_kind || "none",
        operations: observed.metrics.operation_count,
        full_lists: observed.metrics.full_list_count,
        paged_lists: observed.metrics.paged_list_count,
        directory_entries: observed.metrics.directory_entries_examined,
        index_rows: observed.metrics.index_rows_returned,
        paths: observed.metrics.paths_returned,
        records: observed.metrics.json_records_read,
        json_bytes: observed.metrics.json_bytes_read,
        payload_bytes: payloadBytes,
        storage_duration_ms: observed.metrics.storage_duration_ms,
      },
    };
  };

  const coldAgentRun = directSample(() => listWorkflowAgentRuns("default", targetDag.dag_id));
  const directQueries: Record<string, QuerySample[]> = {
    agent_runs_cold_index: [coldAgentRun],
    agent_runs_warm_index: [],
    message_store_page: [],
    dag_event_store_page: [],
    agent_run_event_store_page: [],
  };
  for (let index = 0; index < 20; index += 1) {
    directQueries.agent_runs_warm_index.push(directSample(() => listWorkflowAgentRuns("default", targetDag.dag_id)));
    directQueries.message_store_page.push(directSample(() => listSessionMessagePage(session.session_id, { limit: 50 })));
    directQueries.dag_event_store_page.push(directSample(() => listAgentDagEvents({ workspaceId: "default", dagId: targetDag.dag_id, afterSequence: 900, limit: 50 })));
    directQueries.agent_run_event_store_page.push(directSample(() => listAgentRunEvents({ workspaceId: "default", agentRunId: targetAgentRunId, afterSequence: 900, limit: 50 })));
  }

  const app = createApp({ productIntelligenceWatchdog: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Storage baseline server did not bind a TCP port.");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const httpSample = async (endpoint: string): Promise<QuerySample> => {
    const startedAt = performance.now();
    const response = await fetch(`${baseUrl}${endpoint}`);
    const body = await response.text();
    const durationMs = performance.now() - startedAt;
    if (!response.ok) throw new Error(`${endpoint} returned ${response.status}: ${body.slice(0, 500)}`);
    const header = response.headers.get("x-my-mate-storage-query");
    if (!header) throw new Error(`${endpoint} did not expose x-my-mate-storage-query.`);
    const serverTiming = /storage;dur=([0-9.]+)/u.exec(response.headers.get("server-timing") || "");
    const payloadBytes = Buffer.byteLength(body, "utf8");
    return {
      duration_ms: rounded(durationMs),
      payload_bytes: payloadBytes,
      storage: metricFields(header, Number(serverTiming?.[1] || 0)),
    };
  };

  const endpoints: Record<string, string> = {
    session_messages_http: `/api/sessions/${encodeURIComponent(session.session_id)}/messages?limit=50`,
    workflow_run_list_http: `/api/sessions/${encodeURIComponent(session.session_id)}/workflow-runs?limit=10`,
    workflow_run_detail_http: `/api/sessions/${encodeURIComponent(session.session_id)}/workflow-runs/${encodeURIComponent(targetDag.dag_id)}`,
    workflow_activity_http: `/api/sessions/${encodeURIComponent(session.session_id)}/workflow-runs/${encodeURIComponent(targetDag.dag_id)}/events?limit=100`,
    agent_run_events_http: `/api/agent-runs/${encodeURIComponent(targetAgentRunId)}/events?after_sequence=900&limit=50`,
  };
  const httpQueries: Record<string, QuerySample[]> = Object.fromEntries(Object.keys(endpoints).map((name) => [name, []]));
  try {
    for (let index = 0; index < 3; index += 1) {
      for (const endpoint of Object.values(endpoints)) await httpSample(endpoint);
    }
    for (let index = 0; index < 20; index += 1) {
      for (const [name, endpoint] of Object.entries(endpoints)) {
        httpQueries[name].push(await httpSample(endpoint));
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const queries = Object.fromEntries(
    [...Object.entries(directQueries), ...Object.entries(httpQueries)].map(([name, samples]) => [name, aggregate(samples)]),
  );
  const result: BackendBaseline = {
    schema_version: 1,
    backend,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    generated_at: new Date().toISOString(),
    fixture: {
      estimated_input_tokens: 1_000_000,
      session_messages: 520,
      workflow_runs: 20,
      unrelated_workflow_runs: 80,
      agent_runs: 1_000,
      dag_events: 1_000,
      agent_run_events: 1_000,
      change_sets: 2_000,
    },
    warmup_count: 3,
    sample_count: 20,
    queries,
    fixture_root: fixtureRoot,
  };
  return result;
}

function removeFixtureAfterChildExit(filePath: string): void {
  const baseline = JSON.parse(fs.readFileSync(filePath, "utf8")) as BackendBaseline;
  const resolvedFixture = baseline.fixture_root ? path.resolve(baseline.fixture_root) : "";
  const resolvedTemp = path.resolve(os.tmpdir());
  if (
    !resolvedFixture.startsWith(`${resolvedTemp}${path.sep}`) ||
    !path.basename(resolvedFixture).startsWith("my-mate-storage-baseline-")
  ) {
    throw new Error(`Refusing to remove unexpected storage baseline fixture: ${resolvedFixture || "missing"}`);
  }
  fs.rmSync(resolvedFixture, { recursive: true, force: true });
  delete baseline.fixture_root;
  fs.writeFileSync(filePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
}

function comparisonMarkdown(fileJson: BackendBaseline, sqlite: BackendBaseline): string {
  const queryNames = Object.keys(fileJson.queries);
  const sessionChangeSetIndexActive = fileJson.queries.workflow_run_detail_http.storage_p50.directory_entries < 1_000;
  const rows = queryNames.map((name) => {
    const file = fileJson.queries[name];
    const db = sqlite.queries[name];
    const ratio = db.duration_ms.p95 > 0 ? file.duration_ms.p95 / db.duration_ms.p95 : 0;
    return `| ${name} | ${file.duration_ms.p50.toFixed(2)} | ${file.duration_ms.p95.toFixed(2)} | ${db.duration_ms.p50.toFixed(2)} | ${db.duration_ms.p95.toFixed(2)} | ${ratio.toFixed(2)}x | ${file.storage_p50.directory_entries} | ${db.storage_p50.index_rows} |`;
  });
  return `# Phase B Event Hot-path Baseline\n\n` +
    `生成时间：${new Date().toISOString()}  \n` +
    `范围：RS-P1-01；不切换默认存储，不删除 compatibility。  \n` +
    `Fixture：约 1,000,000 input tokens、520 messages、100 Workflow Runs、1,000 AgentRuns、各 1,000 DAG/AgentRun events、2,000 Change Sets。  \n` +
    `方法：HTTP 查询 3 次 warmup + 20 次采样；AgentRun cold index 单次，warm index 20 次。\n\n` +
    `| Query | file p50 ms | file p95 ms | SQLite p50 ms | SQLite p95 ms | p95 file/SQLite | file entries scanned p50 | SQLite index rows p50 |\n` +
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n` +
    `${rows.join("\n")}\n\n` +
    `## 判定\n\n` +
    `- file-json 的分页返回量有界，但目录扫描量仍随单目录历史总量增长。\n` +
    `- SQLite 的分页查询由索引和 LIMIT 约束；index rows 是返回的索引记录数，不伪装为物理 B-tree page scan。\n` +
    (sessionChangeSetIndexActive
      ? `- Session Change Set 索引已生效：详情查询不再扫描 2,000 条全局 Change Set；Workflow Run list 剩余主要扫描来自每个 Run 重复查找 aggregation summary。\n`
      : `- Workflow Run list/detail/activity 仍读取全量 Change Set；这是 RS-P1-01 基线后的第一优先优化点。\n`) +
    `- AgentRun 内存索引只在 cold build 扫描全部 AgentRun；warm query 只读取目标 Workflow 的记录。\n` +
    `- SQLite Node helper 需要 Node 22 的 --experimental-sqlite；默认存储切换仍留给 RS-P1-02 的安装与迁移门禁。\n`;
}

async function main(): Promise<void> {
  const childBackend = argument("--backend-child") as BackendKind | null;
  const childOutput = argument("--output");
  if (childBackend) {
    if (!childOutput || !["file-json", "sqlite"].includes(childBackend)) throw new Error("Invalid storage baseline child arguments.");
    const result = await runBackend(childBackend);
    fs.writeFileSync(childOutput, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    return;
  }

  const evidenceDir = path.resolve(argument("--evidence-dir") || path.join(
    repoRoot,
    "docs",
    "evidence",
    "phase-b-hot-path-baseline-20260816-r1",
  ));
  fs.mkdirSync(evidenceDir, { recursive: true });
  for (const name of ["file-json.json", "sqlite.json", "comparison.json", "regression-report.md", "manifest.json"]) {
    fs.rmSync(path.join(evidenceDir, name), { force: true });
  }
  for (const backend of ["file-json", "sqlite"] satisfies BackendKind[]) {
    const output = path.join(evidenceDir, `${backend}.json`);
    const args = [
      ...(backend === "sqlite" ? ["--experimental-sqlite"] : []),
      "--import",
      "tsx",
      scriptPath,
      "--backend-child",
      backend,
      "--output",
      output,
    ];
    const child = spawnSync(process.execPath, args, {
      cwd: serviceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    if (child.status !== 0) {
      throw new Error(`${backend} baseline failed: ${child.stderr || child.stdout || `exit ${child.status}`}`);
    }
    removeFixtureAfterChildExit(output);
  }
  const fileJson = JSON.parse(fs.readFileSync(path.join(evidenceDir, "file-json.json"), "utf8")) as BackendBaseline;
  const sqlite = JSON.parse(fs.readFileSync(path.join(evidenceDir, "sqlite.json"), "utf8")) as BackendBaseline;
  const comparison = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    queries: Object.fromEntries(Object.keys(fileJson.queries).map((name) => {
      const file = fileJson.queries[name];
      const db = sqlite.queries[name];
      return [name, {
        file_json_p95_ms: file.duration_ms.p95,
        sqlite_p95_ms: db.duration_ms.p95,
        file_to_sqlite_p95_ratio: rounded(db.duration_ms.p95 > 0 ? file.duration_ms.p95 / db.duration_ms.p95 : 0),
        file_json_directory_entries_p50: file.storage_p50.directory_entries,
        sqlite_index_rows_p50: db.storage_p50.index_rows,
        payload_bytes_p50: file.payload_bytes.p50,
      }];
    })),
  };
  fs.writeFileSync(path.join(evidenceDir, "comparison.json"), `${JSON.stringify(comparison, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(evidenceDir, "regression-report.md"), comparisonMarkdown(fileJson, sqlite), "utf8");
  fs.writeFileSync(path.join(evidenceDir, "manifest.json"), `${JSON.stringify({
    schema_version: 1,
    generated_at: new Date().toISOString(),
    command: "npm --prefix services/control-plane run storage:baseline",
    files: ["file-json.json", "sqlite.json", "comparison.json", "regression-report.md"],
    default_storage_changed: false,
    compatibility_removed: false,
  }, null, 2)}\n`, "utf8");
  process.stdout.write(`${evidenceDir}\n`);
}

await main();

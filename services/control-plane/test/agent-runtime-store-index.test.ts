import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  checkAgentRunLookupIndex,
  createAgentRun,
  listAgentRuns,
  listWorkflowAgentRuns,
  rebuildAgentRunLookupIndex,
} from "../src/agent-runtime-store.js";
import { AGENT_RUNS_DIR, DATA_DIR, overrideDataDir } from "../src/config.js";
import {
  getJsonStorageBackend,
  setJsonStorageBackend,
  type JsonStorageBackend,
} from "../src/storage-backend.js";
import type { AgentBindingSnapshot } from "../src/types.js";

// Counting in-memory backend: identical file/dir semantics to the store's
// file-json backend, but tracks readJson/listJsonFiles invocations so the test
// can assert that listAgentRuns reads are scoped to the requested workspace
// rather than the global run history.
class CountingJsonStorageBackend implements JsonStorageBackend {
  readonly kind = "counting-test";

  private readonly dirs = new Set<string>();
  private readonly files = new Map<string, unknown>();
  reads = 0;
  lists = 0;

  private resolve(filePath: string): string {
    return path.resolve(filePath);
  }

  ensureDir(dirPath: string): void {
    let current = path.resolve(dirPath);
    while (!this.dirs.has(current)) {
      this.dirs.add(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  exists(filePath: string): boolean {
    return this.files.has(this.resolve(filePath));
  }

  listDirs(dirPath: string): string[] {
    const resolvedDir = path.resolve(dirPath);
    this.ensureDir(resolvedDir);
    return [...this.dirs]
      .filter((candidate) => path.dirname(candidate) === resolvedDir && candidate !== resolvedDir)
      .sort((a, b) => a.localeCompare(b));
  }

  listJsonFiles(dirPath: string): string[] {
    const resolvedDir = path.resolve(dirPath);
    this.ensureDir(resolvedDir);
    this.lists += 1;
    const prefix = `${resolvedDir}${path.sep}`;
    return [...this.files.keys()]
      .filter((filePath) => path.dirname(filePath) === resolvedDir && filePath.startsWith(prefix))
      .sort((a, b) => a.localeCompare(b));
  }

  listJsonFilesPage(dirPath: string, options: { afterName?: string; limit?: number; descending?: boolean } = {}): string[] {
    const afterName = options.afterName || "";
    const descending = options.descending === true;
    const limit = Math.max(1, Number(options.limit) || 250);
    return this.listJsonFiles(dirPath)
      .filter((file) => descending || path.basename(file) > afterName)
      .sort((left, right) => (descending ? right.localeCompare(left) : left.localeCompare(right)))
      .slice(0, limit);
  }

  readJson<T>(filePath: string): T {
    this.reads += 1;
    const value = this.files.get(this.resolve(filePath));
    if (value === undefined) {
      throw new Error(`Missing JSON fixture for ${filePath}`);
    }
    return structuredClone(value) as T;
  }

  writeJson(filePath: string, data: unknown): void {
    const resolvedPath = this.resolve(filePath);
    this.ensureDir(path.dirname(resolvedPath));
    this.files.set(resolvedPath, structuredClone(data));
  }

  removeJson(filePath: string): void {
    this.files.delete(this.resolve(filePath));
  }
}

function testBinding(): AgentBindingSnapshot {
  return {
    schema_version: 2,
    binding_id: "binding_index_test",
    binding_mode: "pinned",
    agent_id: "index-test-agent",
    agent_version: 1,
    agent_name: "Index Test Agent",
    agent_role: "worker",
    provider_id: "provider_index_test",
    provider_connection_id: "connection_index_test",
    connection_revision: "revision_index_test",
    model_deployment_id: "deployment_index_test",
    model: "index-test-model",
    system_prompt: "Test index.",
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
    skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: false },
    memory_policy: { enabled: false, automatic_recall: false, write_mode: "disabled" },
    context_policy: { compression_enabled: true, compression_threshold_percent: 80, max_continuation_rounds: 2 },
    runtime_policy: { runtime: "native", sandbox: "auto", timeout_seconds: 60 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    autonomy_ceiling: "assisted",
    artifact_policy: {},
    delivery_policy: {},
    snapshot_digest: "index-test-digest",
    created_at: new Date().toISOString(),
  };
}

test("listAgentRuns reads are scoped to the requested workspace, not the global run history", () => {
  const previousBackend = getJsonStorageBackend();
  const backend = new CountingJsonStorageBackend();
  setJsonStorageBackend(backend);

  try {
    const runsA = 60;
    const runsB = 40;

    for (let index = 0; index < runsA; index += 1) {
      createAgentRun({ workspaceId: "a", kind: "delegation", bindingSnapshot: testBinding() });
    }
    for (let index = 0; index < runsB; index += 1) {
      createAgentRun({ workspaceId: "b", kind: "delegation", bindingSnapshot: testBinding() });
    }

    // Seeding writes without reading, so the read counter should still be clean.
    assert.equal(backend.reads, 0);

    // First call lazily builds the workspace index with a single full scan
    // (one read per run across both workspaces), then lists workspace "a".
    listAgentRuns("a");
    const readsAfterWarm = backend.reads;

    // Subsequent calls must only touch the requested workspace's runs.
    const runs = listAgentRuns("a");
    const readsAfterSecond = backend.reads;

    assert.equal(runs.length, runsA);
    assert.ok(runs.every((run) => run.workspace_id === "a"));
    // The key regression guard: a cached-index read touches runsA files, not
    // the full runsA + runsB history.
    assert.equal(readsAfterSecond - readsAfterWarm, runsA);
  } finally {
    setJsonStorageBackend(previousBackend);
  }
});

test("AgentRun workspace index is rebuilt when the backend or data root changes", () => {
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const backendA = new CountingJsonStorageBackend();
  const backendB = new CountingJsonStorageBackend();
  const rootBase = path.join(previousDataDir, "agent-run-index-root-switch-test");

  try {
    setJsonStorageBackend(backendA);
    overrideDataDir(path.join(rootBase, "a"));
    const runA = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: testBinding() });
    assert.deepEqual(listAgentRuns("default").map((run) => run.agent_run_id), [runA.agent_run_id]);

    overrideDataDir(path.join(rootBase, "b"));
    const runB = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: testBinding() });
    assert.deepEqual(
      listAgentRuns("default").map((run) => run.agent_run_id),
      [runB.agent_run_id],
      "switching AGENT_RUNS_DIR must not retain paths from the previous data root",
    );

    setJsonStorageBackend(backendB);
    const runC = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: testBinding() });
    assert.deepEqual(
      listAgentRuns("default").map((run) => run.agent_run_id),
      [runC.agent_run_id],
      "switching the storage backend must not retain paths from the previous backend",
    );
  } finally {
    overrideDataDir(previousDataDir);
    setJsonStorageBackend(previousBackend);
  }
});

test("Workflow AgentRun reads touch only the selected DAG after the shared index is warm", () => {
  const previousBackend = getJsonStorageBackend();
  const backend = new CountingJsonStorageBackend();
  setJsonStorageBackend(backend);

  try {
    for (let index = 0; index < 50; index += 1) {
      createAgentRun({
        workspaceId: "default",
        kind: "workflow_node",
        bindingSnapshot: testBinding(),
        workflowRunId: index < 3 ? "dag-selected" : `dag-other-${index}`,
        nodeRunId: `node-${index}`,
      });
    }

    listAgentRuns("default");
    const readsAfterWarm = backend.reads;
    const selected = listWorkflowAgentRuns("default", "dag-selected");
    const readsAfterSelected = backend.reads;

    assert.equal(selected.length, 3);
    assert.ok(selected.every((run) => run.workflow_run_id === "dag-selected"));
    assert.equal(readsAfterSelected - readsAfterWarm, 3);
  } finally {
    setJsonStorageBackend(previousBackend);
  }
});

test("AgentRun lookup consistency detects out-of-band records and rebuilds the derived index", () => {
  const previousBackend = getJsonStorageBackend();
  const backend = new CountingJsonStorageBackend();
  setJsonStorageBackend(backend);

  try {
    const first = createAgentRun({
      workspaceId: "default",
      kind: "workflow_node",
      bindingSnapshot: testBinding(),
      workflowRunId: "dag-index-rebuild",
      nodeRunId: "node-first",
    });
    listAgentRuns("default");
    backend.writeJson(path.join(AGENT_RUNS_DIR, "agent-run-out-of-band.json"), {
      ...first,
      agent_run_id: "agent-run-out-of-band",
      node_run_id: "node-second",
      created_at: "2026-08-17T00:00:01.000Z",
      started_at: "2026-08-17T00:00:01.000Z",
    });

    assert.equal(checkAgentRunLookupIndex().ok, false);
    assert.equal(rebuildAgentRunLookupIndex().records, 2);
    assert.equal(checkAgentRunLookupIndex().ok, true);
    assert.deepEqual(
      listWorkflowAgentRuns("default", "dag-index-rebuild").map((run) => run.agent_run_id).sort(),
      ["agent-run-out-of-band", first.agent_run_id].sort(),
    );
  } finally {
    setJsonStorageBackend(previousBackend);
  }
});

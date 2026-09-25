import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { appendAgentDagEvent, listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { acquireAgentDagLease, getAgentDagFencingToken, getAgentDagLease, reclaimExpiredAgentDagLease, releaseAgentDagLease, renewAgentDagLease } from "../src/agent-dag-lease-store.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { createAgentDag, getAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive, withWorkflowRuntimeRelationalTransaction } from "../src/relational/workflow/primary-store.js";
import { resetTestRoot } from "./helpers.js";

const TEST_LEASE_TTL_MS = 30_000;

function fenceFor(lease: { lease_id: string; fencing_token: number }) {
  return { lease_id: lease.lease_id, fencing_token: lease.fencing_token };
}

function leaseMirrorPath(dagId: string): string {
  return path.join(process.env.MY_MATE_DATA_DIR!, "agent-dag-leases", "default", `${encodeURIComponent(dagId)}.json`);
}

function leaseCoordinatorPath(): string {
  return path.join(process.env.MY_MATE_DATA_DIR!, "agent-dag-leases", ".lease-coordination.sqlite3");
}

function expireLease(lease: { workspace_id: string; dag_id: string; expires_at: string }) {
  const expired = { ...lease, expires_at: new Date(0).toISOString() };
  fs.writeFileSync(leaseMirrorPath(lease.dag_id), `${JSON.stringify(expired)}\n`);
  const coordinator = openRelationalDatabase(leaseCoordinatorPath());
  try {
    const updated = coordinator.prepare("UPDATE agent_dag_file_leases SET lease_json=? WHERE workspace_id=? AND dag_id=?")
      .run(JSON.stringify(expired), lease.workspace_id, lease.dag_id) as { changes?: number };
    assert.equal(Number(updated.changes || 0), 1);
  } finally {
    coordinator.close();
  }
  assert.equal(getAgentDagLease(lease.workspace_id, lease.dag_id)?.expires_at, expired.expires_at);
}

function readLeaseInFreshProcess(dagId: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = path.join(serviceRoot, "test", "fixtures", "agent-dag-lease-race-worker.ts");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", fixture, dagId, "0", "read"], {
      cwd: serviceRoot,
      env: { ...process.env, MY_MATE_DATA_DIR: process.env.MY_MATE_DATA_DIR!, MY_MATE_STORAGE_BACKEND: "file-json" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function setupBinding() {
  const connection = upsertProviderConnection({
    connection_id: "lease-fence-provider",
    name: "Lease Fence Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["lease-fence-model"],
    default_model: "lease-fence-model",
    api_key: "lease-fence-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "lease-fence-model",
  });
  upsertAgentDefinition({
    agentId: "lease-fence-orchestrator",
    name: "Lease Fence Orchestrator",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "lease-fence-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: "lease-fence-orchestrator" });
}

test("a fenced terminal event rolls back its primary snapshot and terminal write runs once", () => {
  resetTestRoot();
  process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
  process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  const binding = setupBinding();
  const session = createSession({ title: "Atomic terminal fence", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "atomic-terminal-fence",
    title: "Atomic terminal fence",
    objective: "Rollback a fenced terminal event",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  dag.status = "ready";
  saveAgentDag(dag);
  const cutover = runRelationalCutover({
    databasePath: process.env.MY_MATE_SQLITE_PATH,
    dataDir: process.env.MY_MATE_DATA_DIR!,
    domains: ["workflow-runtime"],
    targetPhase: "relational_primary",
    updatedBy: "atomic-terminal-fence-test",
    runtimeCapabilities: {
      "workflow-runtime": {
        reader: true,
        writer: true,
        isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
        evidence: "terminal snapshot and event rollback regression",
      },
    },
  });
  assert.equal(cutover.domains[0]?.phase, "relational_primary");
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "terminal-writer", ttlMs: 10_000 });
  assert.ok(lease);
  dag.status = "running";
  saveAgentDag(dag, { fence: fenceFor(lease) });
  let terminalWriteCalls = 0;
  const terminalWrite = () => {
    terminalWriteCalls += 1;
    dag.status = "completed";
    dag.updated_at = new Date().toISOString();
    saveAgentDag(dag, { fence: fenceFor(lease) });
    appendAgentDagEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: dag.state_revision,
      type: "run.completed",
      payload: { status: dag.status },
      idempotencyKey: "run.completed:forced-fence",
      fence: { lease_id: "wrong-lease", fencing_token: lease.fencing_token },
    });
    return true;
  };
  assert.throws(() => {
    if (withWorkflowRuntimeRelationalTransaction(terminalWrite) !== true) terminalWrite();
  }, (error: unknown) => (error as { code?: string })?.code === "agent_dag_lease_fenced");
  assert.equal(terminalWriteCalls, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "running");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.completed"), false);
  assert.equal(releaseAgentDagLease(lease), true);
});

test("a newer DAG lease fences stale state and event writes", async () => {
  resetTestRoot();
  const binding = setupBinding();
  const session = createSession({ title: "Lease fencing", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "lease-fencing",
    title: "Lease fencing",
    objective: "Reject a late runner write",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const first = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "first", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(first);
  saveAgentDag({ ...dag, state: { owner: "first" } }, { fence: fenceFor(first) });
  appendAgentDagEvent({
    workspaceId: "default",
    dagId: dag.dag_id,
    nodeId: dag.dag_id,
    stateRevision: 0,
    type: "node.started",
    payload: { owner: "first" },
    idempotencyKey: "fence:first",
    fence: fenceFor(first),
  });

  expireLease(first);
  const second = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "second", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(second);
  assert.ok(second.fencing_token > first.fencing_token);
  saveAgentDag({ ...dag, state: { owner: "second" } }, { fence: fenceFor(second) });
  assert.throws(
    () => saveAgentDag({ ...dag, state: { owner: "stale-first" } }, { fence: fenceFor(first) }),
    /fenced/u,
  );
  assert.throws(
    () => appendAgentDagEvent({
      workspaceId: "default",
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: 0,
      type: "node.failed",
      payload: { owner: "stale-first" },
      idempotencyKey: "fence:stale-first",
      fence: fenceFor(first),
    }),
    /fenced/u,
  );
  assert.equal(releaseAgentDagLease(second), true);
});

test("a newer lease fences a stale terminal event replay", async () => {
  resetTestRoot();
  const binding = setupBinding();
  const session = createSession({ title: "Terminal replay fencing", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "terminal-replay-fencing",
    title: "Terminal replay fencing",
    objective: "Do not publish a terminal event from a fenced runner.",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const first = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "first", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(first);
  const ready = saveAgentDag({ ...dag, status: "ready" });
  const running = saveAgentDag({ ...ready, status: "running" }, { fence: fenceFor(first) });
  const completed = saveAgentDag({ ...running, status: "completed" }, { fence: fenceFor(first) });

  expireLease(first);
  const second = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "recovery", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(second);
  appendAgentDagEvent({
    workspaceId: "default",
    dagId: dag.dag_id,
    nodeId: dag.dag_id,
    stateRevision: completed.state_revision,
    type: "run.completed",
    payload: { status: "completed" },
    idempotencyKey: "run.completed:recovery",
    fence: fenceFor(second),
  });
  assert.throws(
    () => appendAgentDagEvent({
      workspaceId: "default",
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: completed.state_revision,
      type: "run.completed",
      payload: { status: "completed", stale: true },
      idempotencyKey: "run.completed:stale",
      fence: fenceFor(first),
    }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_lease_fenced",
  );
  assert.deepEqual(
    listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.completed").map((event) => event.idempotency_key),
    ["run.completed:recovery"],
  );
  assert.equal(releaseAgentDagLease(second), true);
});

test("a running DAG rejects state writes that do not present its active fence", () => {
  resetTestRoot();
  const binding = setupBinding();
  const session = createSession({ title: "Required lease fence", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "required-lease-fence",
    title: "Required lease fence",
    objective: "Reject an unfenced write while execution owns the DAG",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "runner" });
  assert.ok(lease);
  const ready = saveAgentDag({ ...dag, status: "ready" });
  const running = saveAgentDag({ ...ready, status: "running" }, { fence: fenceFor(lease) });

  assert.throws(
    () => saveAgentDag({ ...running, state: { overwritten: true } }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_fence_required",
  );
  assert.equal(releaseAgentDagLease(lease), true);
});

test("a DAG entering running requires its active lease fence", () => {
  resetTestRoot();
  const binding = setupBinding();
  const session = createSession({ title: "Running transition fence", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "running-transition-fence",
    title: "Running transition fence",
    objective: "Reject an unfenced transition into running",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const ready = saveAgentDag({ ...dag, status: "ready" });
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "runner" });
  assert.ok(lease);

  assert.throws(
    () => saveAgentDag({ ...ready, status: "running" }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_fence_required",
  );
  assert.equal(releaseAgentDagLease(lease), true);
});

test("a released newer lease still fences an older runner's unfenced late write", async () => {
  resetTestRoot();
  const binding = setupBinding();
  const session = createSession({ title: "Released lease fencing", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "released-lease-fencing",
    title: "Released lease fencing",
    objective: "Reject an old runner after recovery releases its lease",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const first = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "first", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(first);
  const ready = saveAgentDag({ ...dag, status: "ready" });
  const running = saveAgentDag({ ...ready, status: "running" }, { fence: fenceFor(first) });
  expireLease(first);
  const second = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "recovery", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(second);
  saveAgentDag({ ...running, status: "ready" }, { recovery: true, fence: fenceFor(second) });
  assert.equal(releaseAgentDagLease(second), true);

  assert.throws(
    () => saveAgentDag({ ...running, state: { stale_owner: true } }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_lease_fenced",
  );
});

test("renewAgentDagLease renews an active lease in place", () => {
  resetTestRoot();
  const dagId = "renew-active";
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "runner", ttlMs: 10_000 });
  assert.ok(lease);
  const result = renewAgentDagLease(lease!, 10_000);
  assert.ok(result.ok);
  assert.equal(result.lease.lease_id, lease!.lease_id);
  assert.equal(result.lease.fencing_token, lease!.fencing_token);
  assert.equal(releaseAgentDagLease(result.lease), true);
});

test("renewAgentDagLease reports mismatch after a newer owner fences the lease", async () => {
  resetTestRoot();
  const dagId = "renew-mismatch";
  const first = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "first", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(first);
  expireLease(first);
  const second = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "second", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(second);
  assert.ok(second.fencing_token > first.fencing_token);

  const result = renewAgentDagLease(first!, 1_000);
  assert.deepEqual(result, { ok: false, reason: "mismatch" });
  assert.equal(releaseAgentDagLease(second), true);
});

test("renewAgentDagLease reports unreadable after the lease is reclaimed", async () => {
  resetTestRoot();
  const dagId = "renew-unreadable";
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "runner", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(lease);
  expireLease(lease);
  assert.equal(reclaimExpiredAgentDagLease("default", dagId), true);
  const result = renewAgentDagLease(lease!, 1_000);
  assert.deepEqual(result, { ok: false, reason: "mismatch" });
});

test("separate processes atomically claim one expired file-json DAG lease", async () => {
  resetTestRoot();
  const dagId = "file-json-cross-process-race";
  const expired = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "expired", ttlMs: TEST_LEASE_TTL_MS });
  assert.ok(expired);
  expireLease(expired);
  const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = path.join(serviceRoot, "test", "fixtures", "agent-dag-lease-race-worker.ts");
  const startAt = Date.now() + 300;
  const claim = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", fixture, dagId, String(startAt)], {
      cwd: serviceRoot,
      env: { ...process.env, MY_MATE_DATA_DIR: process.env.MY_MATE_DATA_DIR!, MY_MATE_STORAGE_BACKEND: "file-json" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  const [first, second] = await Promise.all([claim(), claim()]);
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
  const claims = [first, second].map(({ stdout }) => {
    const line = stdout.split(/\r?\n/u).reverse().find((value) => value.trim().startsWith("{") || value.trim() === "null");
    assert.ok(line, stdout);
    return JSON.parse(line) as { owner: string; token: number } | null;
  });
  assert.equal(claims.filter(Boolean).length, 1);
  assert.ok(claims.find(Boolean)!.token > expired!.fencing_token);
});

test("a fresh process reads the sidecar instead of a stale lease mirror", async () => {
  resetTestRoot();
  const dagId = "authoritative-sidecar-read";
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "authoritative", ttlMs: 10_000 });
  assert.ok(lease);
  fs.writeFileSync(leaseMirrorPath(dagId), `${JSON.stringify({ ...lease, lease_id: "stale-mirror", fencing_token: 99 })}\n`);

  const child = await readLeaseInFreshProcess(dagId);
  assert.equal(child.code, 0, `${child.stdout}\n${child.stderr}`);
  const line = child.stdout.split(/\r?\n/u).find((value) => value.trim().startsWith("{"));
  assert.ok(line, child.stdout);
  assert.deepEqual(JSON.parse(line), { lease_id: lease.lease_id, token: lease.fencing_token, fence: lease.fencing_token });
});

test("an existing coordinator imports a legacy lease for a different DAG", () => {
  resetTestRoot();
  const legacyDagId = "legacy-after-coordinator";
  const timestamp = new Date().toISOString();
  const legacy = {
    schema_version: 1 as const,
    lease_id: "legacy-lease",
    fencing_token: 7,
    workspace_id: "default",
    dag_id: legacyDagId,
    owner_id: "legacy-owner",
    acquired_at: timestamp,
    heartbeat_at: timestamp,
    expires_at: new Date(Date.now() + 10_000).toISOString(),
    status: "active" as const,
    cancel_requested_at: null,
    cancel_reason: null,
  };
  fs.mkdirSync(path.dirname(leaseMirrorPath(legacyDagId)), { recursive: true });
  fs.writeFileSync(leaseMirrorPath(legacyDagId), `${JSON.stringify(legacy)}\n`);
  assert.ok(acquireAgentDagLease({ workspaceId: "default", dagId: "creates-coordinator", ownerId: "other", ttlMs: 10_000 }));

  assert.deepEqual(getAgentDagLease("default", legacyDagId), legacy);
  assert.equal(getAgentDagFencingToken("default", legacyDagId), legacy.fencing_token);
});

test("a corrupt coordinator never falls back to its lease mirror", () => {
  resetTestRoot();
  const dagId = "corrupt-coordinator";
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "owner", ttlMs: 10_000 });
  assert.ok(lease);
  fs.writeFileSync(leaseCoordinatorPath(), "not a sqlite database");

  assert.throws(() => getAgentDagLease("default", dagId), /lease coordinator is unreadable/u);
  assert.throws(() => getAgentDagFencingToken("default", dagId), /lease coordinator is unreadable/u);
});

test("a corrupt sidecar lease record cannot be overwritten or fenced as generation zero", () => {
  resetTestRoot();
  const dagId = "corrupt-coordinator-record";
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "owner", ttlMs: 10_000 });
  assert.ok(lease);
  const coordinator = openRelationalDatabase(leaseCoordinatorPath());
  try {
    coordinator.prepare("UPDATE agent_dag_file_leases SET lease_json=? WHERE workspace_id=? AND dag_id=?").run("{", "default", dagId);
  } finally {
    coordinator.close();
  }

  assert.throws(() => getAgentDagLease("default", dagId), /lease coordinator is unreadable/u);
  assert.throws(() => getAgentDagFencingToken("default", dagId), /lease coordinator is unreadable/u);
  assert.throws(() => acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "replacement", ttlMs: 10_000 }), /lease coordinator is unreadable/u);
});

test("a failed acquire while another owner holds the lease does not advance the fence token", () => {
  resetTestRoot();
  const dagId = "acquire-no-fence-bump";
  const first = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "first", ttlMs: 10_000 });
  assert.ok(first);
  assert.equal(getAgentDagFencingToken("default", dagId), first.fencing_token);

  // The second acquire must fail while the first lease is active, and must not
  // advance the persisted fencing generation.
  assert.equal(acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: "second", ttlMs: 10_000 }), null);
  assert.equal(getAgentDagFencingToken("default", dagId), first.fencing_token);
  assert.equal(releaseAgentDagLease(first), true);
});

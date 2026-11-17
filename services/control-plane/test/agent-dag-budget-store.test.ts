import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openRelationalDatabase, type RelationalDatabase } from "../src/db/sqlite-database.js";
import { installWorkflowRuntimeSchema } from "../src/relational/workflow/schema.js";
import {
  commitAgentDagBudgetReservationInDatabase,
  bindAgentDagBudgetReservationInDatabase,
  enrichAgentDagBudgetDispatchBindingInDatabase,
  abandonAgentDagBudgetReservationInDatabase,
  dispatchAgentDagBudgetReservationInDatabase,
  reconcileDispatchedAgentDagBudgetReservationsInDatabase,
  reclaimExpiredAgentDagBudgetReservationsInDatabase,
  releaseAgentDagBudgetReservationInDatabase,
  reserveAgentDagBudgetInDatabase,
} from "../src/agent-dag-budget-store.js";

function fixture(): { database: RelationalDatabase; directory: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-budget-"));
  const database = openRelationalDatabase(path.join(directory, "workflow.sqlite"));
  installWorkflowRuntimeSchema(database);
  const now = "2026-01-01T00:00:00.000Z";
  database.prepare(`INSERT INTO relational_workflow_runs(workflow_run_id,workspace_id,status,revision,created_at,updated_at) VALUES(?,?,?,?,?,?)`).run("run-1", "workspace-1", "running", 1, now, now);
  database.prepare(`INSERT INTO relational_agent_dags(dag_id,workflow_run_id,workspace_id,status,revision,state_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).run("dag-1", "run-1", "workspace-1", "running", 1, "{}", now, now);
  return { database, directory };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "workspace-1",
    dagId: "dag-1",
    ownerId: "runner-1",
    idempotencyKey: "node:a:1",
    reserved: { agent_runs: 1, tool_rounds: 4 },
    usage: { agent_runs: 0, tool_rounds: 0, runtime_seconds: 0, tokens: 0 },
    limits: { agent_runs: 1, tool_rounds: 8, runtime_seconds: 100, tokens: 1000 },
    now: "2026-01-01T00:00:00.000Z",
    ttlMs: 10_000,
    ...overrides,
  };
}

test("DAG budget reservations atomically admit, commit, and remain idempotent", () => {
  const { database, directory } = fixture();
  try {
    const first = reserveAgentDagBudgetInDatabase(database, input());
    assert.ok(first);
    assert.equal(first.status, "reserved");
    assert.equal(reserveAgentDagBudgetInDatabase(database, input({ idempotencyKey: "node:b:1" })), null, "active reservations consume admission capacity");

    const committed = commitAgentDagBudgetReservationInDatabase(database, {
      reservationId: first.reservation_id,
      ownerId: "runner-1",
      actual: { agent_runs: 1, tool_rounds: 2, runtime_seconds: 3, tokens: 20 },
      now: "2026-01-01T00:00:01.000Z",
    });
    assert.equal(committed?.status, "committed");
    assert.equal(committed?.actual?.tool_rounds, 2);
    assert.equal(commitAgentDagBudgetReservationInDatabase(database, { reservationId: first.reservation_id, ownerId: "runner-1" })?.status, "committed");
    assert.equal(releaseAgentDagBudgetReservationInDatabase(database, { reservationId: first.reservation_id, ownerId: "runner-1" })?.status, "committed");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("unspecified token ceilings preserve accounting without blocking large reservations", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 2, tool_rounds: 8, runtime_seconds: 100 };
    const reservation = reserveAgentDagBudgetInDatabase(database, {
      ...input(), limits, reserved: { agent_runs: 1, tool_rounds: 4, tokens: 300_000 },
    });
    assert.ok(reservation);
    const committed = commitAgentDagBudgetReservationInDatabase(database, {
      reservationId: reservation.reservation_id, ownerId: "runner-1",
      actual: { agent_runs: 1, tool_rounds: 4, tokens: 320_000 },
      now: "2026-01-01T00:00:01.000Z",
    });
    assert.equal(committed?.actual?.tokens, 320_000);
    assert.equal(reserveAgentDagBudgetInDatabase(database, {
      ...input(), limits: { ...limits, tokens: 256_000 },
      idempotencyKey: "explicit-token-limit", reserved: { agent_runs: 1, tokens: 300_000 },
    }), null);
    assert.ok(reserveAgentDagBudgetInDatabase(database, {
      ...input(), limits, idempotencyKey: "next-work",
      reserved: { agent_runs: 1, tool_rounds: 4, tokens: 300_000 },
    }));
    assert.equal(reserveAgentDagBudgetInDatabase(database, {
      ...input(), limits: { ...limits, agent_runs: 1 }, idempotencyKey: "run-limit",
    }), null);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("auxiliary reservations settle into shared coordination and aggregation token buckets", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 4, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000 };
    const coordination = reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 1, tokens: 200 },
      idempotencyKey: "coordination:dag-1:boundary-1",
      reservationId: "budget-coordination-1",
    }));
    assert.ok(coordination);
    const coordinationCommit = commitAgentDagBudgetReservationInDatabase(database, {
      reservationId: coordination.reservation_id,
      ownerId: "runner-1",
      actual: { agent_runs: 1, tool_rounds: 1, runtime_seconds: 2, tokens: 30 },
      accountingStatus: "partial",
      now: "2026-01-01T00:00:01.000Z",
    });
    assert.equal(coordinationCommit?.status, "committed");

    const aggregation = reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 1, tokens: 200 },
      idempotencyKey: "aggregation:dag-1:revision-1",
      reservationId: "budget-aggregation-1",
      now: "2026-01-01T00:00:02.000Z",
    }));
    assert.ok(aggregation);
    assert.equal(commitAgentDagBudgetReservationInDatabase(database, {
      reservationId: aggregation.reservation_id,
      ownerId: "runner-1",
      actual: { agent_runs: 1, tool_rounds: 1, runtime_seconds: 3, tokens: 20 },
      accountingStatus: "complete",
      now: "2026-01-01T00:00:03.000Z",
    })?.status, "committed");

    const state = JSON.parse(String((database.prepare("SELECT state_json FROM relational_agent_dags WHERE dag_id=?").get("dag-1") as { state_json: string }).state_json)) as {
      budget_usage: Record<string, unknown>;
    };
    assert.equal(state.budget_usage.tokens, 50);
    assert.equal(state.budget_usage.coordination_tokens, 30);
    assert.equal(state.budget_usage.aggregation_tokens, 20);
    assert.equal(state.budget_usage.cost_status, "partial");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("USD reservations preserve fractional values and reject an over-limit sibling", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 3, tool_rounds: 12, runtime_seconds: 100, tokens: 10_000, cost_usd: 0.10 };
    const first = reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 2, cost_usd: 0.08 },
      idempotencyKey: "node:cost-a:1",
      reservationId: "budget-cost-a",
    }));
    assert.ok(first);
    assert.equal(first.reserved.cost_usd, 0.08);
    assert.equal(reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 2, cost_usd: 0.03 },
      idempotencyKey: "node:cost-b:1",
      reservationId: "budget-cost-b",
    })), null);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("committed USD usage leaves active capacity free while durable usage enforces the ceiling", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 3, tool_rounds: 12, runtime_seconds: 100, tokens: 10_000, cost_usd: 0.10 };
    const first = reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 2, cost_usd: 0.08 },
      idempotencyKey: "node:cost-commit:1",
      reservationId: "budget-cost-commit",
    }));
    assert.ok(first);
    const committed = commitAgentDagBudgetReservationInDatabase(database, {
      reservationId: first.reservation_id,
      ownerId: "runner-1",
      actual: { agent_runs: 1, tool_rounds: 1, tokens: 40, cost_usd: 0.079 },
      now: "2026-01-01T00:00:01.000Z",
    });
    assert.equal(committed?.actual?.cost_usd, 0.079);
    database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=?").run(
      JSON.stringify({ budget_usage: { agent_runs: 1, tool_rounds: 1, tokens: 40, estimated_cost_usd: 0.079 } }),
      "dag-1",
    );
    assert.ok(reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 2, cost_usd: 0.02 },
      idempotencyKey: "node:cost-next:1",
      reservationId: "budget-cost-next",
    })));
    assert.equal(reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 2, cost_usd: 0.022 },
      idempotencyKey: "node:cost-over:1",
      reservationId: "budget-cost-over",
    })), null);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("expired reservations are reclaimed and cannot be committed", () => {
  const { database, directory } = fixture();
  try {
    const first = reserveAgentDagBudgetInDatabase(database, input({ ttlMs: 1_000 }));
    assert.ok(first);
    assert.equal(reclaimExpiredAgentDagBudgetReservationsInDatabase(database, "2026-01-01T00:00:02.000Z"), 1);
    assert.equal(commitAgentDagBudgetReservationInDatabase(database, { reservationId: first.reservation_id, ownerId: "runner-1", now: "2026-01-01T00:00:02.000Z" }), null);
    const next = reserveAgentDagBudgetInDatabase(database, input({ idempotencyKey: "node:b:1", now: "2026-01-01T00:00:02.000Z" }));
    assert.ok(next, "reclaimed capacity must be available to a subsequent node");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reservation idempotency and ownership are fenced", () => {
  const { database, directory } = fixture();
  try {
    const first = reserveAgentDagBudgetInDatabase(database, input());
    assert.ok(first);
    assert.throws(() => reserveAgentDagBudgetInDatabase(database, input({ ownerId: "runner-2" })), /idempotency key/);
    assert.throws(() => releaseAgentDagBudgetReservationInDatabase(database, { reservationId: first.reservation_id, ownerId: "runner-2" }), /owner mismatch/);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a dispatch binding is immutable and tied to its exact reserved generation", () => {
  const { database, directory } = fixture();
  try {
    const reservation = reserveAgentDagBudgetInDatabase(database, input({ nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(reservation);
    const binding = {
      reservation_id: reservation.reservation_id,
      agent_run_id: "agent-run-1",
      child_session_id: "session-1",
      execution_generation: 1,
      execution_boundary: "runtime-worker",
      checkpoint_id: null,
      runtime_job_id: null,
      runtime_run_id: null,
      runtime_node_run_id: null,
      provider_request_key: "workspace-1:dag-1:node-a:1:agent-run-1",
    };
    assert.deepEqual(bindAgentDagBudgetReservationInDatabase(database, {
      reservationId: reservation.reservation_id, ownerId: "runner-1", binding,
    })?.dispatch_binding, binding);
    assert.throws(() => bindAgentDagBudgetReservationInDatabase(database, {
      reservationId: reservation.reservation_id, ownerId: "runner-1",
      binding: { ...binding, child_session_id: "session-2" },
    }), (error: unknown) => (error as { code?: string }).code === "agent_dag_budget_dispatch_binding_conflict");
    assert.throws(() => bindAgentDagBudgetReservationInDatabase(database, {
      reservationId: reservation.reservation_id, ownerId: "runner-1",
      binding: { ...binding, execution_generation: 2 },
    }), (error: unknown) => (error as { code?: string }).code === "agent_dag_budget_dispatch_binding_invalid");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a fenced owner monotonically records the accepted Runtime Worker receipt", () => {
  const { database, directory } = fixture();
  try {
    const reservation = reserveAgentDagBudgetInDatabase(database, input({ nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(reservation);
    const binding = {
      reservation_id: reservation.reservation_id,
      agent_run_id: "agent-run-1",
      child_session_id: "session-1",
      execution_generation: 1,
      execution_boundary: "runtime-worker",
      checkpoint_id: null,
      runtime_job_id: null,
      runtime_run_id: null,
      runtime_node_run_id: null,
      provider_request_key: "request-1",
    };
    bindAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", binding });
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'active',?,?,?)`).run("lease-1", "dag-1", "workspace-1", 1, "runner-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    const accepted = {
      ...binding,
      checkpoint_id: "checkpoint-1",
      runtime_job_id: "job-1",
      runtime_run_id: "run-1",
      runtime_node_run_id: "node-run-1",
    };
    const enriched = enrichAgentDagBudgetDispatchBindingInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", reservationId: reservation.reservation_id, ownerId: "runner-1", leaseId: "lease-1", fencingToken: 1, binding: accepted, now: "2026-01-01T00:00:01.000Z",
    });
    assert.deepEqual(enriched?.dispatch_binding, accepted);
    assert.deepEqual(enrichAgentDagBudgetDispatchBindingInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", reservationId: reservation.reservation_id, ownerId: "runner-1", leaseId: "lease-1", fencingToken: 1, binding: accepted, now: "2026-01-01T00:00:01.000Z",
    })?.dispatch_binding, accepted, "the durable acknowledgement is idempotent");
    assert.throws(() => enrichAgentDagBudgetDispatchBindingInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", reservationId: reservation.reservation_id, ownerId: "runner-1", leaseId: "lease-1", fencingToken: 1,
      binding: { ...accepted, runtime_job_id: "job-2" }, now: "2026-01-01T00:00:01.000Z",
    }), (error: unknown) => (error as { code?: string }).code === "agent_dag_budget_dispatch_binding_conflict");
    assert.throws(() => enrichAgentDagBudgetDispatchBindingInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", reservationId: reservation.reservation_id, ownerId: "runner-1", leaseId: "stale", fencingToken: 1, binding: accepted, now: "2026-01-01T00:00:01.000Z",
    }), (error: unknown) => (error as { code?: string }).code === "agent_dag_lease_fenced");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a bound undispatched durable AgentRun is an explicit recovery unknown", () => {
  const { database, directory } = fixture();
  try {
    const reservation = reserveAgentDagBudgetInDatabase(database, input({ nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(reservation);
    bindAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", binding: {
      reservation_id: reservation.reservation_id, agent_run_id: "run-pre-dispatch", child_session_id: "session-1", execution_generation: 1,
      execution_boundary: "runtime-worker", checkpoint_id: null, runtime_job_id: null, runtime_run_id: null, runtime_node_run_id: null, provider_request_key: "request-1",
    } });
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,started_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-pre-dispatch", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "running",
      JSON.stringify({ execution_generation: 1 }), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'active',?,?,?)`).run("recovery-lease", "dag-1", "workspace-1", 2, "runner-2", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    assert.deepEqual(reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-2", leaseId: "recovery-lease", fencingToken: 2, now: "2026-01-01T00:00:01.000Z",
    }), { settled_reservation_ids: [], unknown_reservation_ids: [reservation.reservation_id] });
    assert.equal((database.prepare("SELECT status,dispatched_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(reservation.reservation_id) as { status: string; dispatched_at: string | null }).status, "reserved");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a replacement lease adopts an accepted Runtime Worker binding for reattachment", () => {
  const { database, directory } = fixture();
  try {
    const reservation = reserveAgentDagBudgetInDatabase(database, input({ nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(reservation);
    bindAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", binding: {
      reservation_id: reservation.reservation_id, agent_run_id: "run-accepted", child_session_id: "session-1", execution_generation: 1,
      execution_boundary: "runtime-worker", checkpoint_id: "checkpoint-1", runtime_job_id: "job-1", runtime_run_id: "runtime-run-1", runtime_node_run_id: "runtime-node-1", provider_request_key: "request-1",
    } });
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,finished_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-accepted", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "failed",
      JSON.stringify({ execution_generation: 1 }), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'active',?,?,?)`).run("recovery-lease", "dag-1", "workspace-1", 2, "runner-2", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    assert.deepEqual(reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-2", leaseId: "recovery-lease", fencingToken: 2, ttlMs: 60_000, now: "2026-01-01T00:00:20.000Z",
    }), { settled_reservation_ids: [], unknown_reservation_ids: [], reattach_reservation_ids: [reservation.reservation_id] });
    const adopted = database.prepare("SELECT owner_id,expires_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(reservation.reservation_id) as { owner_id: string; expires_at: string };
    assert.equal(adopted.owner_id, "runner-2");
    assert.ok(Date.parse(adopted.expires_at) > Date.parse("2026-01-01T00:00:20.000Z"));
    assert.equal(commitAgentDagBudgetReservationInDatabase(database, {
      reservationId: reservation.reservation_id, ownerId: "runner-2", now: "2026-01-01T00:00:20.000Z",
    })?.status, "committed", "the adopted receipt is usable before the next heartbeat");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a replacement lease leaves an unknown execution boundary pending review", () => {
  const { database, directory } = fixture();
  try {
    const reservation = reserveAgentDagBudgetInDatabase(database, input({ nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(reservation);
    bindAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", binding: {
      reservation_id: reservation.reservation_id, agent_run_id: "run-unknown", child_session_id: "session-1", execution_generation: 1,
      execution_boundary: "unknown-boundary", checkpoint_id: null, runtime_job_id: null, runtime_run_id: null, runtime_node_run_id: null, provider_request_key: "request-1",
    } });
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,started_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-unknown", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "running",
      JSON.stringify({ execution_generation: 1, execution_boundary: "unknown-boundary" }), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'active',?,?,?)`).run("recovery-lease", "dag-1", "workspace-1", 2, "runner-2", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    assert.deepEqual(reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-2", leaseId: "recovery-lease", fencingToken: 2, now: "2026-01-01T00:00:01.000Z",
    }), { settled_reservation_ids: [], unknown_reservation_ids: [reservation.reservation_id] });
    assert.equal((database.prepare("SELECT owner_id FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(reservation.reservation_id) as { owner_id: string }).owner_id, "runner-1");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a replacement owner can abandon an ambiguous binding only with its active lease fence", () => {
  const { database, directory } = fixture();
  try {
    const reservation = reserveAgentDagBudgetInDatabase(database, input({ nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(reservation);
    bindAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", binding: {
      reservation_id: reservation.reservation_id, agent_run_id: "agent-run-1", child_session_id: "session-1", execution_generation: 1,
      execution_boundary: "control-plane-in-process", checkpoint_id: null, runtime_job_id: null, runtime_run_id: null, runtime_node_run_id: null, provider_request_key: "request-1",
    } });
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'active',?,?,?)`).run("recovery-lease", "dag-1", "workspace-1", 2, "runner-2", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    assert.throws(() => abandonAgentDagBudgetReservationInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", reservationId: reservation.reservation_id, ownerId: "runner-2", leaseId: "wrong", fencingToken: 2, now: "2026-01-01T00:00:01.000Z",
    }), (error: unknown) => (error as { code?: string }).code === "agent_dag_lease_fenced");
    assert.equal(abandonAgentDagBudgetReservationInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", reservationId: reservation.reservation_id, ownerId: "runner-2", leaseId: "recovery-lease", fencingToken: 2, now: "2026-01-01T00:00:01.000Z",
    })?.status, "released");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("dispatched runs are counted by durable usage once while a sibling reservation remains active", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 2, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000 };
    const first = reserveAgentDagBudgetInDatabase(database, input({ limits, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=?").run(JSON.stringify({ budget_usage: { agent_runs: 1 } }), "dag-1");
    assert.ok(dispatchAgentDagBudgetReservationInDatabase(database, { reservationId: first.reservation_id, ownerId: "runner-1" })?.dispatched_at);

    const second = reserveAgentDagBudgetInDatabase(database, input({ limits, idempotencyKey: "node:b:1", reservationId: "budget-b", nodeId: "node-b", executionGeneration: 1 }));
    assert.ok(second, "one durable run and one active reservation fit max runs=2");
    assert.equal(reserveAgentDagBudgetInDatabase(database, input({ limits, idempotencyKey: "node:c:1", reservationId: "budget-c", nodeId: "node-c", executionGeneration: 1 })), null, "third run is rejected while the sibling reservation is active");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a durable AgentRun closes the pre-dispatch window before admission is calculated", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 2, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000 };
    const first = reserveAgentDagBudgetInDatabase(database, input({ limits, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    // createAgentRun writes the relational row before the runner marks the
    // reservation dispatched. Simulate a crash in that exact window.
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,started_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-pre-dispatch", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "running",
      JSON.stringify({ execution_generation: 1 }), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=?").run(JSON.stringify({ budget_usage: { agent_runs: 1 } }), "dag-1");
    const second = reserveAgentDagBudgetInDatabase(database, input({ limits, idempotencyKey: "node:b:1", nodeId: "node-b", executionGeneration: 1 }));
    assert.ok(second, "the durable AgentRun must account for the first run exactly once");
    const persisted = database.prepare("SELECT dispatched_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(first.reservation_id) as { dispatched_at: string | null };
    assert.ok(persisted.dispatched_at, "reconciliation must fence replay before admitting the sibling");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a pre-projection AgentRun keeps its reservation in admission until budget usage is durable", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 1, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000 };
    const first = reserveAgentDagBudgetInDatabase(database, input({ limits, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,started_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-before-budget-projection", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "running",
      JSON.stringify({ execution_generation: 1 }), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    assert.equal(
      reserveAgentDagBudgetInDatabase(database, input({ limits, idempotencyKey: "node:b:1", nodeId: "node-b", executionGeneration: 1 })),
      null,
      "a local AgentRun without its durable budget projection must still consume the reservation capacity",
    );
    const persisted = database.prepare("SELECT dispatched_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(first.reservation_id) as { dispatched_at: string | null };
    assert.equal(persisted.dispatched_at, null);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("TTL does not reclaim a pre-projection AgentRun whose Provider boundary is unknown", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 1, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000 };
    const first = reserveAgentDagBudgetInDatabase(database, input({ limits, ttlMs: 1_000, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,started_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-unknown-provider-boundary", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "running",
      JSON.stringify({ execution_generation: 1 }), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    assert.equal(reclaimExpiredAgentDagBudgetReservationsInDatabase(database, "2026-01-01T00:00:02.000Z"), 0);
    assert.equal(
      reserveAgentDagBudgetInDatabase(database, input({ limits, ownerId: "runner-2", idempotencyKey: "node:b:1", nodeId: "node-b", executionGeneration: 1, now: "2026-01-01T00:00:02.000Z" })),
      null,
      "a replacement owner must not reuse capacity while the original run may have reached the Provider",
    );
    const persisted = database.prepare("SELECT status,dispatched_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(first.reservation_id) as { status: string; dispatched_at: string | null };
    assert.equal(persisted.status, "reserved");
    assert.equal(persisted.dispatched_at, null);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an expired undispatched reservation is claimed by a new owner, while a dispatched claim is not replayed", () => {
  const { database, directory } = fixture();
  try {
    const first = reserveAgentDagBudgetInDatabase(database, input({ ttlMs: 1_000, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    const recovered = reserveAgentDagBudgetInDatabase(database, input({ ownerId: "runner-2", now: "2026-01-01T00:00:02.000Z", nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(recovered);
    assert.equal(recovered.owner_id, "runner-2");
    assert.equal(recovered.reservation_id, first.reservation_id);
    assert.equal(dispatchAgentDagBudgetReservationInDatabase(database, { reservationId: recovered.reservation_id, ownerId: "runner-2" })?.dispatched_at !== null, true);
    assert.throws(
      () => reserveAgentDagBudgetInDatabase(database, input({ ownerId: "runner-3", now: "2026-01-02T00:00:00.000Z", nodeId: "node-a", executionGeneration: 1 })),
      (error: unknown) => (error as { code?: string })?.code === "agent_dag_budget_idempotency_conflict",
    );
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a fenced recovery owner releases only a dispatched reservation that never reached a durable AgentRun", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 1, tool_rounds: 4, runtime_seconds: 100, tokens: 1_000 };
    const first = reserveAgentDagBudgetInDatabase(database, input({ limits, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    assert.ok(dispatchAgentDagBudgetReservationInDatabase(database, {
      reservationId: first.reservation_id,
      ownerId: "runner-1",
      now: "2026-01-01T00:00:01.000Z",
    })?.dispatched_at);
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(
      lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at
    ) VALUES(?,?,?,?,?,'active',?,?,?)`).run(
      "recovery-lease", "dag-1", "workspace-1", 2, "runner-2",
      "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:02.000Z", "2026-01-01T01:00:00.000Z",
    );

    const recovered = reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, {
      workspaceId: "workspace-1",
      dagId: "dag-1",
      ownerId: "runner-2",
      leaseId: "recovery-lease",
      fencingToken: 2,
      now: "2026-01-01T00:00:03.000Z",
    });
    assert.deepEqual(recovered, { settled_reservation_ids: [first.reservation_id], unknown_reservation_ids: [] });
    assert.ok(reserveAgentDagBudgetInDatabase(database, input({
      ownerId: "runner-2",
      idempotencyKey: "node:a:2",
      reservationId: "budget-a-2",
      nodeId: "node-a",
      executionGeneration: 2,
      limits,
      now: "2026-01-01T00:00:04.000Z",
    })), "the replacement generation can use capacity proven never to have reached an AgentRun");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a fenced recovery owner commits the exact generation's durable zero-usage receipt", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 2, tool_rounds: 4, runtime_seconds: 100, tokens: 1_000 };
    const first = reserveAgentDagBudgetInDatabase(database, input({ limits, nodeId: "node-a", executionGeneration: 1 }));
    assert.ok(first);
    assert.ok(dispatchAgentDagBudgetReservationInDatabase(database, { reservationId: first.reservation_id, ownerId: "runner-1" })?.dispatched_at);
    database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=?").run(
      JSON.stringify({ budget_usage: { agent_runs: 1, tool_rounds: 0, runtime_seconds: 0, tokens: 0 } }), "dag-1",
    );
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,finished_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-generation-1", "dag-1", "dag-1", "node-a", "workspace-1", 1, "delegation", "failed",
      JSON.stringify({ execution_generation: 1, usage_summary: { tool_rounds: 0, runtime_seconds: 0, total_tokens: 0 } }),
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(
      lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at
    ) VALUES(?,?,?,?,?,'active',?,?,?)`).run(
      "recovery-lease", "dag-1", "workspace-1", 2, "runner-2",
      "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:02.000Z", "2026-01-01T01:00:00.000Z",
    );
    const recovered = reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-2", leaseId: "recovery-lease", fencingToken: 2,
      now: "2026-01-01T00:00:03.000Z",
    });
    assert.deepEqual(recovered, { settled_reservation_ids: [first.reservation_id], unknown_reservation_ids: [] });
    const settled = database.prepare("SELECT status,actual_tool_rounds FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(first.reservation_id) as { status: string; actual_tool_rounds: number };
    assert.equal(settled.status, "committed");
    assert.equal(settled.actual_tool_rounds, 0);
    assert.ok(reserveAgentDagBudgetInDatabase(database, input({
      ownerId: "runner-2", idempotencyKey: "node:a:2", reservationId: "budget-a-2", nodeId: "node-a", executionGeneration: 2,
      limits, now: "2026-01-01T00:00:04.000Z",
    })), "a terminal zero-usage prior generation no longer blocks the tight tool budget");
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recovery persists the accepted AgentRun's actual fractional cost", () => {
  const { database, directory } = fixture();
  try {
    const limits = { agent_runs: 2, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000, cost_usd: 0.10 };
    const reservation = reserveAgentDagBudgetInDatabase(database, input({
      limits,
      reserved: { agent_runs: 1, tool_rounds: 2, cost_usd: 0.08 },
      nodeId: "node-cost-recovery",
      executionGeneration: 1,
      idempotencyKey: "node:cost-recovery:1",
      reservationId: "budget-cost-recovery",
    }));
    assert.ok(reservation);
    assert.ok(dispatchAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1" }));
    database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=?").run(
      JSON.stringify({ budget_usage: { agent_runs: 1, tool_rounds: 1, runtime_seconds: 2, tokens: 33, estimated_cost_usd: 0.071 } }),
      "dag-1",
    );
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(`INSERT INTO relational_agent_runs(
      agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,started_at,finished_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "run-cost-recovery", "dag-1", "dag-1", "node-cost-recovery", "workspace-1", 1, "delegation", "completed",
      JSON.stringify({ metadata: { execution_generation: 1, usage_summary: { tool_rounds: 1, runtime_seconds: 2, total_tokens: 33, estimated_cost_usd: 0.071 } } }),
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:02.000Z",
    );
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(
      lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at
    ) VALUES(?,?,?,?,?,'active',?,?,?)`).run(
      "cost-recovery-lease", "dag-1", "workspace-1", 2, "runner-2",
      "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:02.000Z", "2026-01-01T01:00:00.000Z",
    );
    const recovered = reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, {
      workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-2", leaseId: "cost-recovery-lease", fencingToken: 2,
      now: "2026-01-01T00:00:03.000Z",
    });
    assert.deepEqual(recovered, { settled_reservation_ids: [reservation.reservation_id], unknown_reservation_ids: [] });
    const settled = database.prepare("SELECT status,actual_cost_usd FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(reservation.reservation_id) as { status: string; actual_cost_usd: number };
    assert.equal(settled.status, "committed");
    assert.equal(settled.actual_cost_usd, 0.071);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const scenario of ["current", "legacy", "zero", "missing", "invalid", "unprojected", "wrong_generation", "wrong_binding", "running", "unpriced", "undispatched"] as const) {
  test(`coordination recovery preserves exact receipts without inventing usage: ${scenario}`, () => {
    const { database, directory } = fixture();
    try {
      const reservation = reserveAgentDagBudgetInDatabase(database, input({
        idempotencyKey: "coordination:dag-1:request-1", executionGeneration: 1,
        reserved: { agent_runs: 1, tool_rounds: 4, runtime_seconds: 60, tokens: 100, cost_usd: 0.08 },
        limits: { agent_runs: 2, tool_rounds: 8, runtime_seconds: 100, tokens: 1_000, cost_usd: 0.10 },
      }));
      assert.ok(reservation);
      const binding = {
        reservation_id: reservation.reservation_id, agent_run_id: "coordination-run", child_session_id: "coordination-session",
        execution_generation: 1, execution_boundary: "control-plane-in-process", checkpoint_id: null,
        runtime_job_id: null, runtime_run_id: null, runtime_node_run_id: null, provider_request_key: "coordination-request",
      };
      bindAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", binding });
      if (scenario !== "undispatched") dispatchAgentDagBudgetReservationInDatabase(database, { reservationId: reservation.reservation_id, ownerId: "runner-1", now: input().now });
      const receipt = scenario === "zero"
        ? { tool_rounds: 0, runtime_seconds: 0, total_tokens: 0, estimated_cost_usd: 0 }
        : { tool_rounds: 1, runtime_seconds: 2, total_tokens: 33, estimated_cost_usd: 0.071 };
      const state = JSON.stringify({ budget_usage: scenario === "unprojected" ? {} : {
        agent_runs: 1, tool_rounds: receipt.tool_rounds, runtime_seconds: receipt.runtime_seconds,
        tokens: receipt.total_tokens, coordination_tokens: receipt.total_tokens, estimated_cost_usd: receipt.estimated_cost_usd,
      } });
      database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=?").run(state, "dag-1");
      database.exec("PRAGMA foreign_keys = OFF");
      database.prepare(`INSERT INTO relational_agent_runs(
        agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at,finished_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        "coordination-run", "dag-1", null, null, "workspace-1", 1, "continuation", scenario === "running" ? "running" : "completed",
        JSON.stringify({ metadata: {
          orchestration_phase: "coordinate", budget_reservation_id: reservation.reservation_id,
          ...(scenario === "legacy" || scenario === "wrong_binding" ? {} : { execution_generation: scenario === "wrong_generation" ? 2 : 1 }),
          dispatch_binding: scenario === "wrong_binding" ? { ...binding, provider_request_key: "unrelated-request" } : binding,
          usage_summary: scenario === "missing" || scenario === "undispatched" ? undefined : scenario === "invalid" ? {} : scenario === "unpriced" ? { ...receipt, estimated_cost_usd: null } : receipt,
        } }), input().now, "2026-01-01T00:00:02.000Z",
      );
      database.exec("PRAGMA foreign_keys = ON");
      database.prepare(`INSERT INTO relational_agent_dag_execution_leases(
        lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at
      ) VALUES(?,?,?,?,?,'active',?,?,?)`).run(
        "coordination-recovery-lease", "dag-1", "workspace-1", 2, "runner-2", input().now, input().now, "2026-01-01T01:00:00.000Z",
      );
      const recoveryInput = { workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-2",
        leaseId: "coordination-recovery-lease", fencingToken: 2, now: "2026-01-01T00:00:20.000Z" };
      if (scenario === "undispatched") assert.equal(reclaimExpiredAgentDagBudgetReservationsInDatabase(database, recoveryInput.now), 0);
      const settled = scenario === "current" || scenario === "legacy" || scenario === "zero";
      assert.deepEqual(reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, recoveryInput), {
        settled_reservation_ids: settled ? [reservation.reservation_id] : [],
        unknown_reservation_ids: settled ? [] : [reservation.reservation_id],
      });
      const persisted = database.prepare("SELECT status,owner_id,actual_tokens,actual_tool_rounds,actual_runtime_seconds,actual_cost_usd FROM relational_agent_dag_budget_reservations WHERE reservation_id=?")
        .get(reservation.reservation_id) as { status: string; owner_id: string; actual_tokens: number | null; actual_tool_rounds: number | null; actual_runtime_seconds: number | null; actual_cost_usd: number | null };
      assert.equal(persisted.status, settled ? "committed" : "reserved");
      assert.equal(persisted.owner_id, "runner-1");
      assert.equal(persisted.actual_tokens, settled ? receipt.total_tokens : null);
      assert.equal(persisted.actual_tool_rounds, settled ? receipt.tool_rounds : null);
      assert.equal(persisted.actual_runtime_seconds, settled ? receipt.runtime_seconds : null);
      assert.equal(persisted.actual_cost_usd, settled ? receipt.estimated_cost_usd : null);
      assert.equal((database.prepare("SELECT state_json FROM relational_agent_dags WHERE dag_id=?").get("dag-1") as { state_json: string }).state_json, state);
      if (settled) assert.deepEqual(reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, recoveryInput), {
        settled_reservation_ids: [], unknown_reservation_ids: [],
      });
    } finally {
      database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

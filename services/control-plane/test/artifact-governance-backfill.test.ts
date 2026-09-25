import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backfillArtifactGovernance, checkArtifactGovernanceParity, type ArtifactGovernanceSource } from "../src/data-migrations/domain-backfills/artifact-governance-backfill.js";
import type { ArtifactGovernanceDatabase } from "../src/relational/artifact-governance/repository.js";

function source(): ArtifactGovernanceSource {
  return { records: [
    { collection: "artifacts", path: "artifacts/run-1/a-1.json", value: { artifact_id: "artifact-1", run_id: "run-1", node_run_id: "node-1", type: "report", name: "report.md", storage_uri: "file:///blob/report.md", mime_type: "text/markdown", size_bytes: 12, created_at: "2026-08-18T00:00:00.000Z" } },
    { collection: "change_sets", path: "runtime-workspace-change-sets/cs-1.json", value: { change_set_id: "cs-1", run_id: "run-1", node_run_id: "node-1", job_id: "job-1", origin: "runtime", source_root: "C:/project", sandbox_root: "C:/sandbox", status: "pending", changes: [{ relative_path: "src/a.ts", kind: "modified", before_sha256: "a", after_sha256: "b", before_size_bytes: 1, after_size_bytes: 2, mode: 33188, diff: { status: "available", lines: [] } }], created_at: "2026-08-18T00:00:00.000Z" } },
    { collection: "approvals", path: "approvals/ap-1.json", value: { approval_id: "approval-1", run_id: "run-1", node_run_id: "node-1", kind: "workspace_apply", status: "pending", summary: "Approve", requested_at: "2026-08-18T00:00:00.000Z" } },
    { collection: "audit_events", path: "audit-events/ws/a.json", value: { audit_id: "audit-1", workspace_id: "ws", principal_id: "user", principal_type: "user", action: "read", permission: null, method: "GET", path: "/x", resource_type: null, resource_id: null, outcome: "allowed", status_code: 200, request_id: "req-1", metadata: {}, previous_hash: null, hash: "hash-1", created_at: "2026-08-18T00:00:00.000Z" } },
    { collection: "audit_events", path: "audit-events/ws/b.json", value: { audit_id: "audit-2", workspace_id: "ws", principal_id: "user", principal_type: "user", action: "write", permission: null, method: "POST", path: "/x", resource_type: null, resource_id: null, outcome: "allowed", status_code: 200, request_id: "req-2", metadata: {}, previous_hash: "hash-1", hash: "hash-2", created_at: "2026-08-18T00:01:00.000Z" } },
    { collection: "schedules", path: "user-schedules/ws/s-1.json", value: { schema_version: 2, schedule_id: "schedule-1", workspace_id: "ws", name: "Daily", prompt: "run", task_mode: "new_task", session_id: null, task_title: null, autonomy_mode: "assisted", provider_connection_id: null, model: null, timezone: "UTC", recurrence: { kind: "once", run_at: "2026-08-19T00:00:00.000Z" }, enabled: true, next_run_at: "2026-08-19T00:00:00.000Z", last_run_at: null, last_run_status: null, created_by: "user", created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z", trigger_spec: { kind: "once_at", run_at: "2026-08-19T00:00:00.000Z", timezone: "UTC" }, agent_binding_snapshot: null, permission_snapshot: { autonomy_mode: "assisted", preauthorized_tools: [], captured_at: "2026-08-18T00:00:00.000Z" }, source_session_id: null, source_message_id: null, retry_policy: { max_attempts: 1, backoff_seconds: 30 }, concurrency_policy: { mode: "skip_if_running", max_runtime_seconds: 1800 } } },
    { collection: "schedule_runs", path: "user-schedule-runs/ws/schedule-1/run-1.json", value: { run_id: "schedule-run-1", schedule_id: "schedule-1", workspace_id: "ws", scheduled_for: "2026-08-19T00:00:00.000Z", status: "completed", session_id: "session-1", assistant_message_id: "msg-1", error_code: null, error_message: null, started_at: "2026-08-19T00:00:00.000Z", finished_at: "2026-08-19T00:01:00.000Z" } },
    { collection: "notifications", path: "notifications/ws/n-1.json", value: { notification_id: "notification-1", workspace_id: "ws", kind: "schedule_completed", title: "Done", body: "Done", severity: "success", schedule_id: "schedule-1", schedule_run_id: "schedule-run-1", session_id: "session-1", resource_type: "schedule", resource_id: "schedule-1", read_at: null, dismissed_at: null, created_at: "2026-08-19T00:01:00.000Z" } },
    { collection: "browser_previews", path: "browser-previews/session-1/preview-1.json", value: { preview_session_id: "preview-1", workspace_id: "ws", session_id: "session-1", allowed_origin: "http://127.0.0.1:3000", workspace_capability_digest: "cap-digest", status: "ready", lifecycle_status: "active", mount_status: "mounted", state_revision: 3, created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:01:00.000Z", closed_at: null } },
  ] };
}

test("artifact/governance metadata backfill is idempotent and preserves filesystem references", () => {
  const database = new DatabaseSync(":memory:") as unknown as ArtifactGovernanceDatabase & { close(): void; prepare(sql: string): { get(...p: unknown[]): Record<string, unknown> | undefined } };
  const input = source(); const snapshot = structuredClone(input);
  try {
    const first = backfillArtifactGovernance(database, input);
    assert.equal(first.quarantined.length, 0, JSON.stringify(first.quarantined));
    assert.equal(first.migrated.artifacts, 1); assert.equal(first.migrated.change_sets, 1); assert.equal(first.migrated.audit_events, 2);
    assert.equal(database.prepare("SELECT storage_uri FROM relational_artifacts WHERE artifact_id='artifact-1'").get()?.storage_uri, "file:///blob/report.md");
    assert.deepEqual(input, snapshot);
    const second = backfillArtifactGovernance(database, input);
    assert.equal(Object.values(second.migrated).reduce((a, b) => a + b, 0), 0);
    const parity = checkArtifactGovernanceParity(database, input);
    assert.equal(parity.ok, true, JSON.stringify(parity));
  } finally { database.close(); }
});

test("artifact/governance backfill quarantines malformed and broken audit chain records", () => {
  const database = new DatabaseSync(":memory:") as unknown as ArtifactGovernanceDatabase & { close(): void };
  try {
    const report = backfillArtifactGovernance(database, { records: [
      { collection: "artifacts", path: "bad.json", value: { artifact_id: "bad" } },
      { collection: "audit_events", path: "broken.json", value: { audit_id: "broken", workspace_id: "ws", principal_id: "u", principal_type: "user", action: "x", method: "GET", path: "/", outcome: "allowed", request_id: "r", hash: "h", previous_hash: "other", created_at: "2026-08-18T00:00:00.000Z" } },
    ], readFailures: [{ collection: "browser_previews", path: "corrupt.json", error: "bad json" }] });
    assert.ok(report.quarantined.some((i) => i.code === "malformed"));
    assert.ok(report.quarantined.some((i) => i.code === "target_conflict"));
    assert.ok(report.quarantined.some((i) => i.code === "source_read_failed"));
  } finally { database.close(); }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AUTOPILOT_CONTROLLERS_DIR, COMPATIBILITY_TELEMETRY_DIR, DATA_DIR, HUMAN_INPUTS_DIR, RUNTIME_COMPENSATIONS_DIR, SUPERVISION_ALERTS_DIR, overrideDataDir } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createRun } from "../src/run-store.js";
import { createHumanInputRecord, getHumanInput, saveHumanInput } from "../src/human-input-store.js";
import { getSupervisionAlert, saveSupervisionAlert } from "../src/supervision-store.js";
import { getAutopilotController, saveAutopilotController } from "../src/autopilot-store.js";
import { getRuntimeCompensation, saveRuntimeCompensation } from "../src/runtime/runtime-compensation-store.js";
import { getNotificationProjectionCursor, saveNotificationProjectionCursor } from "../src/notification-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isArtifactGovernanceRelationalPrimaryAdapterActive } from "../src/relational/artifact-governance/primary-store.js";
import { writePrimaryMaterializerEvent } from "../src/relational/artifact-governance/extended-primary-store.js";

function restore(value: string | undefined, key: string): void { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

test("extended artifact-governance records use relational primary after cutover", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-artifact-extended-primary-"));
  const previousBackend = getJsonStorageBackend(); const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH; const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND; const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = databasePath; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const run = runWithSystemWorkspaceContext("default", () => createRun({ template_id: "extended-primary", intent: "Test relational extended stores", inputs: {} }));
    runRelationalCutover({ databasePath, dataDir: root, domains: ["artifact-governance"], targetPhase: "relational_primary", updatedBy: "extended-primary-e2e", runtimeCapabilities: { "artifact-governance": { reader: true, writer: true, isActive: ({ database }) => isArtifactGovernanceRelationalPrimaryAdapterActive({ database }) } } });
    runWithSystemWorkspaceContext("default", () => {
      const timestamp = new Date().toISOString();
      const materializerEvent = { schema_version: 1 as const, event_id: "mission-event-primary", session_id: "session-extended", sequence: 1, kind: "workspace_state.replaced" as const, source_key: "workspace:test", payload: { workspace_state: {} }, occurred_at: timestamp, appended_at: timestamp };
      assert.equal(writePrimaryMaterializerEvent(materializerEvent), true);
      assert.equal(writePrimaryMaterializerEvent(materializerEvent), true);
      assert.throws(() => writePrimaryMaterializerEvent({ ...materializerEvent, session_id: "session-other" }), /EVENT_ID_CONFLICT/u);
      assert.throws(() => writePrimaryMaterializerEvent({ ...materializerEvent, event_id: "mission-event-other" }), /EVENT_SEQUENCE_CONFLICT/u);
      const human = saveHumanInput(createHumanInputRecord({ runId: run.run_id, nodeRunId: "node-extended", summary: "Need a decision", inputSchema: { type: "object" }, requestedAt: timestamp }));
      saveSupervisionAlert({ alert_id: "alert-extended", workspace_id: "default", session_id: "session-extended", run_id: run.run_id, category: "runtime_failure", severity: "warning", status: "open", fingerprint: "extended", title: "Retry", detail: "Retry needed", recommended_action: "retry", recommended_action_label: "Retry", first_seen_at: timestamp, last_seen_at: timestamp, resolved_at: null, occurrence_count: 1, metadata: {} });
      saveAutopilotController({ session_id: "session-extended", workspace_id: "default", mode: "assisted", status: "ready", phase: "intake", iteration: 0, max_iterations: 2, max_runtime_minutes: 10, started_at: null, paused_at: null, completed_at: null, last_tick_at: null, next_tick_at: null, last_action: null, last_detail: null, handoff_reason: null, pending_gate: null, created_at: timestamp, updated_at: timestamp, metadata: {} });
      saveRuntimeCompensation({ schema_version: 1, compensation_id: "compensation-extended", run_id: run.run_id, node_run_id: "node-extended", job_id: "job-extended", worker_id: "worker-extended", lease_id: "lease-extended", reason: "node_timeout", status: "cleanup_pending", deadline_at: timestamp, detected_at: timestamp, updated_at: timestamp, completed_at: null, cleanup_attempt_ids: [], capacity_released: false, retry_scheduled: false, redispatched_job_id: null, last_error: null, evidence_event_ids: [] });
      saveNotificationProjectionCursor({ workspaceId: "default", projection: "extended", cursorAt: timestamp, cursorId: "cursor-extended" });
      const storage = getJsonStorageBackend();
      for (const target of [path.join(HUMAN_INPUTS_DIR, `${human.input_request_id}.json`), path.join(SUPERVISION_ALERTS_DIR, "alert-extended.json"), path.join(AUTOPILOT_CONTROLLERS_DIR, "session-extended.json"), path.join(RUNTIME_COMPENSATIONS_DIR, run.run_id, "compensation-extended.json"), path.join(COMPATIBILITY_TELEMETRY_DIR, "unused.json")]) if (storage.exists(target)) storage.removeJson(target);
      assert.equal(getHumanInput(human.input_request_id)?.summary, "Need a decision");
      assert.equal(getSupervisionAlert("alert-extended")?.fingerprint, "extended");
      assert.equal(getAutopilotController("session-extended")?.status, "ready");
      assert.equal(getRuntimeCompensation(run.run_id, "compensation-extended")?.job_id, "job-extended");
      assert.equal(getNotificationProjectionCursor("default", "extended")?.cursor_id, "cursor-extended");
    });
  } finally {
    setJsonStorageBackend(previousBackend); restore(previousSqlitePath, "MY_MATE_SQLITE_PATH"); restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND"); restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"); overrideDataDir(previousDataDir); fs.rmSync(root, { recursive: true, force: true });
  }
});

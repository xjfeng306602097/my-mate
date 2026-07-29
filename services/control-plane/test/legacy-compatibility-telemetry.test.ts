import assert from "node:assert/strict";
import test from "node:test";
import {
  getLegacyCompatibilityTelemetry,
  markLegacyCompatibilityBackupRestoreRehearsal,
  recordLegacyCompatibilityRead,
  startLegacyCompatibilityObservation,
} from "../src/legacy-compatibility-telemetry.js";
import { resetTestRoot } from "./helpers.js";

test("legacy compatibility history is durable while AgentDag-only observation has a separate zero-read window", () => {
  resetTestRoot();
  recordLegacyCompatibilityRead({
    workspaceId: "default",
    kind: "workflow_agent_profile",
    resourceId: "legacy-template",
    field: "nodes.agent_profile",
    at: "2026-06-01T00:00:00.000Z",
  });
  recordLegacyCompatibilityRead({
    workspaceId: "default",
    kind: "run_plan_openclaw_agent_id",
    resourceId: "legacy-run",
    field: "compiled_nodes.openclaw_agent_id",
    at: "2026-06-02T00:00:00.000Z",
  });
  recordLegacyCompatibilityRead({
    workspaceId: "default",
    kind: "run_plan_openclaw_agent_id",
    resourceId: "legacy-run",
    field: "compiled_nodes.openclaw_agent_id",
    at: "2026-06-02T00:00:01.000Z",
  });

  const early = getLegacyCompatibilityTelemetry("default", new Date("2026-06-15T00:00:00.000Z"));
  assert.equal(early.fallback_reads, 2);
  assert.equal(early.observation_window_satisfied, false);
  assert.equal(early.recent_events.at(-1)?.resource_id, "legacy-run");

  startLegacyCompatibilityObservation("default", "2026-06-15T00:00:00.000Z");
  const cleanAtThirtyDays = getLegacyCompatibilityTelemetry("default", new Date("2026-07-15T00:00:00.000Z"));
  assert.equal(cleanAtThirtyDays.agent_dag_only_observation_read_count, 0);
  assert.equal(cleanAtThirtyDays.agent_dag_only_observation_days_elapsed, 30);
  assert.equal(cleanAtThirtyDays.observation_window_satisfied, true);

  recordLegacyCompatibilityRead({
    workspaceId: "default",
    kind: "execution_ref_openclaw_id",
    resourceId: "post-cutover-history",
    field: "execution_ref.openclaw_id",
    at: "2026-06-16T00:00:00.000Z",
  });
  const readAfterCutover = getLegacyCompatibilityTelemetry("default", new Date("2026-07-16T00:00:00.000Z"));
  assert.equal(readAfterCutover.fallback_reads, 3);
  assert.equal(readAfterCutover.agent_dag_only_observation_read_count, 1);
  assert.equal(readAfterCutover.observation_window_satisfied, false);

  markLegacyCompatibilityBackupRestoreRehearsal("default", "2026-06-20T00:00:00.000Z");
  const mature = getLegacyCompatibilityTelemetry("default", new Date("2026-07-16T00:00:00.000Z"));
  assert.equal(mature.observation_window_satisfied, false);
  assert.equal(mature.backup_restore_rehearsal_at, "2026-06-20T00:00:00.000Z");
});

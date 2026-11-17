import assert from "node:assert/strict";
import test from "node:test";
import {
  LEGACY_COMPATIBILITY_INVENTORY,
  getLegacyCompatibilityTelemetry,
  markLegacyCompatibilityBackupRestoreRehearsal,
  recordLegacyCompatibilityRead,
  startLegacyCompatibilityObservation,
  validateLegacyCompatibilityInventory,
} from "../src/legacy-compatibility-telemetry.js";
import { normalizeExecutionRef } from "../src/execution-ref.js";
import { dagDefinitionFromPlannerDraft } from "../src/orchestration-protocol.js";
import { getTemplate } from "../src/template-store.js";
import { buildPublishedTemplate, resetTestRoot, seedTemplate } from "./helpers.js";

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

  markLegacyCompatibilityBackupRestoreRehearsal("default", "2026-06-20T00:00:00.000Z", "test/backup-restore-rehearsal.json");
  const mature = getLegacyCompatibilityTelemetry("default", new Date("2026-07-16T00:00:00.000Z"));
  assert.equal(mature.observation_window_satisfied, false);
  assert.equal(mature.backup_restore_rehearsal_at, "2026-06-20T00:00:00.000Z");
  assert.equal(mature.removal_gate.inventory_complete, true);
  assert.equal(mature.removal_gate.zero_reads_after_cutover, false);
  assert.equal(mature.removal_gate.backup_restore_rehearsed, true);
  assert.equal(mature.removal_gate.ready, false);
});

test("legacy compatibility inventory is a complete and unique deletion-gate contract", () => {
  const valid = validateLegacyCompatibilityInventory();
  assert.deepEqual(valid, { valid: true, errors: [] });

  const missing = LEGACY_COMPATIBILITY_INVENTORY.filter((item) => item.kind !== "execution_ref_openclaw_id");
  const missingResult = validateLegacyCompatibilityInventory(missing);
  assert.equal(missingResult.valid, false);
  assert.ok(missingResult.errors.some((error) => error.includes("missing kind: execution_ref_openclaw_id")));

  const duplicate = [...LEGACY_COMPATIBILITY_INVENTORY, LEGACY_COMPATIBILITY_INVENTORY[0]!];
  const duplicateResult = validateLegacyCompatibilityInventory(duplicate);
  assert.equal(duplicateResult.valid, false);
  assert.ok(duplicateResult.errors.some((error) => error.includes("duplicate kind: workflow_agent_profile")));

  const incomplete = LEGACY_COMPATIBILITY_INVENTORY.map((item) => item.kind === "workflow_agent_profile"
    ? { ...item, owner: "", read_surfaces: [], removal_target_version: "" }
    : item);
  const incompleteResult = validateLegacyCompatibilityInventory(incomplete);
  assert.equal(incompleteResult.valid, false);
  assert.ok(incompleteResult.errors.some((error) => error.includes("workflow_agent_profile: owner is required")));
  assert.ok(incompleteResult.errors.some((error) => error.includes("workflow_agent_profile: read_surfaces")));
  assert.ok(incompleteResult.errors.some((error) => error.includes("workflow_agent_profile: removal_target_version is required")));
});

test("execution refs and DAG tool normalization record only legacy reads", () => {
  resetTestRoot();
  normalizeExecutionRef({ provider_refs: { task_id: "canonical-task" } }, {
    workspaceId: "default",
    resourceId: "canonical-ref",
  });
  assert.equal(getLegacyCompatibilityTelemetry("default").fallback_reads, 0);

  normalizeExecutionRef({ openclaw_task_id: "legacy-task", openclaw_session_id: "legacy-session" }, {
    workspaceId: "default",
    resourceId: "legacy-ref",
  });
  const afterExecutionRef = getLegacyCompatibilityTelemetry("default");
  assert.equal(afterExecutionRef.fallback_reads, 2);
  assert.deepEqual(afterExecutionRef.recent_events.map((event) => event.field), [
    "execution_ref.openclaw_task_id",
    "execution_ref.openclaw_session_id",
  ]);

  dagDefinitionFromPlannerDraft({
    plannerDraft: {
      draft_template: {
        nodes: [{ id: "task", name: "Task", type: "agent_task", config: { allowed_tools: ["workspace_read_text"] } }],
        edges: [],
        state_schema: {},
        initial_state: {},
        policy: {},
      },
    },
    assignments: [],
    missionSpec: null,
    sourceKind: "model",
    workspaceId: "default",
    title: "Canonical tools",
    objective: "Read the workspace.",
  });
  assert.equal(getLegacyCompatibilityTelemetry("default").fallback_reads, 2);

  dagDefinitionFromPlannerDraft({
    plannerDraft: {
      draft_template: {
        nodes: [{ id: "legacy-task", name: "Legacy Task", type: "agent_task", config: { allowed_tools: ["read"] } }],
        edges: [],
        state_schema: {},
        initial_state: {},
        policy: {},
      },
    },
    assignments: [],
    missionSpec: null,
    sourceKind: "model",
    workspaceId: "default",
    title: "Legacy tools",
    objective: "Read the workspace.",
  });
  const afterToolAlias = getLegacyCompatibilityTelemetry("default");
  assert.equal(afterToolAlias.fallback_reads, 3);
  assert.equal(afterToolAlias.recent_events.at(-1)?.kind, "legacy_tool_alias_read");
  assert.equal(afterToolAlias.recent_events.at(-1)?.resource_id, "legacy-task");
});

test("template agent_profile_bindings compatibility reads are inventoried", () => {
  resetTestRoot();
  const template = buildPublishedTemplate({ template_id: "legacy-binding-inventory" });
  seedTemplate(template);
  assert.equal(getTemplate(template.template_id)?.template_id, template.template_id);
  const telemetry = getLegacyCompatibilityTelemetry("default");
  assert.ok(telemetry.recent_events.some((event) => event.kind === "workflow_agent_profile" && event.field === "agent_profile_bindings"));
});

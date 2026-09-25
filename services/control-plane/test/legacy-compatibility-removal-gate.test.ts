import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateLegacyCompatibilityRemovalGate,
} from "../src/legacy-compatibility-removal-gate.js";
import {
  markLegacyCompatibilityBackupRestoreRehearsal,
  legacyCompatibilityTelemetryDigest,
  startLegacyCompatibilityObservation,
} from "../src/legacy-compatibility-telemetry.js";
import { resetTestRoot } from "./helpers.js";

test("removal gate is blocked by default and reports every missing readiness state", () => {
  resetTestRoot();
  const gate = evaluateLegacyCompatibilityRemovalGate("default", new Date("2026-09-06T00:00:00.000Z"));
  assert.equal(gate.status, "blocked");
  assert.equal(gate.ready, false);
  assert.deepEqual(gate.checks, {
    inventory_complete: true,
    legacy_writes_frozen: false,
    zero_reads_after_cutover: false,
    backup_restore_ready: false,
    production_observation_complete: false,
  });
  assert.deepEqual(gate.production_observation, { complete: false, evidence_ref: null });
  assert.deepEqual(gate.blocked_reasons, [
    "legacy writes are not explicitly frozen",
    "30-day zero-read observation is not satisfied",
    "backup/restore rehearsal is not recorded",
    "production observation evidence is incomplete",
  ]);
});

test("local zero-read and backup evidence cannot claim production observation", () => {
  resetTestRoot();
  startLegacyCompatibilityObservation("default", "2026-08-01T00:00:00.000Z");
  markLegacyCompatibilityBackupRestoreRehearsal("default", "2026-08-02T00:00:00.000Z", "release/backup-restore.json");
  const gate = evaluateLegacyCompatibilityRemovalGate("default", new Date("2026-08-31T00:00:00.000Z"), {
    legacy_writes_frozen: true,
  });
  assert.equal(gate.zero_read_observation.satisfied, true);
  assert.equal(gate.backup_readiness.ready, true);
  assert.equal(gate.checks.production_observation_complete, false);
  assert.equal(gate.ready, false);
  assert.match(gate.blocked_reasons.at(-1) || "", /production observation evidence/);
});

test("gate becomes ready only with explicit freeze and production evidence", () => {
  resetTestRoot();
  startLegacyCompatibilityObservation("default", "2026-08-01T00:00:00.000Z");
  markLegacyCompatibilityBackupRestoreRehearsal("default", "2026-08-02T00:00:00.000Z", "release/backup-restore.json");
  const gate = evaluateLegacyCompatibilityRemovalGate("default", new Date("2026-08-31T00:00:00.000Z"), {
    legacy_writes_frozen: true,
    production_observation_evidence_ref: "release/compatibility-observation-2026-08-31.json",
    production_observation_telemetry_digest: legacyCompatibilityTelemetryDigest("default", new Date("2026-08-31T00:00:00.000Z")),
  });
  assert.equal(gate.status, "ready");
  assert.equal(gate.ready, true);
  assert.deepEqual(gate.blocked_reasons, []);
  assert.equal(gate.production_observation.evidence_ref, "release/compatibility-observation-2026-08-31.json");
});

test("production completion requires a durable evidence reference", () => {
  resetTestRoot();
  startLegacyCompatibilityObservation("default", "2026-08-01T00:00:00.000Z");
  markLegacyCompatibilityBackupRestoreRehearsal("default", "2026-08-02T00:00:00.000Z", "release/backup-restore.json");
  const gate = evaluateLegacyCompatibilityRemovalGate("default", new Date("2026-08-31T00:00:00.000Z"), {
    legacy_writes_frozen: true,
    production_observation_telemetry_digest: "invalid",
  });
  assert.equal(gate.ready, false);
  assert.equal(gate.checks.production_observation_complete, false);
});

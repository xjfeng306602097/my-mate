import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  applyRegisteredDomainMigrations,
  ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION,
  DOMAIN_MIGRATION_DESCRIPTORS,
  orderDomainMigrations,
  WORKFLOW_LEGACY_DOMAIN_MIGRATION,
  WORKFLOW_RUNTIME_DOMAIN_MIGRATION,
  type DomainMigrationDescriptor,
} from "../src/db/domain-migration-registry.js";

test("domain descriptors have stable IDs, checksums and dependency order", () => {
  assert.deepEqual(DOMAIN_MIGRATION_DESCRIPTORS.map((item) => item.id), ["0003-workflow-runtime", "0006-artifact-governance", "0013-artifact-governance-primary-extension", "0015-workflow-legacy-records"]);
  assert.deepEqual(orderDomainMigrations().map((item) => item.id), ["0003-workflow-runtime", "0006-artifact-governance", "0013-artifact-governance-primary-extension", "0015-workflow-legacy-records"]);
  assert.equal(WORKFLOW_RUNTIME_DOMAIN_MIGRATION.dependsOn[0], "0001-system");
  assert.equal(ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION.dependsOn[0], "0003-workflow-runtime");
  assert.equal(WORKFLOW_LEGACY_DOMAIN_MIGRATION.dependsOn[0], "0003-workflow-runtime");
  assert.match(WORKFLOW_RUNTIME_DOMAIN_MIGRATION.checksum, /^[a-f0-9]{64}$/u);
  assert.match(ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION.checksum, /^[a-f0-9]{64}$/u);
});

test("registration sorts shuffled descriptors and callbacks are idempotent", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const applied: string[] = [];
    const descriptors: DomainMigrationDescriptor[] = [
      { ...ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION, apply: (db) => { applied.push("artifact"); ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION.apply(db); } },
      { ...WORKFLOW_RUNTIME_DOMAIN_MIGRATION, apply: (db) => { applied.push("workflow"); WORKFLOW_RUNTIME_DOMAIN_MIGRATION.apply(db); } },
    ];
    assert.deepEqual(applyRegisteredDomainMigrations(database, descriptors).map((item) => item.id), ["0003-workflow-runtime", "0006-artifact-governance"]);
    assert.deepEqual(applied, ["workflow", "artifact"]);
    // CREATE IF NOT EXISTS callbacks may be safely replayed while a caller is
    // still in shadow/backfill phase; no production cutover is implied.
    applyRegisteredDomainMigrations(database, descriptors);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM relational_artifacts").get()?.count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM relational_agent_dags").get()?.count, 0);
  } finally { database.close(); }
});

test("unknown dependencies, duplicate IDs and cycles fail closed", () => {
  const base = WORKFLOW_RUNTIME_DOMAIN_MIGRATION;
  assert.throws(() => orderDomainMigrations([{ ...base, dependsOn: ["9999-missing"] }]), /Unknown dependency/);
  assert.throws(() => orderDomainMigrations([base, { ...base }]), /Duplicate domain migration id/);
  const a = { ...base, id: "0003-a", dependsOn: ["0003-b"] } as unknown as DomainMigrationDescriptor;
  const b = { ...base, id: "0003-b", dependsOn: ["0003-a"] } as unknown as DomainMigrationDescriptor;
  assert.throws(() => orderDomainMigrations([a, b]), /dependency cycle/);
});

import { createHash } from "node:crypto";

import { installWorkflowRuntimeSchema, WORKFLOW_RUNTIME_SCHEMA_SQL, WORKFLOW_RUNTIME_SCHEMA_VERSION } from "../relational/workflow/schema.js";
import { installWorkflowLegacySchema, WORKFLOW_LEGACY_SCHEMA_SQL } from "../relational/workflow/legacy-schema.js";
import { installArtifactGovernancePrimaryExtensionSchema, installArtifactGovernanceSchema, ARTIFACT_GOVERNANCE_BASE_SCHEMA_SQL, ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL, ARTIFACT_GOVERNANCE_SCHEMA_VERSION } from "../relational/artifact-governance/schema.js";

/**
 * Registration is deliberately separate from `applySchemaMigrations`: this
 * lets the migration owner review and compose these domain slices without
 * changing the current production migration runner or cutover behavior.
 */
export interface DomainMigrationDatabase { exec(sql: string): void; }
export interface DomainMigrationDescriptor {
  readonly id: string;
  readonly domain: "workflow-runtime" | "artifact-governance";
  readonly phase: 3 | 6;
  readonly schemaVersion: number;
  readonly dependsOn: readonly string[];
  readonly sql: string;
  readonly checksum: string;
  readonly apply: (database: DomainMigrationDatabase) => void;
}

function checksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export const WORKFLOW_RUNTIME_DOMAIN_MIGRATION: DomainMigrationDescriptor = Object.freeze({
  id: "0003-workflow-runtime",
  domain: "workflow-runtime",
  phase: 3,
  schemaVersion: WORKFLOW_RUNTIME_SCHEMA_VERSION,
  dependsOn: Object.freeze(["0001-system"]),
  sql: WORKFLOW_RUNTIME_SCHEMA_SQL,
  checksum: checksum(WORKFLOW_RUNTIME_SCHEMA_SQL),
  apply: (database: DomainMigrationDatabase) => installWorkflowRuntimeSchema(database),
});

export const ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION: DomainMigrationDescriptor = Object.freeze({
  id: "0006-artifact-governance",
  domain: "artifact-governance",
  phase: 6,
  schemaVersion: ARTIFACT_GOVERNANCE_SCHEMA_VERSION,
  dependsOn: Object.freeze(["0003-workflow-runtime"]),
  sql: ARTIFACT_GOVERNANCE_BASE_SCHEMA_SQL,
  checksum: checksum(ARTIFACT_GOVERNANCE_BASE_SCHEMA_SQL),
  apply: (database: DomainMigrationDatabase) => installArtifactGovernanceSchema(database),
});

export const ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_DOMAIN_MIGRATION: DomainMigrationDescriptor = Object.freeze({
  id: "0013-artifact-governance-primary-extension",
  domain: "artifact-governance",
  phase: 6,
  schemaVersion: ARTIFACT_GOVERNANCE_SCHEMA_VERSION + 1,
  dependsOn: Object.freeze(["0006-artifact-governance"]),
  sql: ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL,
  checksum: checksum(ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL),
  apply: (database: DomainMigrationDatabase) => installArtifactGovernancePrimaryExtensionSchema(database),
});

export const WORKFLOW_LEGACY_DOMAIN_MIGRATION: DomainMigrationDescriptor = Object.freeze({
  id: "0015-workflow-legacy-records",
  domain: "workflow-runtime",
  phase: 3,
  schemaVersion: WORKFLOW_RUNTIME_SCHEMA_VERSION + 1,
  dependsOn: Object.freeze(["0003-workflow-runtime"]),
  sql: WORKFLOW_LEGACY_SCHEMA_SQL,
  checksum: checksum(WORKFLOW_LEGACY_SCHEMA_SQL),
  apply: (database: DomainMigrationDatabase) => installWorkflowLegacySchema(database),
});

export const DOMAIN_MIGRATION_DESCRIPTORS: readonly DomainMigrationDescriptor[] = Object.freeze([
  WORKFLOW_RUNTIME_DOMAIN_MIGRATION,
  ARTIFACT_GOVERNANCE_DOMAIN_MIGRATION,
  ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_DOMAIN_MIGRATION,
  WORKFLOW_LEGACY_DOMAIN_MIGRATION,
]);

/**
 * Stable topological order. Existing core migrations are dependencies owned by
 * another registry; by default only the already released 0001-system ID is
 * considered known. No descriptor is mutated or assigned a new ID here.
 */
export function orderDomainMigrations(
  descriptors: readonly DomainMigrationDescriptor[] = DOMAIN_MIGRATION_DESCRIPTORS,
  knownMigrationIds: ReadonlySet<string> = new Set(["0001-system"]),
): DomainMigrationDescriptor[] {
  const byId = new Map<string, DomainMigrationDescriptor>();
  for (const descriptor of descriptors) {
    if (byId.has(descriptor.id)) throw new Error(`Duplicate domain migration id: ${descriptor.id}`);
    byId.set(descriptor.id, descriptor);
  }
  for (const descriptor of descriptors) {
    for (const dependency of descriptor.dependsOn) {
      if (!byId.has(dependency) && !knownMigrationIds.has(dependency)) {
        throw new Error(`Unknown dependency ${dependency} for domain migration ${descriptor.id}.`);
      }
    }
  }
  const output: DomainMigrationDescriptor[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (knownMigrationIds.has(id)) return;
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Domain migration dependency cycle includes ${id}.`);
    const descriptor = byId.get(id);
    if (!descriptor) throw new Error(`Unknown domain migration ${id}.`);
    visiting.add(id);
    for (const dependency of descriptor.dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
    output.push(descriptor);
  };
  // Descriptor ID is the final deterministic tie-breaker when independent
  // domains are added later.
  [...descriptors].sort((left, right) => left.id.localeCompare(right.id)).forEach((descriptor) => visit(descriptor.id));
  return output;
}

/** Apply only the registered schema callbacks, in dependency order. */
export function applyRegisteredDomainMigrations(
  database: DomainMigrationDatabase,
  descriptors: readonly DomainMigrationDescriptor[] = DOMAIN_MIGRATION_DESCRIPTORS,
  knownMigrationIds?: ReadonlySet<string>,
): readonly DomainMigrationDescriptor[] {
  const ordered = orderDomainMigrations(descriptors, knownMigrationIds);
  for (const descriptor of ordered) descriptor.apply(database);
  return ordered;
}

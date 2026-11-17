import { createHash } from "node:crypto";
import { applyRegisteredSchemaMigrations, type AppliedSchemaMigration, type RegisteredSchemaMigration } from "./migration-runner.js";
import type { RelationalDatabase } from "./sqlite-database.js";
import { applyConversationRelationalSchema, CONVERSATION_RELATIONAL_SCHEMA_DDL } from "../relational/conversation/schema.js";
import {
  applyConversationPrimaryExtensionSchema,
  applyConversationRequestReceiptSchema,
  applyConversationPrimarySchema,
  CONVERSATION_LEGACY_ORPHAN_SESSION_REPAIR_DESCRIPTOR,
  CONVERSATION_PRIMARY_EXTENSION_SCHEMA_DDL,
  CONVERSATION_REQUEST_RECEIPT_SCHEMA_DDL,
  CONVERSATION_INBOX_SCHEMA_SQL,
  CONVERSATION_PRIMARY_SCHEMA_DDL,
  repairLegacyOrphanSessionEnvelopes,
} from "../relational/conversation/primary-schema.js";
import { applyMemoryRelationalSchema, MEMORY_RELATIONAL_SCHEMA_DDL } from "../relational/memory/schema.js";
import { applyMemoryPrimaryExtensionSchema, MEMORY_PRIMARY_EXTENSION_SCHEMA_DDL } from "../relational/memory/primary-extension-schema.js";
import { applyMemoryStateExtensionSchema, MEMORY_STATE_EXTENSION_SCHEMA_DDL } from "../relational/memory/state-extension-schema.js";
import { ensureRegistrySchema, REGISTRY_SCHEMA_SQL } from "../relational/registry/schema.js";
import {
  installWorkflowRuntimePrimaryExtensionSchema,
  installWorkflowAgentResultVerificationSchema,
  installWorkflowAgentResultPartialSchema,
  installWorkflowAuthorityClaimSchema,
  installWorkflowAgentDagBudgetReservationSchema,
  WORKFLOW_AGENT_RESULT_VERIFICATION_SCHEMA_SQL,
  WORKFLOW_AGENT_RESULT_PARTIAL_SCHEMA_DESCRIPTOR,
  WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_SQL,
  WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_V1_SQL,
  WORKFLOW_AGENT_DAG_DISPATCH_BINDING_SCHEMA_DESCRIPTOR,
  WORKFLOW_AGENT_DAG_BUDGET_COST_SCHEMA_DESCRIPTOR,
  WORKFLOW_AUTHORITY_CLAIM_SCHEMA_SQL,
  installWorkflowRuntimeSchema,
  repairWorkflowInternalDagPlaceholderMarkers,
  WORKFLOW_INTERNAL_DAG_PLACEHOLDER_REPAIR_DESCRIPTOR,
  WORKFLOW_RUNTIME_PRIMARY_EXTENSION_SCHEMA_SQL,
  WORKFLOW_RUNTIME_SCHEMA_SQL,
} from "../relational/workflow/schema.js";
import { ARTIFACT_GOVERNANCE_BASE_SCHEMA_SQL, ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL, installArtifactGovernancePrimaryExtensionSchema, installArtifactGovernanceSchema } from "../relational/artifact-governance/schema.js";
import { installRegistryExtraSchema, REGISTRY_EXTRA_SCHEMA_SQL } from "../relational/registry/extra-schema.js";
import { installRegistrySkillPackageDigestSchema, REGISTRY_SKILL_PACKAGE_DIGEST_SCHEMA_SQL } from "../relational/registry/skill-package-digest-schema.js";
import { installWorkflowLegacySchema, WORKFLOW_LEGACY_SCHEMA_SQL } from "../relational/workflow/legacy-schema.js";
import { installWorkflowLegacyRunSchema, WORKFLOW_LEGACY_RUN_SCHEMA_SQL } from "../relational/workflow/legacy-run-schema.js";

function canonical(statements: readonly string[]): string {
  return statements.map((statement) => statement.trim()).filter(Boolean).join("\n;\n");
}

function digest(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

function registration(id: string, sql: string, apply: (database: RelationalDatabase) => void): RegisteredSchemaMigration {
  return { id, canonicalSql: sql, checksum: digest(sql), apply };
}

/** The append-only domain sequence layered on top of core `0001-system`. */
export const ALL_DOMAIN_SCHEMA_REGISTRATIONS: readonly RegisteredSchemaMigration[] = [
  registration("conversation:0002", canonical(CONVERSATION_RELATIONAL_SCHEMA_DDL), (database) => applyConversationRelationalSchema(database.database)),
  registration("workflow:0003", WORKFLOW_RUNTIME_SCHEMA_SQL, (database) => installWorkflowRuntimeSchema(database)),
  registration("registry:0004", REGISTRY_SCHEMA_SQL, (database) => ensureRegistrySchema(database)),
  registration("memory:0005", canonical(MEMORY_RELATIONAL_SCHEMA_DDL), (database) => applyMemoryRelationalSchema(database.database)),
  registration("artifact:0006", ARTIFACT_GOVERNANCE_BASE_SCHEMA_SQL, (database) => installArtifactGovernanceSchema(database)),
  registration("conversation:0007", canonical(CONVERSATION_PRIMARY_SCHEMA_DDL), (database) => applyConversationPrimarySchema(database.database)),
  registration("memory:0008", canonical(MEMORY_PRIMARY_EXTENSION_SCHEMA_DDL), (database) => applyMemoryPrimaryExtensionSchema(database.database)),
  // Registry v2 adds provider identity/envelopes and Skill Platform records.
  // Keep 0004 immutable for databases that already applied the original DDL.
  registration("registry:0009", REGISTRY_SCHEMA_SQL, (database) => ensureRegistrySchema(database)),
  registration("conversation:0010", canonical(CONVERSATION_PRIMARY_EXTENSION_SCHEMA_DDL), (database) => applyConversationPrimaryExtensionSchema(database.database)),
  registration("memory:0011", canonical(MEMORY_STATE_EXTENSION_SCHEMA_DDL), (database) => applyMemoryStateExtensionSchema(database.database)),
  registration("workflow:0012", WORKFLOW_RUNTIME_PRIMARY_EXTENSION_SCHEMA_SQL, (database) => installWorkflowRuntimePrimaryExtensionSchema(database)),
  registration("artifact:0013", ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL, (database) => installArtifactGovernancePrimaryExtensionSchema(database)),
  registration("registry:0014", REGISTRY_EXTRA_SCHEMA_SQL, (database) => installRegistryExtraSchema(database)),
  registration("workflow:0015", WORKFLOW_LEGACY_SCHEMA_SQL, (database) => installWorkflowLegacySchema(database)),
  registration("workflow:0016", WORKFLOW_LEGACY_RUN_SCHEMA_SQL, (database) => installWorkflowLegacyRunSchema(database)),
  registration("conversation:0017", CONVERSATION_LEGACY_ORPHAN_SESSION_REPAIR_DESCRIPTOR, (database) => {
    repairLegacyOrphanSessionEnvelopes(database.database);
  }),
  registration("workflow:0018", WORKFLOW_INTERNAL_DAG_PLACEHOLDER_REPAIR_DESCRIPTOR, (database) => {
    repairWorkflowInternalDagPlaceholderMarkers(database.database);
  }),
  registration("workflow:0019", WORKFLOW_AUTHORITY_CLAIM_SCHEMA_SQL, (database) => {
    installWorkflowAuthorityClaimSchema(database);
  }),
  registration("workflow:0020", WORKFLOW_AGENT_RESULT_VERIFICATION_SCHEMA_SQL, (database) => {
    installWorkflowAgentResultVerificationSchema(database);
  }),
  registration("workflow:0021", WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_V1_SQL, (database) => {
    installWorkflowAgentDagBudgetReservationSchema(database);
  }),
  registration("registry:0022", REGISTRY_SKILL_PACKAGE_DIGEST_SCHEMA_SQL, (database) => {
    installRegistrySkillPackageDigestSchema(database);
  }),
  registration("conversation:0023", canonical(CONVERSATION_REQUEST_RECEIPT_SCHEMA_DDL), (database) => {
    applyConversationRequestReceiptSchema(database.database);
  }),
  registration("workflow:0024", WORKFLOW_AGENT_DAG_DISPATCH_BINDING_SCHEMA_DESCRIPTOR, (database) => {
    installWorkflowAgentDagBudgetReservationSchema(database);
  }),
  registration("conversation:0025", CONVERSATION_INBOX_SCHEMA_SQL, (database) => {
    database.exec(CONVERSATION_INBOX_SCHEMA_SQL);
  }),
  registration("workflow:0026", WORKFLOW_AGENT_RESULT_PARTIAL_SCHEMA_DESCRIPTOR, (database) => {
    installWorkflowAgentResultPartialSchema(database);
  }),
  registration("workflow:0027", WORKFLOW_AGENT_DAG_BUDGET_COST_SCHEMA_DESCRIPTOR, (database) => {
    installWorkflowAgentDagBudgetReservationSchema(database);
  }),
];

export function applyAllDomainSchemaMigrations(
  database: RelationalDatabase,
  options: { readonly appVersion?: string | null; readonly now?: () => Date } = {},
): AppliedSchemaMigration[] {
  return applyRegisteredSchemaMigrations(database, ALL_DOMAIN_SCHEMA_REGISTRATIONS, options);
}

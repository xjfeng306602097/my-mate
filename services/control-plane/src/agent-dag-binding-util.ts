import type { AgentDagNode } from "./types.js";
import { dependencyResultFieldDigest } from "./dependency-result-content.js";

/**
 * A dependency pin identifies the producer payload independently from its
 * mutable verification projection.  This keeps Reviewer verification from
 * changing the identity of the result that downstream nodes consume.
 */
export function dependencyBindingMigrationEnabled(node: AgentDagNode): boolean {
  const metadata = node.metadata || {};
  return metadata.dependency_result_binding_mode === "legacy_latest"
    || metadata.dependency_binding_migration_mode === "legacy_latest"
    || metadata.legacy_dependency_result_migration === true;
}

export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

export function dependencyFieldDigest(value: unknown): string {
  return dependencyResultFieldDigest(value);
}

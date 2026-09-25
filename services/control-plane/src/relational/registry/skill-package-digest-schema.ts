import type { RegistrySchemaDatabase } from "./schema.js";

export const REGISTRY_SKILL_PACKAGE_DIGEST_SCHEMA_SQL = `
ALTER TABLE skill_package_catalog ADD COLUMN package_digest TEXT;
ALTER TABLE skill_invocations ADD COLUMN package_digest TEXT;
`;

export function installRegistrySkillPackageDigestSchema(database: RegistrySchemaDatabase): void {
  const catalogColumns = database.prepare("PRAGMA table_info(skill_package_catalog)").all() as Array<{ name?: string }>;
  if (!catalogColumns.some((column) => column.name === "package_digest")) database.exec("ALTER TABLE skill_package_catalog ADD COLUMN package_digest TEXT");
  const invocationColumns = database.prepare("PRAGMA table_info(skill_invocations)").all() as Array<{ name?: string }>;
  if (!invocationColumns.some((column) => column.name === "package_digest")) database.exec("ALTER TABLE skill_invocations ADD COLUMN package_digest TEXT");
}

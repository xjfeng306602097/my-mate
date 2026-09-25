import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "./config.js";
import { ALL_DOMAIN_SCHEMA_REGISTRATIONS, applyAllDomainSchemaMigrations } from "./db/all-domain-schema-registrations.js";
import { openRelationalDatabase, type RelationalDatabase } from "./db/sqlite-database.js";
import { getDefaultRelationalRuntimeCapabilities } from "./relational-runtime-capabilities.js";
import { getRelationalCutoverStatus, type RelationalCutoverPhase } from "./relational-cutover.js";
import { inspectPersistenceCoverage } from "./storage-persistence-inventory.js";
import { getJsonStorageBackendKind } from "./storage-backend.js";

const PRIMARY_PHASES = new Set<RelationalCutoverPhase>([
  "relational_primary",
  "relational_only",
  "compatibility_removed",
]);

// Desktop startup can spend tens of seconds recovering runtime metadata before
// the supervisor probes /health. Keep the bounded snapshot warm across that
// window; explicit full-coverage diagnostics bypass this cache entirely.
const FAST_GATE_CACHE_TTL_MS = 5 * 60_000;
let fastGateCache: {
  databasePath: string;
  expiresAt: number;
  status: RelationalRuntimeGateStatus;
} | null = null;

function databasePath(): string {
  return path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hasTable(database: RelationalDatabase, table: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

/**
 * Applies append-only domain migrations before evaluating a relational-primary
 * startup gate. This is deliberately limited to databases that already claim
 * a relational primary phase: it upgrades an existing primary profile in
 * place, then leaves the gate responsible for rejecting any incompatible
 * schema, adapter, or cutover evidence.
 */
export function applyRelationalPrimaryStartupMigrations(): void {
  const target = databasePath();
  if (!fs.existsSync(target)) return;
  const database = openRelationalDatabase(target);
  try {
    if (!hasTable(database, "schema_migrations") || !hasTable(database, "domain_cutovers")) return;
    const primary = database.prepare(`SELECT 1 FROM domain_cutovers
      WHERE phase IN ('relational_primary', 'relational_only', 'compatibility_removed') LIMIT 1`).get();
    if (!primary) return;
    const knownMigrationIds = new Set(["0001", ...ALL_DOMAIN_SCHEMA_REGISTRATIONS.map((migration) => migration.id)]);
    const unknownMigrations = database.prepare("SELECT migration_id FROM schema_migrations ORDER BY migration_id").all()
      .map((entry) => String(asRecord(entry)?.migration_id || ""))
      .filter((migrationId) => !knownMigrationIds.has(migrationId));
    if (unknownMigrations.length) {
      throw new Error(`RELATIONAL_STARTUP_GATE_BLOCKED: unknown relational migration ledger entries: ${unknownMigrations.join(", ")}`);
    }
    applyAllDomainSchemaMigrations(database, { appVersion: process.env.npm_package_version || null });
    fastGateCache = null;
  } finally {
    database.close();
  }
}

export interface RelationalRuntimeGateStatus {
  readonly available: boolean;
  readonly database_path: string | null;
  readonly source: "sqlite-kv" | "unavailable";
  readonly backend_kind: string;
  readonly primary_domains: readonly string[];
  readonly primary_compatible: boolean;
  readonly failure: string | null;
  readonly unknown_roots: readonly string[];
  readonly migration_status: {
    readonly applied_count: number;
    readonly latest_id: string | null;
    readonly complete: boolean;
  };
  readonly domains: readonly {
    readonly domain: string;
    readonly phase: RelationalCutoverPhase | "missing";
    readonly primary_source: "json_records" | "relational" | "missing";
    readonly compatible: boolean | null;
    readonly failure: string | null;
  }[];
}

function unavailable(input: {
  databasePath?: string | null;
  backendKind?: string;
  failure?: string | null;
} = {}): RelationalRuntimeGateStatus {
  return {
    available: false,
    database_path: input.databasePath ?? null,
    source: "unavailable",
    backend_kind: input.backendKind || getJsonStorageBackendKind(),
    primary_domains: [],
    primary_compatible: true,
    failure: input.failure || null,
    unknown_roots: [],
    migration_status: { applied_count: 0, latest_id: null, complete: false },
    domains: [],
  };
}

/** Read-only snapshot used by startup and health endpoints. */
export interface RelationalRuntimeGateOptions {
  /**
   * The persistence-coverage query is intentionally opt-in for startup and
   * health probes.  It groups the compatibility `json_records` table and can
   * be very expensive on a long-lived SQLite file (the table may be several
   * gigabytes).  Full coverage remains available to diagnostics/cutover
   * callers by leaving this enabled.
   */
  readonly includePersistenceCoverage?: boolean;
}

export function inspectRelationalRuntimeGate(
  options: RelationalRuntimeGateOptions = {},
): RelationalRuntimeGateStatus {
  const target = databasePath();
  const backendKind = getJsonStorageBackendKind();
  const fastPath = options.includePersistenceCoverage === false;
  if (fastPath && fastGateCache && fastGateCache.databasePath === target && fastGateCache.expiresAt > Date.now()) {
    return fastGateCache.status;
  }
  if (!fs.existsSync(target)) {
    const status = unavailable({ databasePath: target, backendKind });
    if (fastPath) fastGateCache = { databasePath: target, expiresAt: Date.now() + FAST_GATE_CACHE_TTL_MS, status };
    return status;
  }
  try {
    const cutover = getRelationalCutoverStatus(target);
    const database = openRelationalDatabase(target, { readonlyPath: true });
    try {
      const inventory = options.includePersistenceCoverage !== false && hasTable(database, "json_records")
        ? inspectPersistenceCoverage(database)
        : { unclassified_roots: [] as string[] };
      const migrations = hasTable(database, "schema_migrations")
        ? database.prepare("SELECT migration_id FROM schema_migrations ORDER BY migration_id").all()
        : [];
      const latestMigration = migrations.at(-1);
      const migrationStatus = {
        applied_count: migrations.length,
        latest_id: String(asRecord(latestMigration)?.migration_id || "") || null,
        complete: migrations.length > 0 && hasTable(database, "domain_cutovers"),
      };
      const capabilities = getDefaultRelationalRuntimeCapabilities();
      const domains = cutover.domains.map((entry) => {
        if (!PRIMARY_PHASES.has(entry.phase)) {
          return {
            domain: entry.domain,
            phase: entry.phase,
            primary_source: entry.primarySource,
            compatible: null,
            failure: null,
          };
        }
        let compatible = backendKind === "sqlite";
        let failure: string | null = compatible ? null : "Control Plane is not using the SQLite backend.";
        if (compatible && (entry.primarySource !== "relational" || !entry.watermark)) {
          compatible = false;
          failure = "Relational primary phase lacks a relational source watermark.";
        }
        const capability = capabilities[entry.domain];
        if (compatible && (!capability || !capability.reader || !capability.writer)) {
          compatible = false;
          failure = "No registered relational reader/writer capability is available.";
        }
        if (compatible && capability) {
          try {
            compatible = capability.isActive({ domain: entry.domain as never, database });
            if (!compatible) failure = "The installed relational adapter is not active for the current schema.";
          } catch (error) {
            compatible = false;
            failure = error instanceof Error ? error.message : String(error);
          }
        }
        if (inventory.unclassified_roots.length && compatible) {
          compatible = false;
          failure = `Unclassified persistence roots: ${inventory.unclassified_roots.join(", ")}`;
        }
        return {
          domain: entry.domain,
          phase: entry.phase,
          primary_source: entry.primarySource,
          compatible,
          failure,
        };
      });
      const primaryDomains = domains.filter((entry) => PRIMARY_PHASES.has(entry.phase)).map((entry) => entry.domain);
      const failures = domains.filter((entry) => entry.compatible === false).map((entry) => `${entry.domain}: ${entry.failure || "incompatible"}`);
      const status = {
        available: true,
        database_path: target,
        source: cutover.source,
        backend_kind: backendKind,
        primary_domains: primaryDomains,
        primary_compatible: failures.length === 0,
        failure: failures.length ? failures.join("; ") : null,
        unknown_roots: inventory.unclassified_roots,
        migration_status: migrationStatus,
        domains,
      };
      if (fastPath) fastGateCache = { databasePath: target, expiresAt: Date.now() + FAST_GATE_CACHE_TTL_MS, status };
      return status;
    } finally {
      database.close();
    }
  } catch (error) {
    const status = unavailable({
      databasePath: target,
      backendKind,
      failure: error instanceof Error ? error.message : String(error),
    });
    if (fastPath) fastGateCache = { databasePath: target, expiresAt: Date.now() + FAST_GATE_CACHE_TTL_MS, status };
    return status;
  }
}

/** Fail closed only when persisted state claims a relational primary. */
export function assertRelationalRuntimeStartupGate(): RelationalRuntimeGateStatus {
  // Startup must not run a full compatibility-root inventory.  That query is
  // correct for cutover/diagnostic reports but scans the entire json_records
  // table and can otherwise keep Desktop in its startup screen for minutes.
  // Relational domain/capability checks below are still fail-closed.
  const status = inspectRelationalRuntimeGate({ includePersistenceCoverage: false });
  if (status.primary_domains.length && (!status.available || !status.primary_compatible)) {
    throw new Error(`RELATIONAL_STARTUP_GATE_BLOCKED: ${status.failure || "relational primary state is incompatible with this runtime"}`);
  }
  return status;
}

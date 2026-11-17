import fs from "node:fs";
import path from "node:path";

import type { JsonStorageBackend } from "./storage-backend.js";

const GIB = 1024 * 1024 * 1024;
const DEFAULT_WARNING_BYTES = 5 * GIB;
const DEFAULT_CRITICAL_BYTES = 10 * GIB;
const DEFAULT_TEMPORARY_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// These are materialized projections. Their source-of-truth records live in
// the normal stores, so removing them only schedules an on-demand rebuild.
const REBUILDABLE_DERIVED_RELATIVE_DIRS = [
  "observability-run-index",
  "observability-dirty",
  path.join("_indexes", "session-recall"),
  path.join("_indexes", "memory-retrieval"),
  path.join("_indexes", "memory-knowledge"),
] as const;

export type StorageCapacityStatus = "ok" | "warning" | "critical";
export type StorageCompactionCandidateKind = "derived_index" | "stale_temporary_file" | "empty_directory";

export interface StorageLifecyclePolicy {
  warning_bytes: number;
  critical_bytes: number;
  temporary_file_max_age_ms: number;
}

export interface StorageCapacityReport {
  backend_kind: string;
  data_directory: string;
  used_bytes: number;
  warning_bytes: number;
  critical_bytes: number;
  status: StorageCapacityStatus;
  alert: {
    code: "storage_capacity_warning" | "storage_capacity_critical";
    message: string;
  } | null;
}

export interface StorageCompactionCandidate {
  kind: StorageCompactionCandidateKind;
  path: string;
  bytes: number;
  reason: string;
}

export interface StorageCompactionPlan {
  backend_kind: string;
  data_directory: string;
  generated_at: string;
  dry_run: true;
  candidates: StorageCompactionCandidate[];
  estimated_reclaimable_bytes: number;
  canonical_records_protected: true;
}

export interface StorageCompactionResult extends Omit<StorageCompactionPlan, "dry_run"> {
  dry_run: boolean;
  removed: StorageCompactionCandidate[];
  errors: Array<{ path: string; message: string }>;
  completed_at: string;
}

export interface StorageLifecycleHealth {
  capacity: StorageCapacityReport;
  retention: {
    canonical_records_auto_delete: false;
    temporary_file_max_age_ms: number;
    rebuildable_derived_directories: readonly string[];
  };
}

export interface StorageLifecycleOptions {
  dataDir: string;
  backendKind: string;
  storage?: Pick<JsonStorageBackend, "listDirs" | "listJsonFiles" | "readJson" | "removeJson">;
  policy?: Partial<StorageLifecyclePolicy>;
  now?: Date;
}

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function normalizePolicy(policy?: {
  warning_bytes?: unknown;
  critical_bytes?: unknown;
  temporary_file_max_age_ms?: unknown;
}): StorageLifecyclePolicy {
  const warningBytes = positiveInteger(policy?.warning_bytes, DEFAULT_WARNING_BYTES);
  const requestedCriticalBytes = positiveInteger(policy?.critical_bytes, DEFAULT_CRITICAL_BYTES);
  return {
    warning_bytes: warningBytes,
    // A malformed threshold must never downgrade a critical condition.
    critical_bytes: Math.max(warningBytes + 1, requestedCriticalBytes),
    temporary_file_max_age_ms: positiveInteger(
      policy?.temporary_file_max_age_ms,
      DEFAULT_TEMPORARY_FILE_MAX_AGE_MS,
    ),
  };
}

export function resolveStorageLifecyclePolicy(
  env: NodeJS.ProcessEnv = process.env,
): StorageLifecyclePolicy {
  return normalizePolicy({
    warning_bytes: env.MY_MATE_STORAGE_CAPACITY_WARNING_BYTES,
    critical_bytes: env.MY_MATE_STORAGE_CAPACITY_CRITICAL_BYTES,
    temporary_file_max_age_ms: env.MY_MATE_STORAGE_TEMPORARY_FILE_MAX_AGE_MS,
  });
}

function collectPhysicalEntries(root: string): {
  files: Array<{ path: string; bytes: number; mtime_ms: number }>;
  emptyDirectories: string[];
} {
  const files: Array<{ path: string; bytes: number; mtime_ms: number }> = [];
  const emptyDirectories: string[] = [];
  if (!fs.existsSync(root)) return { files, emptyDirectories };

  const visit = (directory: string): boolean => {
    let hasEntries = false;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      // Do not follow symlinks. Lifecycle maintenance may only affect data
      // physically owned by this data root.
      if (entry.isSymbolicLink()) {
        hasEntries = true;
        continue;
      }
      if (entry.isDirectory()) {
        if (visit(entryPath)) hasEntries = true;
        continue;
      }
      if (!entry.isFile()) {
        hasEntries = true;
        continue;
      }
      const stat = fs.statSync(entryPath);
      files.push({ path: entryPath, bytes: stat.size, mtime_ms: stat.mtimeMs });
      hasEntries = true;
    }
    if (!hasEntries && directory !== root) emptyDirectories.push(directory);
    return hasEntries;
  };

  visit(root);
  return { files, emptyDirectories };
}

function isTemporaryFile(filePath: string): boolean {
  return path.basename(filePath).endsWith(".tmp");
}

function serializedBytes(storage: NonNullable<StorageLifecycleOptions["storage"]>, filePath: string): number {
  try {
    return Buffer.byteLength(JSON.stringify(storage.readJson<unknown>(filePath)), "utf8");
  } catch {
    // An unreadable derived entry is still safe to remove; it is deliberately
    // not allowed to turn into a permanent capacity leak.
    return 0;
  }
}

function listDerivedIndexCandidates(input: StorageLifecycleOptions, root: string): StorageCompactionCandidate[] {
  if (!input.storage) return [];
  const candidates: StorageCompactionCandidate[] = [];
  const visited = new Set<string>();
  const visit = (directory: string): void => {
    const resolvedDirectory = path.resolve(directory);
    if (visited.has(resolvedDirectory) || !isWithin(root, resolvedDirectory)) return;
    // FileJsonStorageBackend creates a directory as part of list calls. Do
    // not let a read-only dry-run manufacture empty derived directories.
    if (input.backendKind === "file-json" && !fs.existsSync(resolvedDirectory)) return;
    visited.add(resolvedDirectory);
    for (const filePath of input.storage!.listJsonFiles(resolvedDirectory)) {
      const resolvedFile = path.resolve(filePath);
      if (!isWithin(root, resolvedFile)) continue;
      candidates.push({
        kind: "derived_index",
        path: resolvedFile,
        bytes: serializedBytes(input.storage!, resolvedFile),
        reason: "rebuildable derived index; rebuilt from canonical records on demand",
      });
    }
    for (const child of input.storage!.listDirs(resolvedDirectory)) visit(child);
  };
  for (const relativeDirectory of REBUILDABLE_DERIVED_RELATIVE_DIRS) visit(path.join(root, relativeDirectory));
  return candidates;
}

export function assessStorageCapacity(input: Pick<StorageLifecycleOptions, "dataDir" | "backendKind" | "policy">): StorageCapacityReport {
  const root = path.resolve(input.dataDir);
  const policy = normalizePolicy(input.policy);
  const usedBytes = collectPhysicalEntries(root).files.reduce((total, file) => total + file.bytes, 0);
  const status: StorageCapacityStatus = usedBytes >= policy.critical_bytes
    ? "critical"
    : usedBytes >= policy.warning_bytes ? "warning" : "ok";
  const alert = status === "ok" ? null : {
    code: status === "critical" ? "storage_capacity_critical" : "storage_capacity_warning",
    message: status === "critical"
      ? `Storage uses ${usedBytes} bytes, at or above the critical threshold of ${policy.critical_bytes} bytes.`
      : `Storage uses ${usedBytes} bytes, at or above the warning threshold of ${policy.warning_bytes} bytes.`,
  } as const;
  return {
    backend_kind: input.backendKind,
    data_directory: root,
    used_bytes: usedBytes,
    warning_bytes: policy.warning_bytes,
    critical_bytes: policy.critical_bytes,
    status,
    alert,
  };
}

export function planStorageCompaction(input: StorageLifecycleOptions): StorageCompactionPlan {
  const root = path.resolve(input.dataDir);
  const policy = normalizePolicy(input.policy);
  const now = input.now || new Date();
  const physical = collectPhysicalEntries(root);
  const candidates = listDerivedIndexCandidates(input, root);
  const knownPaths = new Set(candidates.map((candidate) => candidate.path));
  const temporaryCutoff = now.getTime() - policy.temporary_file_max_age_ms;

  for (const file of physical.files) {
    if (!isTemporaryFile(file.path) || file.mtime_ms > temporaryCutoff || knownPaths.has(file.path)) continue;
    candidates.push({
      kind: "stale_temporary_file",
      path: file.path,
      bytes: file.bytes,
      reason: `temporary file older than ${policy.temporary_file_max_age_ms} ms`,
    });
  }
  for (const directory of physical.emptyDirectories) {
    candidates.push({
      kind: "empty_directory",
      path: directory,
      bytes: 0,
      reason: "empty directory contains no records",
    });
  }
  candidates.sort((left, right) => left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind));
  return {
    backend_kind: input.backendKind,
    data_directory: root,
    generated_at: now.toISOString(),
    dry_run: true,
    candidates,
    estimated_reclaimable_bytes: candidates.reduce((total, candidate) => total + candidate.bytes, 0),
    canonical_records_protected: true,
  };
}

export function compactStorage(input: StorageLifecycleOptions & { dryRun?: boolean }): StorageCompactionResult {
  const plan = planStorageCompaction(input);
  const dryRun = input.dryRun !== false;
  const removed: StorageCompactionCandidate[] = [];
  const errors: StorageCompactionResult["errors"] = [];
  if (!dryRun) {
    // Parents may only become empty after their child directories have been
    // removed, so execute directory candidates deepest-first.
    const orderedCandidates = [
      ...plan.candidates.filter((candidate) => candidate.kind !== "empty_directory"),
      ...plan.candidates
        .filter((candidate) => candidate.kind === "empty_directory")
        .sort((left, right) => right.path.length - left.path.length || left.path.localeCompare(right.path)),
    ];
    for (const candidate of orderedCandidates) {
      try {
        if (candidate.kind === "derived_index") {
          if (!input.storage) throw new Error("A storage backend is required to compact derived index records.");
          input.storage.removeJson(candidate.path);
        } else if (candidate.kind === "stale_temporary_file") {
          fs.rmSync(candidate.path, { force: true });
        } else {
          fs.rmdirSync(candidate.path);
        }
        removed.push(candidate);
      } catch (error) {
        errors.push({ path: candidate.path, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return {
    ...plan,
    dry_run: dryRun,
    removed,
    errors,
    completed_at: (input.now || new Date()).toISOString(),
  };
}

export function getStorageLifecycleHealth(input: StorageLifecycleOptions): StorageLifecycleHealth {
  const policy = normalizePolicy(input.policy);
  return {
    capacity: assessStorageCapacity(input),
    retention: {
      canonical_records_auto_delete: false,
      temporary_file_max_age_ms: policy.temporary_file_max_age_ms,
      rebuildable_derived_directories: REBUILDABLE_DERIVED_RELATIVE_DIRS,
    },
  };
}

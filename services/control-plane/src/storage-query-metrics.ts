import { AsyncLocalStorage } from "node:async_hooks";

export type StorageQueryOperation =
  | "exists"
  | "list_dirs"
  | "list_json_files"
  | "list_json_files_page"
  | "read_json";

export interface StorageQueryMetrics {
  backend_kind: string | null;
  operation_count: number;
  operations: Record<StorageQueryOperation, number>;
  full_list_count: number;
  paged_list_count: number;
  directory_entries_examined: number;
  index_rows_returned: number;
  paths_returned: number;
  json_records_read: number;
  json_bytes_read: number;
  storage_duration_ms: number;
}

interface StorageQueryObservation {
  backendKind: string;
  operation: StorageQueryOperation;
  durationMs: number;
  directoryEntriesExamined?: number;
  indexRowsReturned?: number;
  pathsReturned?: number;
  jsonBytesRead?: number;
}

const storageQueryMetrics = new AsyncLocalStorage<StorageQueryMetrics>();

function createMetrics(): StorageQueryMetrics {
  return {
    backend_kind: null,
    operation_count: 0,
    operations: {
      exists: 0,
      list_dirs: 0,
      list_json_files: 0,
      list_json_files_page: 0,
      read_json: 0,
    },
    full_list_count: 0,
    paged_list_count: 0,
    directory_entries_examined: 0,
    index_rows_returned: 0,
    paths_returned: 0,
    json_records_read: 0,
    json_bytes_read: 0,
    storage_duration_ms: 0,
  };
}

function snapshotMetrics(metrics: StorageQueryMetrics): StorageQueryMetrics {
  return {
    ...metrics,
    operations: { ...metrics.operations },
    storage_duration_ms: Number(metrics.storage_duration_ms.toFixed(3)),
  };
}

export function formatStorageQueryMetricsHeader(metrics: StorageQueryMetrics, payloadBytes?: number): string {
  return [
    `backend=${metrics.backend_kind || "none"}`,
    `operations=${metrics.operation_count}`,
    `full_lists=${metrics.full_list_count}`,
    `paged_lists=${metrics.paged_list_count}`,
    `directory_entries=${metrics.directory_entries_examined}`,
    `index_rows=${metrics.index_rows_returned}`,
    `paths=${metrics.paths_returned}`,
    `records=${metrics.json_records_read}`,
    `json_bytes=${metrics.json_bytes_read}`,
    ...(payloadBytes === undefined ? [] : [`payload_bytes=${Math.max(0, payloadBytes)}`]),
  ].join(";");
}

export function runInStorageQueryMetricsScope<T>(
  callback: (snapshot: () => StorageQueryMetrics) => T,
): T {
  const metrics = createMetrics();
  return storageQueryMetrics.run(metrics, () => callback(() => snapshotMetrics(metrics)));
}

export function recordStorageQueryObservation(observation: StorageQueryObservation): void {
  const metrics = storageQueryMetrics.getStore();
  if (!metrics) return;
  if (metrics.backend_kind === null) metrics.backend_kind = observation.backendKind;
  else if (metrics.backend_kind !== observation.backendKind) metrics.backend_kind = "mixed";
  metrics.operation_count += 1;
  metrics.operations[observation.operation] += 1;
  if (observation.operation === "list_json_files") metrics.full_list_count += 1;
  if (observation.operation === "list_json_files_page") metrics.paged_list_count += 1;
  metrics.directory_entries_examined += Math.max(0, observation.directoryEntriesExamined || 0);
  metrics.index_rows_returned += Math.max(0, observation.indexRowsReturned || 0);
  metrics.paths_returned += Math.max(0, observation.pathsReturned || 0);
  if (observation.operation === "read_json") metrics.json_records_read += 1;
  metrics.json_bytes_read += Math.max(0, observation.jsonBytesRead || 0);
  metrics.storage_duration_ms += Math.max(0, observation.durationMs);
}

export function captureStorageQueryMetricsSync<T>(callback: () => T): {
  result: T;
  metrics: StorageQueryMetrics;
} {
  const metrics = createMetrics();
  const result = storageQueryMetrics.run(metrics, callback);
  return { result, metrics: snapshotMetrics(metrics) };
}

export async function captureStorageQueryMetrics<T>(callback: () => Promise<T> | T): Promise<{
  result: T;
  metrics: StorageQueryMetrics;
}> {
  const metrics = createMetrics();
  const result = await storageQueryMetrics.run(metrics, callback);
  return { result, metrics: snapshotMetrics(metrics) };
}

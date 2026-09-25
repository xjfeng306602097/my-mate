import type { MemoryRecord } from "./types.js";

export interface MemoryFunnelEvaluationCase {
  expected_memory_ids: readonly string[];
  retrieved_memory_ids: readonly string[];
  retrieved_records?: readonly Pick<MemoryRecord, "memory_id" | "workspace_id" | "scope_kind" | "scope_id" | "status" | "expires_at">[];
  workspace_id?: string;
  scope_kind?: string;
  scope_id?: string;
  now?: string;
}

export interface MemoryFunnelEvaluation {
  cases: number;
  precision: number;
  recall: number;
  expiry_leak_rate: number;
  scope_violation_rate: number;
  metadata_missing_rate: number;
  passed: boolean;
  checks: Record<string, boolean>;
}

/** Provider-free retrieval gate for release and regression tests. */
export function evaluateMemoryFunnel(
  cases: readonly MemoryFunnelEvaluationCase[],
  thresholds: { precision?: number; recall?: number; expiryLeakRate?: number; scopeViolationRate?: number } = {},
): MemoryFunnelEvaluation {
  let truePositive = 0; let retrieved = 0; let expected = 0; let expiryLeaks = 0; let scopeViolations = 0; let metadataMissing = 0;
  for (const item of cases) {
    const expectedIds = new Set(item.expected_memory_ids);
    const retrievedIds = new Set(item.retrieved_memory_ids);
    expected += expectedIds.size; retrieved += retrievedIds.size;
    truePositive += [...retrievedIds].filter((id) => expectedIds.has(id)).length;
    const records = new Map((item.retrieved_records || [])
      .filter((record) => retrievedIds.has(record.memory_id))
      .map((record) => [record.memory_id, record]));
    metadataMissing += retrievedIds.size - records.size;
    const now = Date.parse(item.now || new Date().toISOString());
    for (const record of records.values()) {
      if (record.status === "expired" || (record.expires_at && Date.parse(record.expires_at) <= now)) expiryLeaks += 1;
      if ((item.workspace_id && record.workspace_id !== item.workspace_id) || (item.scope_kind && record.scope_kind !== item.scope_kind) || (item.scope_id && record.scope_id !== item.scope_id)) scopeViolations += 1;
    }
  }
  const precision = retrieved ? truePositive / retrieved : 1;
  const recall = expected ? truePositive / expected : 1;
  const expiryLeakRate = retrieved ? expiryLeaks / retrieved : 0;
  const scopeViolationRate = retrieved ? scopeViolations / retrieved : 0;
  const metadataMissingRate = retrieved ? metadataMissing / retrieved : 0;
  const checks = {
    precision: precision >= (thresholds.precision ?? 1),
    recall: recall >= (thresholds.recall ?? 1),
    expiry: expiryLeakRate <= (thresholds.expiryLeakRate ?? 0),
    scope: scopeViolationRate <= (thresholds.scopeViolationRate ?? 0),
    metadata: metadataMissing === 0,
  };
  return { cases: cases.length, precision, recall, expiry_leak_rate: expiryLeakRate, scope_violation_rate: scopeViolationRate, metadata_missing_rate: metadataMissingRate, passed: Object.values(checks).every(Boolean), checks };
}

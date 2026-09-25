import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MEMORY_LIFECYCLE_EVENTS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { MemoryLifecycleEvent, MemoryLifecycleEventType } from "./types.js";
import { generateMemoryLifecycleEventId, nowIso } from "./utils.js";
import { listPrimaryMemoryLifecycleEvents, writePrimaryMemoryLifecycleEvent } from "./relational/memory/primary-store.js";

function journalPath(): string {
  return path.join(MEMORY_LIFECYCLE_EVENTS_DIR, "journal.jsonl");
}

function retryPath(): string {
  return path.join(MEMORY_LIFECYCLE_EVENTS_DIR, "derived-export-retry.jsonl");
}

export function memoryContentDigest(content: string | null | undefined): string | null {
  if (!content) return null;
  return createHash("sha256").update(content).digest("hex");
}

export interface MemoryLifecycleEventInput {
  event_type: MemoryLifecycleEventType;
  workspace_id: string;
  actor: string;
  memory_id?: string | null;
  candidate_id?: string | null;
  version?: number | null;
  data?: Record<string, unknown>;
}

export function createMemoryLifecycleEvent(input: MemoryLifecycleEventInput): MemoryLifecycleEvent {
  return {
    schema_version: 1,
    event_id: generateMemoryLifecycleEventId(),
    event_type: input.event_type,
    workspace_id: input.workspace_id,
    at: nowIso(),
    actor: input.actor,
    memory_id: input.memory_id ?? null,
    candidate_id: input.candidate_id ?? null,
    version: input.version ?? null,
    data: input.data ?? {},
  };
}

type DerivedExport = {
  export_id: string;
  kind: "lifecycle_journal" | "memory_mirror";
  payload: Record<string, unknown>;
  attempts: number;
  last_error: string | null;
  queued_at: string;
};

function queueDerivedExport(kind: DerivedExport["kind"], payload: Record<string, unknown>, error: unknown): void {
  try {
    fs.mkdirSync(MEMORY_LIFECYCLE_EVENTS_DIR, { recursive: true });
    const item: DerivedExport = {
      export_id: `memory-derived:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      kind,
      payload,
      attempts: 0,
      last_error: error instanceof Error ? error.message : String(error),
      queued_at: nowIso(),
    };
    fs.appendFileSync(retryPath(), `${JSON.stringify(item)}\n`, "utf-8");
  } catch {
    // A compatibility export must never make the canonical transaction fail.
  }
}

/** Export a committed lifecycle event to the compatibility JSONL ledger. */
export function appendDerivedMemoryLifecycleEvent(event: MemoryLifecycleEvent): boolean {
  try {
    fs.mkdirSync(MEMORY_LIFECYCLE_EVENTS_DIR, { recursive: true });
    fs.appendFileSync(journalPath(), `${JSON.stringify(event)}\n`, "utf-8");
    return true;
  } catch (error) {
    queueDerivedExport("lifecycle_journal", { event }, error);
    return false;
  }
}

/** Queue a compatibility mirror write after the canonical SQLite commit. */
export function queueMemoryMirrorExport(filePath: string, data: unknown, error: unknown): void {
  queueDerivedExport("memory_mirror", { file_path: filePath, data: structuredClone(data) as Record<string, unknown> }, error);
}

/** Retry failed compatibility exports; canonical relational state is unchanged. */
export function retryMemoryDerivedExports(limit = 100): { processed: number; remaining: number } {
  if (!fs.existsSync(retryPath())) return { processed: 0, remaining: 0 };
  const lines = fs.readFileSync(retryPath(), "utf-8").split("\n").filter(Boolean);
  const pending: DerivedExport[] = [];
  let processed = 0;
  for (const line of lines.slice(0, Math.max(1, Math.floor(limit)))) {
    let item: DerivedExport;
    try { item = JSON.parse(line) as DerivedExport; } catch { continue; }
    try {
      if (item.kind === "lifecycle_journal") {
        const event = item.payload.event as MemoryLifecycleEvent;
        fs.mkdirSync(MEMORY_LIFECYCLE_EVENTS_DIR, { recursive: true });
        fs.appendFileSync(journalPath(), `${JSON.stringify(event)}\n`, "utf-8");
      } else {
        getJsonStorageBackend().writeJson(String(item.payload.file_path), item.payload.data);
      }
      processed += 1;
    } catch (error) {
      pending.push({ ...item, attempts: item.attempts + 1, last_error: error instanceof Error ? error.message : String(error) });
    }
  }
  pending.push(...lines.slice(Math.max(1, Math.floor(limit))).flatMap((line) => { try { return [JSON.parse(line) as DerivedExport]; } catch { return []; } }));
  if (pending.length) fs.writeFileSync(retryPath(), `${pending.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf-8");
  else fs.rmSync(retryPath(), { force: true });
  return { processed, remaining: pending.length };
}

/**
 * Append an immutable lifecycle event to the audit ledger. The ledger is
 * best-effort: a failure to append must never block the underlying memory
 * mutation, so every write is swallowed.
 */
export function appendMemoryLifecycleEvent(input: MemoryLifecycleEventInput): void {
  const event = createMemoryLifecycleEvent(input);
  try {
    // Relational event writes are canonical when the Memory domain is cut over.
    writePrimaryMemoryLifecycleEvent(event);
  } catch {
    // Preserve legacy fail-open behavior for standalone event writers.
  }
  appendDerivedMemoryLifecycleEvent(event);
}

export interface MemoryLifecycleEventFilters {
  workspaceId?: string;
  memoryId?: string;
  candidateId?: string;
  eventType?: MemoryLifecycleEventType;
  limit?: number;
}

/**
 * Read the audit ledger, oldest first. Malformed lines are skipped so a single
 * corrupt entry never hides the rest of the timeline.
 */
export function listMemoryLifecycleEvents(filters: MemoryLifecycleEventFilters = {}): MemoryLifecycleEvent[] {
  const relational = listPrimaryMemoryLifecycleEvents(filters);
  if (relational !== undefined) return relational;
  const limit = filters.limit ? Math.max(1, Math.floor(filters.limit)) : Number.POSITIVE_INFINITY;
  const events: MemoryLifecycleEvent[] = [];
  if (!fs.existsSync(journalPath())) return events;
  const raw = fs.readFileSync(journalPath(), "utf-8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: MemoryLifecycleEvent;
    try {
      parsed = JSON.parse(trimmed) as MemoryLifecycleEvent;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || typeof parsed.event_id !== "string" || typeof parsed.event_type !== "string") continue;
    if (filters.workspaceId && parsed.workspace_id !== filters.workspaceId) continue;
    if (filters.memoryId && parsed.memory_id !== filters.memoryId) continue;
    if (filters.candidateId && parsed.candidate_id !== filters.candidateId) continue;
    if (filters.eventType && parsed.event_type !== filters.eventType) continue;
    events.push(parsed);
  }
  events.sort((left, right) => left.event_id.localeCompare(right.event_id));
  return Number.isFinite(limit) ? events.slice(0, limit) : events;
}

export function memoryLifecycleEventPathsForTests(): { journal: string } {
  return { journal: journalPath() };
}

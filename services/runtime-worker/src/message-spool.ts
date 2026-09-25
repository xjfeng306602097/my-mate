import fs from "node:fs";
import path from "node:path";
import type { ConversationTurnMessage, WorkerToManagerMessage } from "./types.js";

type DurableWorkerMessage =
  | Extract<WorkerToManagerMessage, { kind: "worker.event" | "worker.evidence" }>
  | ConversationTurnMessage;

interface WorkerMessageSpoolRecord {
  schema_version: 1;
  message_id: string;
  kind: "worker.event" | "worker.evidence" | ConversationTurnMessage["kind"];
  worker_id: string;
  job_id: string;
  run_id: string | null;
  node_run_id: string | null;
  turn_id: string | null;
  sequence: number | null;
  message: WorkerToManagerMessage;
  created_at: string;
}

const MAX_SPOOL_RECORDS = Math.max(
  1,
  Math.floor(Number(process.env.MY_MATE_WORKER_SPOOL_MAX_RECORDS || 4096)),
);

export class WorkerMessageSpoolCapacityError extends Error {
  constructor() {
    super(`Runtime worker durable spool capacity exhausted (${MAX_SPOOL_RECORDS} records).`);
    this.name = "WorkerMessageSpoolCapacityError";
  }
}

function spoolDirectory(): string {
  return process.env.MY_MATE_WORKER_SPOOL_DIR || path.join(
    process.env.MY_MATE_DATA_DIR || path.join(process.cwd(), "data"),
    "runtime-worker-spool",
  );
}

function recordPath(messageId: string): string {
  return path.join(spoolDirectory(), `${encodeURIComponent(messageId)}.json`);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function isDurableMessage(message: WorkerToManagerMessage): message is DurableWorkerMessage {
  return message.kind === "worker.event" || message.kind === "worker.evidence" ||
    message.kind === "turn.started" || message.kind === "turn.delta" ||
    message.kind === "turn.tool_call" || message.kind === "turn.tool_result_needed" ||
    message.kind === "turn.checkpoint" || message.kind === "turn.completed" ||
    message.kind === "turn.failed";
}

function recordFromMessage(message: WorkerToManagerMessage): WorkerMessageSpoolRecord | null {
  if (!isDurableMessage(message)) return null;
  const payload = message.kind === "worker.event"
    ? message.event
    : message.kind === "worker.evidence"
      ? message.evidence
      : message;
  return {
    schema_version: 1,
    message_id: message.message_id,
    kind: message.kind,
    worker_id: message.worker_id,
    job_id: payload.job_id,
    run_id: "run_id" in payload ? payload.run_id : null,
    node_run_id: "node_run_id" in payload ? payload.node_run_id : null,
    turn_id: "turn_id" in payload ? payload.turn_id : null,
    sequence: typeof payload.sequence === "number" ? payload.sequence : null,
    message,
    created_at: message.sent_at,
  };
}

export function persistWorkerMessage(message: WorkerToManagerMessage): void {
  const record = recordFromMessage(message);
  if (!record) return;
  const filePath = recordPath(record.message_id);
  if (fs.existsSync(filePath)) return;
  const existingCount = fs.existsSync(spoolDirectory())
    ? fs.readdirSync(spoolDirectory()).filter((entry) => entry.endsWith(".json")).length
    : 0;
  if (existingCount >= MAX_SPOOL_RECORDS) {
    throw new WorkerMessageSpoolCapacityError();
  }
  writeJsonAtomic(filePath, record);
}

export function acknowledgeWorkerMessage(messageId: string): void {
  fs.rmSync(recordPath(messageId), { force: true });
}

export function listPendingWorkerMessages(workerId?: string): WorkerToManagerMessage[] {
  const directory = spoolDirectory();
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(directory, entry.name), "utf8")) as WorkerMessageSpoolRecord;
      } catch {
        return null;
      }
    })
    .filter((record): record is WorkerMessageSpoolRecord =>
      !!record && record.schema_version === 1 && (!workerId || record.worker_id === workerId),
    )
    .sort((a, b) => {
      const sameStream = a.worker_id === b.worker_id &&
        a.job_id === b.job_id &&
        a.kind === b.kind;
      return (sameStream ? (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) : 0) ||
        a.created_at.localeCompare(b.created_at) ||
        (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) ||
        a.message_id.localeCompare(b.message_id);
    })
    .map((record) => record.message);
}

export function clearWorkerMessageSpool(): void {
  fs.rmSync(spoolDirectory(), { recursive: true, force: true });
}

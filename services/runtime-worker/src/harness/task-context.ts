import { createHash, randomUUID } from "node:crypto";
import type { HarnessClient, RuntimeWorkerJob } from "../types.js";

export const taskContextToolName = "agent_task_context_read";
export const taskContextToolSchema = {
  type: "object", properties: { context_ref: { type: "string" }, offset: { type: "integer", minimum: 0 }, max_chars: { type: "integer", minimum: 1, maximum: 16_000 } },
  required: ["context_ref"], additionalProperties: false,
};

export function createTaskContextReader(job: RuntimeWorkerJob, emit: Parameters<HarnessClient["execute"]>[1]) {
  const payload = (job.envelope as { input_payload?: Record<string, unknown> }).input_payload;
  const snapshot = payload?.task_context_snapshot as { context_ref?: string; serialized?: string; size_bytes?: number } | null;
  if (!snapshot) return null;
  if (!job.harness.allowed_tools.includes(taskContextToolName)) {
    throw Object.assign(new Error("Frozen task inputs require an authorized context reader."), { code: "agent_task_context_reader_unavailable" });
  }
  if (typeof snapshot.serialized !== "string" || typeof snapshot.context_ref !== "string" ||
    snapshot.context_ref !== `sha256:${createHash("sha256").update(snapshot.serialized, "utf8").digest("hex")}` ||
    snapshot.size_bytes !== Buffer.byteLength(snapshot.serialized, "utf8")) {
    throw Object.assign(new Error("Frozen task inputs failed integrity validation."), { code: "agent_task_context_integrity_failed" });
  }
  const serialized = snapshot.serialized;
  let readSucceeded = false;
  return {
    prompt: `Frozen task inputs: call ${taskContextToolName} with context_ref=${snapshot.context_ref} and bounded pages before completing. Read relevant pages; total_chars=${serialized.length}.`,
    wasRead: () => readSucceeded,
    async read(args: Record<string, unknown>, callId = `task-context:${randomUUID()}`): Promise<Record<string, unknown>> {
      const source = { provider: job.harness.agent_runtime, model: job.harness.runtime_agent_ref, native_event_id: callId, synthetic: false };
      await emit({ kind: "tool_call", summary: taskContextToolName, source, trace: { tool_call_id: callId }, inline_payload: { id: callId, name: taskContextToolName, input: args } });
      const offset = args.offset ?? 0;
      const pageSize = args.max_chars ?? 16_000;
      let result: Record<string, unknown>;
      if (args.context_ref !== snapshot.context_ref) {
        result = { ok: false, code: "agent_task_context_scope_invalid", message: "The context reference does not belong to this job." };
      } else if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) >= serialized.length ||
        !Number.isSafeInteger(pageSize) || Number(pageSize) < 1 || Number(pageSize) > 16_000) {
        result = { ok: false, code: "invalid_arguments", message: "Invalid task context page bounds." };
      } else {
        const end = Math.min(serialized.length, Number(offset) + Number(pageSize));
        result = { ok: true, context_ref: snapshot.context_ref, offset, next_offset: end < serialized.length ? end : null,
          total_chars: serialized.length, content: serialized.slice(Number(offset), end), complete: end === serialized.length };
      }
      readSucceeded = result.ok === true;
      await emit({ kind: "tool_result", summary: `${taskContextToolName}: ${readSucceeded ? "read" : "failed"}`, source, trace: { tool_call_id: callId },
        inline_payload: { id: callId, name: taskContextToolName, input: args, result, is_error: !readSucceeded } });
      return result;
    },
  };
}

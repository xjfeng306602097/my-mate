import { getAgentTask } from "./agent-orchestration-store.js";
import { materializeAgentDagEvidence } from "./agent-dag-evidence-store.js";
import { readAgentTaskContext } from "./agent-task-context.js";
import type { AgentDagEvidenceValue, SessionRecord } from "./types.js";

export function frozenWorkerTaskContext(session: SessionRecord, allowedTools: string[]): Record<string, unknown> | null {
  const taskId = session.metadata?.agent_task_id;
  const task = typeof taskId === "string" ? getAgentTask(session.workspace_id || "default", taskId) : null;
  const snapshot = task?.context.execution_context_snapshot as AgentDagEvidenceValue | undefined;
  if (!snapshot) return null;
  if (task?.context.execution_context_inline === true) {
    readAgentTaskContext(session, { context_ref: snapshot.content_digest!, max_chars: 1 });
    return null;
  }
  if (!allowedTools.includes("agent_task_context_read") || !snapshot.content_digest) {
    throw Object.assign(new Error("Frozen task inputs require the scoped agent_task_context_read tool."), { code: "agent_task_context_reader_unavailable" });
  }
  readAgentTaskContext(session, { context_ref: snapshot.content_digest, max_chars: 1 });
  const materialized = materializeAgentDagEvidence({ workspaceId: session.workspace_id || "default", dagId: task!.dag_id, value: snapshot });
  return { context_ref: snapshot.content_digest, serialized: JSON.stringify(materialized.inline_value), size_bytes: snapshot.size_bytes, required: true };
}

export function workerTaskContextReadSatisfied(context: unknown, tools: Iterable<{ tool_name: string; input: unknown; result: unknown; is_error: boolean }>): boolean {
  const frozen = context as { context_ref?: string; serialized?: string } | null;
  if (!frozen?.context_ref || typeof frozen.serialized !== "string") return false;
  const parse = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      for (const block of record.content) {
        if (block?.type === "text" && typeof block.text === "string") {
          try {
            const parsed: unknown = JSON.parse(block.text);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
          } catch {}
        }
      }
    }
    return record;
  };
  const reads = [...tools].filter((tool) => tool.tool_name === "agent_task_context_read" || tool.tool_name.endsWith("__agent_task_context_read"));
  const last = reads.at(-1);
  if (!last || last.is_error) return false;
  return reads.some((tool) => {
    if (tool.is_error) return false;
    const args = parse(tool.input);
    const page = parse(tool.result);
    const offset = args.offset ?? 0;
    const maxChars = args.max_chars ?? 16_000;
    return args.context_ref === frozen.context_ref && page.context_ref === frozen.context_ref && page.ok !== false &&
      page.offset === offset && Number.isSafeInteger(offset) && Number(offset) >= 0 && Number(offset) < frozen.serialized!.length &&
      Number.isSafeInteger(maxChars) && Number(maxChars) > 0 && Number(maxChars) <= 16_000 &&
      page.total_chars === frozen.serialized!.length && typeof page.content === "string" && page.content.length > 0 &&
      page.content === frozen.serialized!.slice(Number(offset), Number(offset) + Number(maxChars));
  });
}

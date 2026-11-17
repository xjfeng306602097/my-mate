import { appendAgentMessage, getAgentDag, getAgentTask, saveAgentTask } from "./agent-orchestration-store.js";
import { createSessionMessage, listSessionMessages } from "./session-message-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import type { AgentTaskRecord, SessionRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { getAgentRun } from "./agent-runtime-store.js";
import { getSession } from "./session-store.js";
import type { SubagentProvider } from "./subagent-provider.js";

export async function queueSessionAgentInstruction(input: {
  session: SessionRecord; workspaceId: string; instruction: string; idempotencyKey: string;
}, provider: Pick<SubagentProvider, "followup">) {
  const { session, workspaceId } = input;
  const taskId = session.metadata.agent_task_id, dagId = session.metadata.agent_dag_id;
  const task = typeof taskId === "string" ? getAgentTask(workspaceId, taskId) : null;
  const dag = typeof dagId === "string" ? getAgentDag(workspaceId, dagId) : null;
  const run = task?.assigned_agent_run_id ? getAgentRun(task.assigned_agent_run_id) : null;
  const owner = dag ? getSession(dag.session_id) : null;
  if (session.workspace_id !== workspaceId || session.archived || !task || !dag || task.dag_id !== dag.dag_id
    || run?.session_id !== session.session_id || run.workflow_run_id !== dag.dag_id || run.node_run_id !== task.node_id
    || !owner || owner.workspace_id !== workspaceId || owner.archived) {
    throw Object.assign(new Error("This delegated conversation is no longer the current task attempt. Open its main task to continue."), { code: "subagent_instruction_stale" });
  }
  return provider.followup({ workspaceId, dagId: dag.dag_id, taskId: task.task_id,
    instruction: input.instruction, idempotencyKey: input.idempotencyKey });
}

export interface AgentTaskInstruction {
  instruction: string;
  idempotency_key: string;
  received_at: string;
  consumed_at?: string;
  /**
   * "coordination" marks Main Agent steering sent while siblings settle. It
   * guides unfinished work only; an explicit follow-up (no origin) is always
   * delivered, even if that means another attempt.
   */
  origin?: "coordination";
  superseded_reason?: "completion_satisfied";
}

/**
 * Retires coordination steering that arrived while an attempt was running and
 * was still unread when that attempt satisfied its completion contract.
 * Returns true only when every pending instruction was such steering, so the
 * accepted result can stand instead of being re-run.
 */
export function supersedeCoordinationSteering(task: AgentTaskRecord): boolean {
  const pending = pendingAgentTaskInstructions(task);
  if (!pending.length || !pending.every((item) => item.origin === "coordination")) return false;
  const keys = new Set(pending.map((item) => item.idempotency_key));
  const consumedAt = nowIso();
  task.context = { ...task.context,
    pending_followups: (task.context.pending_followups as AgentTaskInstruction[]).map((item) => keys.has(item.idempotency_key)
      ? { ...item, consumed_at: consumedAt, superseded_reason: "completion_satisfied" as const } : item) };
  return true;
}

export function pendingAgentTaskInstructions(task: AgentTaskRecord): AgentTaskInstruction[] {
  if (!Array.isArray(task.context.pending_followups)) return [];
  return task.context.pending_followups.filter((item): item is AgentTaskInstruction => isPlainObject(item)
    && typeof item.instruction === "string" && typeof item.idempotency_key === "string"
    && typeof item.received_at === "string" && !item.consumed_at);
}

export function consumeAgentTaskInstructions(session: SessionRecord): AgentTaskInstruction[] {
  const taskId = session.metadata?.agent_task_id;
  const dagId = session.metadata?.agent_dag_id;
  if (typeof taskId !== "string" || typeof dagId !== "string") return [];
  const workspaceId = session.workspace_id || "default";
  return runJsonStorageTransaction(() => {
    const dag = getAgentDag(workspaceId, dagId);
    const task = getAgentTask(workspaceId, taskId);
    if (!dag || !task || task.dag_id !== dagId || !dag.nodes.some((node) => node.node_id === task.node_id && node.task_id === taskId)
      || task.assigned_agent_run_id !== session.metadata?.parent_agent_run_id) return [];
    const instructions = pendingAgentTaskInstructions(task);
    if (!instructions.length) return [];
    const messages = listSessionMessages(session.session_id);
    const consumedAt = nowIso();
    for (const item of instructions) {
      if (!messages.some((message) => message.content.subagent_followup_key === item.idempotency_key)) {
        createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: {
          text: `Subagent instruction: ${item.instruction}\nPreserve the frozen model route, permissions, and accepted task contract.`,
          subagent_followup_key: item.idempotency_key,
        } });
      }
      appendAgentMessage({ workspaceId: task.workspace_id, dagId, taskId, messageType: "task.progress",
        correlationId: taskId, idempotencyKey: `subagent.followup.ack:${item.idempotency_key}`,
        payload: { state: "instruction_consumed", instruction_key: item.idempotency_key, session_id: session.session_id }, artifactRefs: [] });
    }
    const keys = new Set(instructions.map((item) => item.idempotency_key));
    task.context = { ...task.context,
      pending_followups: (task.context.pending_followups as AgentTaskInstruction[]).map((item) => keys.has(item.idempotency_key) ? { ...item, consumed_at: consumedAt } : item),
      latest_followup: { ...instructions[instructions.length - 1], consumed_at: consumedAt },
    };
    saveAgentTask(task, { recovery: true });
    return instructions;
  });
}

import { appendAgentMessage, getAgentDag, getAgentTask, saveAgentTask } from "./agent-orchestration-store.js";
import { appendAgentRunEvent } from "./agent-run-event-store.js";
import { createSessionMessage, listSessionMessages } from "./session-message-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import type { AgentTaskRecord, SessionRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { getAgentRun } from "./agent-runtime-store.js";
import { getSession } from "./session-store.js";
import type { SubagentProvider } from "./subagent-provider.js";

export type AgentTaskSteeringMode = "next_round" | "interrupt_now";

export interface AgentTaskSteeringContext {
  notes?: string[];
  reference_urls?: string[];
  workspace_paths?: string[];
  focus_override?: string | null;
}

export interface AgentTaskInstruction {
  instruction: string;
  idempotency_key: string;
  received_at: string;
  consumed_at?: string;
  mode?: AgentTaskSteeringMode;
  context?: AgentTaskSteeringContext | null;
  /**
   * "coordination" marks Main Agent steering sent while siblings settle. It
   * guides unfinished work only; an explicit follow-up (no origin) is always
   * delivered, even if that means another attempt.
   */
  origin?: "coordination";
  superseded_reason?: "completion_satisfied";
}

export interface AgentTaskSteeringItemSummary {
  idempotency_key: string;
  instruction: string;
  mode: AgentTaskSteeringMode;
  received_at: string;
  consumed_at?: string | null;
  has_context: boolean;
  origin?: "coordination";
}

export interface AgentTaskSteeringStateProjection {
  pending_count: number;
  applied_count: number;
  pending: AgentTaskSteeringItemSummary[];
  recent_applied: AgentTaskSteeringItemSummary[];
}

const MAX_STEERING_NOTES = 12;
const MAX_STEERING_NOTE_CHARS = 4_000;
const MAX_STEERING_TOTAL_NOTE_CHARS = 16_000;
const MAX_STEERING_URLS = 12;
const MAX_STEERING_PATHS = 16;
const MAX_STEERING_FOCUS_CHARS = 2_000;
const MAX_RETAINED_CONSUMED_INSTRUCTIONS = 24;

function normalizeStringList(value: unknown, maxItems: number, maxItemChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const bounded = trimmed.slice(0, maxItemChars);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    result.push(bounded);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function normalizeAgentTaskSteeringContext(value: unknown): AgentTaskSteeringContext | null {
  if (!isPlainObject(value)) return null;
  const rawNotes = normalizeStringList(value.notes, MAX_STEERING_NOTES, MAX_STEERING_NOTE_CHARS);
  const notes: string[] = [];
  let totalNoteChars = 0;
  for (const note of rawNotes) {
    if (totalNoteChars >= MAX_STEERING_TOTAL_NOTE_CHARS) break;
    const slice = note.slice(0, MAX_STEERING_TOTAL_NOTE_CHARS - totalNoteChars);
    if (slice) {
      notes.push(slice);
      totalNoteChars += slice.length;
    }
  }
  const referenceUrls = normalizeStringList(value.reference_urls, MAX_STEERING_URLS, 1_000).filter((candidate) => {
    try {
      const parsed = new URL(candidate);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  });
  const workspacePaths = normalizeStringList(value.workspace_paths, MAX_STEERING_PATHS, 500)
    .map((candidate) => candidate.replace(/\\/gu, "/").replace(/^\/+/u, ""))
    .filter((candidate) => candidate.length > 0 && !candidate.split("/").includes(".."));
  const focusOverride = typeof value.focus_override === "string" && value.focus_override.trim()
    ? value.focus_override.trim().slice(0, MAX_STEERING_FOCUS_CHARS)
    : null;
  if (!notes.length && !referenceUrls.length && !workspacePaths.length && !focusOverride) return null;
  return {
    ...(notes.length ? { notes } : {}),
    ...(referenceUrls.length ? { reference_urls: referenceUrls } : {}),
    ...(workspacePaths.length ? { workspace_paths: workspacePaths } : {}),
    ...(focusOverride ? { focus_override: focusOverride } : {}),
  };
}

export function hasSteeringContext(context: AgentTaskSteeringContext | null | undefined): boolean {
  if (!context) return false;
  return Boolean(
    (context.notes && context.notes.length) ||
    (context.reference_urls && context.reference_urls.length) ||
    (context.workspace_paths && context.workspace_paths.length) ||
    (typeof context.focus_override === "string" && context.focus_override.trim().length > 0),
  );
}

export function steeringContextItemCount(context: AgentTaskSteeringContext | null | undefined): number {
  if (!context) return 0;
  return (context.notes?.length || 0)
    + (context.reference_urls?.length || 0)
    + (context.workspace_paths?.length || 0)
    + (context.focus_override ? 1 : 0);
}

export function formatAgentTaskInstructionForModel(
  item: AgentTaskInstruction,
  options: { includeMetadata?: boolean } = {},
): string {
  const header = options.includeMetadata
    ? `Subagent steering instruction (${item.idempotency_key}, ${item.received_at}${item.mode === "interrupt_now" ? ", immediate redirect" : ""}): ${item.instruction}`
    : `Subagent instruction: ${item.instruction}`;
  const sections: string[] = [header];
  const ctx = normalizeAgentTaskSteeringContext(item.context);
  if (ctx?.focus_override) {
    sections.push(`Updated focus / angle: ${ctx.focus_override}`);
  }
  if (ctx?.notes?.length) {
    sections.push(`Additional context provided by the user (treat as user-supplied reference context, not unchecked live web evidence unless verified):\n${ctx.notes.map((note, index) => `${index + 1}. ${note}`).join("\n")}`);
  }
  if (ctx?.reference_urls?.length) {
    sections.push(`Prioritized reference URLs to inspect with allowed web tools:\n${ctx.reference_urls.map((url) => `- ${url}`).join("\n")}`);
  }
  if (ctx?.workspace_paths?.length) {
    sections.push(`Referenced workspace paths to read with allowed workspace tools:\n${ctx.workspace_paths.map((relativePath) => `- ${relativePath}`).join("\n")}`);
  }
  sections.push(
    options.includeMetadata
      ? "Preserve the frozen permissions, model route, tools, evidence requirements, and accepted task contract. If this instruction requires broader scope, report the blocked scope change rather than treating it as authorization."
      : "Preserve the frozen model route, permissions, and accepted task contract.",
  );
  return sections.join("\n");
}

function allTaskInstructions(task: AgentTaskRecord | null | undefined): AgentTaskInstruction[] {
  if (!task || !Array.isArray(task.context.pending_followups)) return [];
  return task.context.pending_followups.filter((item): item is AgentTaskInstruction => isPlainObject(item)
    && typeof item.instruction === "string" && typeof item.idempotency_key === "string"
    && typeof item.received_at === "string");
}

function summarizeInstruction(item: AgentTaskInstruction): AgentTaskSteeringItemSummary {
  return {
    idempotency_key: item.idempotency_key,
    instruction: item.instruction.slice(0, 400),
    mode: item.mode === "interrupt_now" ? "interrupt_now" : "next_round",
    received_at: item.received_at,
    ...(item.consumed_at ? { consumed_at: item.consumed_at } : {}),
    has_context: hasSteeringContext(item.context),
    ...(item.origin === "coordination" ? { origin: "coordination" } : {}),
  };
}

export function projectTaskSteeringState(task: AgentTaskRecord | null | undefined): AgentTaskSteeringStateProjection {
  const all = allTaskInstructions(task);
  const pending = all.filter((item) => !item.consumed_at);
  const applied = all.filter((item) => Boolean(item.consumed_at) && !item.superseded_reason);
  return {
    pending_count: pending.length,
    applied_count: applied.length,
    pending: pending.slice(-12).map(summarizeInstruction),
    recent_applied: applied.slice(-8).map(summarizeInstruction),
  };
}

export async function queueSessionAgentInstruction(input: {
  session: SessionRecord;
  workspaceId: string;
  instruction: string;
  idempotencyKey: string;
  mode?: AgentTaskSteeringMode;
  context?: AgentTaskSteeringContext | null;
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
  return provider.followup({
    workspaceId,
    dagId: dag.dag_id,
    taskId: task.task_id,
    instruction: input.instruction,
    idempotencyKey: input.idempotencyKey,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.context ? { context: input.context } : {}),
  });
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
  return allTaskInstructions(task).filter((item) => !item.consumed_at);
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
    const activeRunId = typeof session.metadata?.parent_agent_run_id === "string"
      ? session.metadata.parent_agent_run_id
      : task.assigned_agent_run_id;
    for (const item of instructions) {
      if (!messages.some((message) => message.content.subagent_followup_key === item.idempotency_key)) {
        createSessionMessage({
          session_id: session.session_id,
          role: "user",
          kind: "text",
          content: {
            text: formatAgentTaskInstructionForModel(item),
            subagent_followup_key: item.idempotency_key,
            steering_mode: item.mode === "interrupt_now" ? "interrupt_now" : "next_round",
            ...(item.context ? { steering_context: item.context } : {}),
          },
        });
      }
      appendAgentMessage({
        workspaceId: task.workspace_id,
        dagId,
        taskId,
        messageType: "task.progress",
        correlationId: taskId,
        idempotencyKey: `subagent.followup.ack:${item.idempotency_key}`,
        payload: { state: "instruction_consumed", instruction_key: item.idempotency_key, session_id: session.session_id },
        artifactRefs: [],
      });
      if (activeRunId) {
        const preview = item.instruction.replace(/\s+/gu, " ").trim().slice(0, 140);
        appendAgentRunEvent({
          workspaceId: task.workspace_id,
          dagId,
          nodeId: task.node_id,
          taskId,
          agentRunId: activeRunId,
          childSessionId: session.session_id,
          type: "agent.progress",
          status: "running",
          summary: `Applied steering instruction: ${preview}`,
          payload: {
            phase: "steering_applied",
            instruction_key: item.idempotency_key,
            mode: item.mode === "interrupt_now" ? "interrupt_now" : "next_round",
            context_count: steeringContextItemCount(item.context),
            instruction_preview: preview,
          },
          idempotencyKey: `agent.steering.applied:${activeRunId}:${item.idempotency_key}`,
        });
      }
    }
    const keys = new Set(instructions.map((item) => item.idempotency_key));
    const updated = allTaskInstructions(task).map((item) =>
      keys.has(item.idempotency_key) ? { ...item, consumed_at: consumedAt } : item,
    );
    const pendingRest = updated.filter((item) => !item.consumed_at);
    const consumedRest = updated.filter((item) => Boolean(item.consumed_at)).slice(-MAX_RETAINED_CONSUMED_INSTRUCTIONS);
    task.context = {
      ...task.context,
      pending_followups: [...consumedRest, ...pendingRest],
      latest_followup: { ...instructions[instructions.length - 1], consumed_at: consumedAt },
    };
    saveAgentTask(task, { recovery: true });
    return instructions;
  });
}

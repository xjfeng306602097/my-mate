import {
  addAgentDagTask,
  appendAgentMessage,
  createAgentDag,
  getAgentDag,
  getAgentTask,
  listAgentDags,
  listAgentMessages,
  listAgentDagGates,
  listAgentTasks,
  listAgentResults,
  saveAgentTask,
} from "./agent-orchestration-store.js";
import { getCapabilityRegistry } from "./capability-registry.js";
import { getAgentRun } from "./agent-runtime-store.js";
import type {
  AgentAutonomyMode,
  AgentBindingSnapshot,
  AgentDagRecord,
  AgentDagNode,
  AgentRole,
  AgentTaskRecord,
  AgentTaskStatus,
  AgentTeamRecord,
} from "./types.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import { getSession } from "./session-store.js";
import { appendAgentRunEvent } from "./agent-run-event-store.js";
import { nowIso } from "./utils.js";
import {
  normalizeAgentTaskSteeringContext,
  pendingAgentTaskInstructions,
  steeringContextItemCount,
  type AgentTaskInstruction,
  type AgentTaskSteeringContext,
  type AgentTaskSteeringMode,
} from "./agent-task-instruction-store.js";

export interface SubagentTaskSpec {
  name: string;
  objective: string;
  binding: AgentBindingSnapshot;
  role?: AgentRole;
  requestedAutonomy?: AgentAutonomyMode;
  allowedTools?: string[];
  maxToolRounds?: number;
  maxRuntimeSeconds?: number;
  expectedOutput?: Record<string, unknown>;
  acceptanceCriteria?: string[];
  verificationSteps?: string[];
  context?: Record<string, unknown>;
}

interface SubagentSpawnBase {
  workspaceId: string;
  sessionId: string;
  idempotencyKey: string;
  title: string;
  objective: string;
  orchestratorBinding: AgentBindingSnapshot;
  parentDagId?: string | null;
  delegationDepth?: number;
  policy?: Partial<AgentTeamRecord["policy"]>;
  createdBy: string;
}

export interface SubagentBatchSpec {
  tasks: SubagentTaskSpec[];
  synthesis?: SubagentTaskSpec;
}

export type SubagentSpawnInput = SubagentSpawnBase & (
  | { task: SubagentTaskSpec; reviewer?: SubagentTaskSpec; batch?: never }
  | { batch: SubagentBatchSpec; task?: never; reviewer?: never }
);

export interface SubagentHandle {
  provider_id: "native-agent-dag";
  dag_id: string;
  task_id: string;
  node_id: string;
  agent_run_id: string | null;
  child_session_id: string | null;
  status: AgentTaskStatus;
  interrupted?: boolean;
  queued_instruction?: AgentTaskInstruction;
}

export interface SubagentSpawnResult extends SubagentHandle {
  task_handles: SubagentHandle[];
  synthesis_handle: SubagentHandle | null;
}

export interface SubagentFollowupInput {
  workspaceId: string;
  dagId: string;
  taskId: string;
  instruction: string;
  idempotencyKey: string;
  reason?: string;
  mode?: AgentTaskSteeringMode;
  context?: AgentTaskSteeringContext | null;
  /** Main Agent coordination steering; see AgentTaskInstruction.origin. */
  origin?: "coordination";
}

export interface SubagentInterruptInput {
  workspaceId: string;
  dagId: string;
  taskId?: string;
  mode?: "pause" | "cancel";
  reason: string;
}

export interface SubagentListInput {
  workspaceId: string;
  sessionId?: string;
  dagId?: string;
  taskId?: string;
}

export interface SubagentSummary extends SubagentHandle {
  title: string;
  objective: string;
  agent_id: string;
  agent_version: number;
  agent_name: string;
  model_route: Pick<AgentBindingSnapshot, "provider_connection_id" | "model" | "connection_revision"> & { source: "frozen_binding_snapshot" };
  role: AgentRole;
  updated_at: string;
  final_reply: string | null;
  result_ref: { result_id: string; node_id: string; read_tool: "dag_status"; result_field: "summary" } | null;
  usage: unknown;
}

export interface SubagentCapabilitiesInput {
  workspaceId: string;
  binding?: AgentBindingSnapshot;
  dagId?: string;
  sessionId?: string;
}

export interface SubagentCapabilities {
  provider_id: "native-agent-dag";
  runtime: "native";
  durable: true;
  lifecycle: {
    spawn: true;
    followup: true;
    interrupt: true;
    list: true;
  };
  control_authority: "agent-dag-runner";
  can_create_top_level_workflow: false;
  capability_ids: string[];
  limits: {
    max_delegation_depth: number | null;
    allowed_tool_count: number;
  };
}

export interface SubagentProvider {
  readonly providerId: "native-agent-dag";
  spawn(input: SubagentSpawnInput): Promise<SubagentSpawnResult>;
  followup(input: SubagentFollowupInput): Promise<SubagentHandle>;
  interrupt(input: SubagentInterruptInput): Promise<SubagentHandle>;
  list(input: SubagentListInput): Promise<SubagentSummary[]>;
  capabilities(input: SubagentCapabilitiesInput): Promise<SubagentCapabilities>;
}

interface AgentDagRunnerControl {
  run(input: { workspaceId: string; dagId: string }): Promise<Record<string, unknown>>;
  pause(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord;
  resume(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord;
  cancel(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord;
  interruptTask?(input: { workspaceId: string; dagId: string; taskId: string; mode: "pause" | "cancel"; reason: string }): AgentDagRecord;
  steerInterruptTask?(input: { workspaceId: string; dagId: string; taskId: string; reason: string }): boolean;
  resumeTask?(input: { workspaceId: string; dagId: string; taskId: string; reason: string }): AgentDagRecord;
}

function assertNonEmpty(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}

function taskNode(dag: AgentDagRecord, taskId: string): { task: AgentTaskRecord; node: AgentDagNode } {
  const task = getAgentTask(dag.workspace_id, taskId);
  const node = dag.nodes.find((candidate) => candidate.task_id === taskId);
  if (!task || !node || task.dag_id !== dag.dag_id) {
    throw Object.assign(new Error("Subagent task does not belong to the requested Agent DAG."), {
      code: "subagent_task_not_found",
    });
  }
  return { task, node };
}

function handleFor(dag: AgentDagRecord, task: AgentTaskRecord): SubagentHandle {
  const run = task.assigned_agent_run_id ? getAgentRun(task.assigned_agent_run_id) : null;
  return {
    provider_id: "native-agent-dag",
    dag_id: dag.dag_id,
    task_id: task.task_id,
    node_id: task.node_id,
    agent_run_id: run?.agent_run_id || null,
    child_session_id: run?.session_id || null,
    status: task.status,
  };
}

function capabilityPolicyDag(input: SubagentCapabilitiesInput): AgentDagRecord | null {
  const session = input.sessionId ? getSession(input.sessionId) : null;
  if (input.sessionId && (!session || session.workspace_id !== input.workspaceId)) {
    throw Object.assign(new Error("Subagent capability session context is unavailable in this workspace."), {
      code: "subagent_capability_context_invalid",
    });
  }
  if (input.dagId) {
    const dag = getAgentDag(input.workspaceId, input.dagId);
    if (!dag || (input.sessionId && dag.session_id !== input.sessionId)) {
      throw Object.assign(new Error("Subagent capability DAG context does not match this workspace or session."), {
        code: "subagent_capability_context_invalid",
      });
    }
    return dag;
  }
  if (!input.sessionId) return null;
  const dags = listAgentDags(input.workspaceId, input.sessionId);
  return dags.length === 1 ? dags[0]! : null;
}

export class AgentDagSubagentProvider implements SubagentProvider {
  readonly providerId = "native-agent-dag" as const;

  constructor(private readonly runner: AgentDagRunnerControl) {}

  async spawn(input: SubagentSpawnInput): Promise<SubagentSpawnResult> {
    const workspaceId = assertNonEmpty(input.workspaceId, "workspaceId");
    const sessionId = assertNonEmpty(input.sessionId, "sessionId");
    const idempotencyKey = assertNonEmpty(input.idempotencyKey, "idempotencyKey");
    const session = getSession(sessionId);
    if (session?.metadata?.subagent === true && !input.parentDagId) {
      throw Object.assign(new Error("A child Subagent must remain within its parent Agent DAG."), {
        code: "subagent_top_level_workflow_forbidden",
      });
    }
    if (input.batch) {
      if (input.batch.tasks.length < 2 || input.batch.tasks.length > 5) {
        throw Object.assign(new Error("A Subagent batch must contain 2-5 sibling tasks."), {
          code: "subagent_batch_size_invalid",
        });
      }
      const created = runJsonStorageTransaction(() => {
        const dag = createAgentDag({
          workspaceId,
          sessionId,
          sourceMessageId: null,
          idempotencyKey: `delegate:${idempotencyKey}`,
          title: assertNonEmpty(input.title, "title"),
          objective: assertNonEmpty(input.objective, "objective"),
          orchestratorBinding: input.orchestratorBinding,
          parentDagId: input.parentDagId || null,
          delegationDepth: input.delegationDepth,
          policy: input.policy,
          createdBy: assertNonEmpty(input.createdBy, "createdBy"),
        });
        const addedTasks = input.batch.tasks.map((task, index) => addAgentDagTask({
          dag,
          name: task.name,
          objective: task.objective,
          binding: task.binding,
          role: task.role,
          requestedAutonomy: task.requestedAutonomy,
          allowedTools: task.allowedTools,
          maxToolRounds: task.maxToolRounds,
          maxRuntimeSeconds: task.maxRuntimeSeconds,
          expectedOutput: task.expectedOutput,
          acceptanceCriteria: task.acceptanceCriteria,
          verificationSteps: task.verificationSteps,
          context: task.context,
          idempotencyKey: `${idempotencyKey}:task:${index + 1}`,
        }));
        const synthesisTask = input.batch.synthesis ? addAgentDagTask({
          dag,
          name: input.batch.synthesis.name,
          objective: input.batch.synthesis.objective,
          binding: input.batch.synthesis.binding,
          role: input.batch.synthesis.role,
          dependsOn: addedTasks.map((item) => item.node.node_id),
          context: {
            ...(input.batch.synthesis.context || {}),
            upstream_task_ids: addedTasks.map((item) => item.task.task_id),
            ...((input.batch.synthesis.role || input.batch.synthesis.binding.agent_role) === "reviewer"
              && !Object.hasOwn(input.batch.synthesis.context || {}, "review_task_ids")
              && !Object.hasOwn(input.batch.synthesis.context || {}, "review_task_id")
              ? { review_task_ids: addedTasks.map((item) => item.task.task_id) } : {}),
          },
          requestedAutonomy: input.batch.synthesis.requestedAutonomy,
          allowedTools: input.batch.synthesis.allowedTools,
          maxToolRounds: input.batch.synthesis.maxToolRounds,
          maxRuntimeSeconds: input.batch.synthesis.maxRuntimeSeconds,
          expectedOutput: input.batch.synthesis.expectedOutput,
          acceptanceCriteria: input.batch.synthesis.acceptanceCriteria,
          verificationSteps: input.batch.synthesis.verificationSteps,
          idempotencyKey: `${idempotencyKey}:synthesis`,
          joinPolicy: "all",
          requiresUpstreamEvidence: true,
          purpose: "synthesis",
          finalAggregate: true,
        }) : null;
        return { dag, addedTasks, synthesisTask };
      });
      const taskHandles = created.addedTasks.map((item) => handleFor(created.dag, item.task));
      const synthesisHandle = created.synthesisTask ? handleFor(created.dag, created.synthesisTask.task) : null;
      return {
        ...(synthesisHandle || taskHandles[0]!),
        task_handles: taskHandles,
        synthesis_handle: synthesisHandle,
      };
    }
    const taskSpec = input.task;
    const created = runJsonStorageTransaction(() => {
      const dag = createAgentDag({
        workspaceId,
        sessionId,
        sourceMessageId: null,
        idempotencyKey: `delegate:${idempotencyKey}`,
        title: assertNonEmpty(input.title, "title"),
        objective: assertNonEmpty(input.objective, "objective"),
        orchestratorBinding: input.orchestratorBinding,
        parentDagId: input.parentDagId || null,
        delegationDepth: input.delegationDepth,
        policy: input.policy,
        createdBy: assertNonEmpty(input.createdBy, "createdBy"),
      });
      const task = addAgentDagTask({
        dag,
        name: taskSpec.name,
        objective: taskSpec.objective,
        binding: taskSpec.binding,
        role: taskSpec.role,
        requestedAutonomy: taskSpec.requestedAutonomy,
        allowedTools: taskSpec.allowedTools,
        maxToolRounds: taskSpec.maxToolRounds,
        maxRuntimeSeconds: taskSpec.maxRuntimeSeconds,
        expectedOutput: taskSpec.expectedOutput,
        acceptanceCriteria: taskSpec.acceptanceCriteria,
        verificationSteps: taskSpec.verificationSteps,
        context: taskSpec.context,
        idempotencyKey,
      });
      if (input.reviewer) {
        addAgentDagTask({
          dag,
          name: input.reviewer.name,
          objective: input.reviewer.objective,
          binding: input.reviewer.binding,
          role: "reviewer",
          dependsOn: [task.node.node_id],
          requestedAutonomy: input.reviewer.requestedAutonomy || "review_first",
          allowedTools: input.reviewer.allowedTools,
          maxToolRounds: input.reviewer.maxToolRounds,
          maxRuntimeSeconds: input.reviewer.maxRuntimeSeconds,
          expectedOutput: input.reviewer.expectedOutput,
          acceptanceCriteria: input.reviewer.acceptanceCriteria,
          verificationSteps: input.reviewer.verificationSteps,
          context: {
            ...(input.reviewer.context || {}),
            review_task_id: task.task.task_id,
          },
          idempotencyKey: `${idempotencyKey}:review`,
          requiresUpstreamEvidence: true,
        });
      }
      return { dag, task: task.task };
    });
    const handle = handleFor(created.dag, created.task);
    return { ...handle, task_handles: [handle], synthesis_handle: null };
  }

  async followup(input: SubagentFollowupInput): Promise<SubagentHandle> {
    const dag = getAgentDag(input.workspaceId, assertNonEmpty(input.dagId, "dagId"));
    if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
    const { task } = taskNode(dag, assertNonEmpty(input.taskId, "taskId"));
    if (["completed", "cancelled"].includes(dag.status) || ["completed", "cancelled", "skipped"].includes(task.status)) {
      throw Object.assign(new Error("A terminal Subagent task cannot receive a follow-up."), { code: "subagent_task_terminal" });
    }
    if (listAgentDagGates(input.workspaceId, dag.dag_id).some((gate) => gate.node_id === task.node_id && gate.status === "pending")) {
      throw Object.assign(new Error("Resolve the Agent DAG Human Gate before sending a follow-up."), { code: "subagent_waiting_human" });
    }
    const instruction = assertNonEmpty(input.instruction, "instruction");
    if (instruction.length > 32_000) throw Object.assign(new Error("Subagent instruction exceeds 32000 characters."), { code: "subagent_instruction_too_large" });
    const mode: AgentTaskSteeringMode = input.mode === "interrupt_now" ? "interrupt_now" : "next_round";
    const steeringContext = normalizeAgentTaskSteeringContext(input.context);
    const idempotencyKey = assertNonEmpty(input.idempotencyKey, "idempotencyKey");
    const messageIdempotencyKey = `subagent.followup:${idempotencyKey}`;
    const existingInstruction = listAgentMessages(input.workspaceId, dag.dag_id).find(message => message.idempotency_key === messageIdempotencyKey);
    if (existingInstruction) {
      if (existingInstruction.task_id !== task.task_id || existingInstruction.payload.instruction !== instruction) {
        throw Object.assign(new Error("Instruction request id conflicts with its original task or content."), { code: "subagent_instruction_conflict" });
      }
      return handleFor(dag, task);
    }
    if (pendingAgentTaskInstructions(task).length >= 32) throw Object.assign(new Error("Subagent instruction queue is full."), { code: "subagent_instruction_queue_full" });
    let currentDag = dag;
    let queuedInstruction: AgentTaskInstruction | undefined;
    let shouldInterruptRunningTask = false;
    runJsonStorageTransaction(() => {
      Object.assign(task, getAgentTask(input.workspaceId, task.task_id));
      const existing = listAgentMessages(input.workspaceId, dag.dag_id).find(message => message.idempotency_key === messageIdempotencyKey);
      if (existing) {
        if (existing.task_id !== task.task_id || existing.payload.instruction !== instruction) {
          throw Object.assign(new Error("Instruction request id conflicts with its original task or content."), { code: "subagent_instruction_conflict" });
        }
        return;
      }
      if (["completed", "cancelled", "skipped"].includes(task.status)) throw Object.assign(new Error("A terminal Subagent task cannot receive a follow-up."), { code: "subagent_task_terminal" });
      if (pendingAgentTaskInstructions(task).length >= 32) throw Object.assign(new Error("Subagent instruction queue is full."), { code: "subagent_instruction_queue_full" });
      if (task.status === "blocked" || task.status === "failed") {
        if (!this.runner.resumeTask) throw Object.assign(new Error("Task recovery is unavailable."), { code: "subagent_task_recovery_unavailable" });
        currentDag = this.runner.resumeTask({ workspaceId: input.workspaceId, dagId: dag.dag_id, taskId: task.task_id, reason: input.reason?.trim() || "Subagent follow-up recovery." });
        Object.assign(task, getAgentTask(input.workspaceId, task.task_id));
      }
      shouldInterruptRunningTask = mode === "interrupt_now" && (task.status === "running" || task.status === "accepted");
      const receivedAt = nowIso();
      const queued: AgentTaskInstruction = {
        instruction,
        received_at: receivedAt,
        idempotency_key: idempotencyKey,
        mode,
        ...(steeringContext ? { context: steeringContext } : {}),
        ...(input.origin === "coordination" ? { origin: "coordination" } : {}),
      };
      queuedInstruction = queued;
      task.context = {
        ...task.context,
        pending_followups: [...(Array.isArray(task.context.pending_followups) ? task.context.pending_followups : []), queued],
        latest_followup: queued,
      };
      saveAgentTask(task, { recovery: true });
      appendAgentMessage({
        workspaceId: input.workspaceId,
        dagId: currentDag.dag_id,
        taskId: task.task_id,
        messageType: "task.steer",
        correlationId: task.task_id,
        idempotencyKey: messageIdempotencyKey,
        payload: {
          instruction,
          received_at: receivedAt,
          mode,
          ...(steeringContext ? { context: steeringContext } : {}),
        },
        artifactRefs: [],
      });
      if (task.assigned_agent_run_id) {
        const activeRun = getAgentRun(task.assigned_agent_run_id);
        const preview = instruction.replace(/\s+/gu, " ").trim().slice(0, 140);
        appendAgentRunEvent({
          workspaceId: input.workspaceId,
          dagId: currentDag.dag_id,
          nodeId: task.node_id,
          taskId: task.task_id,
          agentRunId: task.assigned_agent_run_id,
          childSessionId: activeRun?.session_id || null,
          type: "agent.progress",
          status: "info",
          summary: shouldInterruptRunningTask
            ? `Interrupting to apply steering: ${preview}`
            : `Steering queued for next step: ${preview}`,
          payload: {
            phase: "steering_queued",
            instruction_key: idempotencyKey,
            mode,
            context_count: steeringContextItemCount(steeringContext),
            instruction_preview: preview,
          },
          idempotencyKey: `agent.steering.queued:${task.assigned_agent_run_id}:${idempotencyKey}`,
        });
      }
    });
    const interrupted = shouldInterruptRunningTask
      ? Boolean(this.runner.steerInterruptTask?.({
          workspaceId: input.workspaceId,
          dagId: currentDag.dag_id,
          taskId: task.task_id,
          reason: input.reason?.trim() || "Interrupted to apply mid-flight steering instruction.",
        }))
      : false;
    if (currentDag.status !== "paused") void this.runner.run({ workspaceId: input.workspaceId, dagId: currentDag.dag_id })
      .catch((error) => console.error(`Subagent follow-up execution failed for ${currentDag.dag_id}/${task.task_id}:`, error));
    return {
      ...handleFor(currentDag, task),
      ...(queuedInstruction ? { queued_instruction: queuedInstruction } : {}),
      interrupted,
    };
  }

  async interrupt(input: SubagentInterruptInput): Promise<SubagentHandle> {
    const dag = getAgentDag(input.workspaceId, assertNonEmpty(input.dagId, "dagId"));
    if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
    if (input.taskId) {
      const { task } = taskNode(dag, input.taskId);
      if (!this.runner.interruptTask) throw Object.assign(new Error("Task interruption is unavailable."), { code: "subagent_task_interrupt_unavailable" });
      const interrupted = this.runner.interruptTask({ workspaceId: input.workspaceId, dagId: dag.dag_id, taskId: task.task_id, mode: input.mode || "pause", reason: assertNonEmpty(input.reason, "reason") });
      return handleFor(interrupted, getAgentTask(input.workspaceId, task.task_id)!);
    }
    const target = dag.nodes.find((node) => node.status === "running" || node.status === "accepted") || dag.nodes[0];
    if (!target) throw Object.assign(new Error("Agent DAG has no Subagent task."), { code: "subagent_task_not_found" });
    const reason = assertNonEmpty(input.reason, "reason");
    const interrupted = input.mode === "cancel"
      ? this.runner.cancel({ workspaceId: input.workspaceId, dagId: dag.dag_id, reason })
      : this.runner.pause({ workspaceId: input.workspaceId, dagId: dag.dag_id, reason });
    const task = getAgentTask(input.workspaceId, target.task_id);
    if (!task) throw Object.assign(new Error("Subagent task not found after interrupt."), { code: "subagent_task_not_found" });
    return handleFor(interrupted, task);
  }

  async list(input: SubagentListInput): Promise<SubagentSummary[]> {
    const dags = input.dagId
      ? [getAgentDag(input.workspaceId, input.dagId)].filter((dag): dag is AgentDagRecord => !!dag)
      : listAgentDags(input.workspaceId, input.sessionId);
    return dags.flatMap((dag) => listAgentTasks(input.workspaceId, dag.dag_id)
      .filter((task) => !input.taskId || task.task_id === input.taskId)
      .map((task) => {
        const node = dag.nodes.find((candidate) => candidate.task_id === task.task_id);
        const handle = handleFor(dag, task);
        const result = listAgentResults(task.task_id).filter(candidate => candidate.agent_run_id === handle.agent_run_id).at(-1);
        const run = handle.agent_run_id ? getAgentRun(handle.agent_run_id) : null;
        return {
          ...handle,
          title: task.title,
          objective: task.objective,
          agent_id: task.binding_snapshot.agent_id,
          agent_version: task.binding_snapshot.agent_version,
          agent_name: task.binding_snapshot.agent_name,
          role: node?.role || task.binding_snapshot.agent_role,
          updated_at: task.updated_at,
          final_reply: result?.summary || null,
          model_route: { provider_connection_id: task.binding_snapshot.provider_connection_id, model: task.binding_snapshot.model,
            connection_revision: task.binding_snapshot.connection_revision, source: "frozen_binding_snapshot" },
          result_ref: result ? { result_id: result.result_id, node_id: task.node_id, read_tool: "dag_status", result_field: "summary" } : null,
          usage: run?.metadata?.usage_summary || null,
        } satisfies SubagentSummary;
      }))
      .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  }

  async capabilities(input: SubagentCapabilitiesInput): Promise<SubagentCapabilities> {
    const binding = input.binding;
    const delegationTools = binding?.capability_policy?.delegation_tools;
    const ceiling = delegationTools ?? binding?.tool_policy.allowed_tools;
    const strictCeiling = delegationTools !== undefined || binding?.capability_selection !== undefined;
    const capabilityIds = getCapabilityRegistry()
      .listCapabilities(input.workspaceId)
      .map((descriptor) => descriptor.capability_id)
      .filter((capabilityId) => !binding || (
        ((!strictCeiling && ceiling?.length === 0) || ceiling?.includes(capabilityId)) &&
        !binding.tool_policy.denied_tools.includes(capabilityId)
      ));
    const dag = capabilityPolicyDag(input);
    return {
      provider_id: "native-agent-dag",
      runtime: "native",
      durable: true,
      lifecycle: { spawn: true, followup: true, interrupt: true, list: true },
      control_authority: "agent-dag-runner",
      can_create_top_level_workflow: false,
      capability_ids: capabilityIds,
      limits: {
        max_delegation_depth: dag?.policy.max_delegation_depth ?? null,
        allowed_tool_count: capabilityIds.length,
      },
    };
  }
}

import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "./app.js";
import type { AgentDagRunner } from "./agent-dag-runner.js";
import { getAgentDag, getAgentTask, listAgentDagGates, listAgentResults } from "./agent-orchestration-store.js";
import { createAgentRun, getAgentRun, saveAgentRun } from "./agent-runtime-store.js";
import { agentDagDeliveryAssessment, qualifiedAgentDagFinalResult } from "./agent-dag-aggregation.js";
import { streamProviderConversationReply, type ConversationProviderEvidence } from "./conversation-provider.js";
import { dependencyResultDigest } from "./dependency-result-content.js";
import { executeConversationTool } from "./conversation-tools.js";
import { claimConversationInbox, listConversationInbox, settleConversationInbox } from "./conversation-inbox-store.js";
import { claimConversationRequestReceipt, completeConversationRequestReceipt } from "./conversation-request-receipt-store.js";
import { acquireConversationTurnLease, assertConversationTurnLeaseFence, getConversationTurnLease, isConversationTurnLeaseActive, releaseConversationTurnLease } from "./conversation-turn-lease-store.js";
import { getRequestAuthContext, runWithRequestContext } from "./request-security.js";
import { executionCostCalibrationProfile } from "./agent-execution-cost.js";
import { createSessionMessage } from "./session-message-store.js";
import { createSession, getSession, saveSession, saveSessionFromAsyncProjection } from "./session-store.js";
import { rootSessionFor } from "./web-source-store.js";
import { isPlainObject, nowIso } from "./utils.js";
import type { RequestAuthContext } from "@my-mate/shared-types/identity";
import { appendConversationEvent } from "./conversation-event-store.js";
import { enqueueConversationInbox, getConversationInbox, revalidateInboxContext } from "./conversation-inbox-store.js";
import { listSessionMessages, saveSessionMessage } from "./session-message-store.js";
import type { AgentDagNode, AgentDagRecord, AgentResultRecord, SessionMessageRecord } from "./types.js";
import { estimateUsageCost } from "./evaluation/pricing/estimator.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import {
  bindAgentDagBudgetReservation,
  commitAgentDagBudgetReservation,
  dispatchAgentDagBudgetReservation,
  releaseAgentDagBudgetReservation,
  reserveAgentDagBudget,
  type AgentDagBudgetReservation,
} from "./agent-dag-budget-store.js";
import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";

export const AGENT_DAG_COORDINATION_TOOLS = ["dag_status", "subagent_list", "subagent_followup", "subagent_interrupt", "tool_result_read"];
const coordinationBudget = { max_tool_rounds: 4, max_tool_calls: 4, max_runtime_seconds: 60, max_total_tokens: 16_384 };

function coordinationUsage(evidence: ConversationProviderEvidence | undefined, binding: AgentDagRecord["orchestrator_binding"], startedAt: number, toolCalls: number) {
  const inputTokens = typeof evidence?.usage.input_tokens === "number" ? Math.max(0, evidence.usage.input_tokens) : null;
  const outputTokens = typeof evidence?.usage.output_tokens === "number" ? Math.max(0, evidence.usage.output_tokens) : null;
  const totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  const usage: UsageSummary = {
    availability: inputTokens !== null && outputTokens !== null ? "available" : totalTokens > 0 ? "partial" : "unavailable",
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: evidence?.usage.cache_read_tokens ?? null,
    cache_write_tokens: evidence?.usage.cache_write_tokens ?? null,
    reasoning_tokens: evidence?.usage.reasoning_tokens ?? null,
    total_tokens: totalTokens,
    duration_ms: null,
    turn_count: 1,
    provider_reported_cost: null,
    estimated_cost: null,
  };
  const estimated = estimateUsageCost(usage, binding.provider_id, binding.model);
  const estimatedCostUsd = estimated?.currency.toUpperCase() === "USD"
    ? Math.max(0, Number(estimated.amount_decimal))
    : null;
  const costStatus = totalTokens <= 0 ? "unavailable" : estimatedCostUsd === null ? "partial" : "complete";
  return {
    source: "main_coordination",
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: usage.cache_read_tokens,
    cache_write_tokens: usage.cache_write_tokens,
    reasoning_tokens: usage.reasoning_tokens,
    total_tokens: totalTokens,
    input_token_accounting: evidence?.usage.input_token_accounting || "unavailable",
      output_token_accounting: evidence?.usage.output_token_accounting || "unavailable",
    tool_rounds: evidence?.tool_rounds ?? 0,
    tool_calls: toolCalls,
    runtime_seconds: Math.ceil((Date.now() - startedAt) / 1000),
    estimated_cost_usd: estimatedCostUsd,
    cost_status: costStatus,
    accounting_status: costStatus,
  } as const;
}

function coordinationReservedCost(binding: AgentDagRecord["orchestrator_binding"]): number | undefined {
  const usage: UsageSummary = {
    availability: "partial",
    input_tokens: coordinationBudget.max_total_tokens,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: null,
    total_tokens: coordinationBudget.max_total_tokens,
    duration_ms: null,
    turn_count: 1,
    provider_reported_cost: null,
    estimated_cost: null,
  };
  const estimated = estimateUsageCost(usage, binding.provider_id, binding.model);
  if (!estimated || estimated.currency.toUpperCase() !== "USD") return undefined;
  return Math.max(0, Number(estimated.amount_decimal));
}

function boundedCoordinationText(value: string, maximumBytes: number): string {
  const bytes = Buffer.from(value);
  let end = Math.min(bytes.length, maximumBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function coordinationResultProjection(node: AgentDagNode, result: AgentResultRecord | undefined) {
  if (!result) return null;
  const missing = Array.isArray(node.metadata.completion_missing_artifacts) ? node.metadata.completion_missing_artifacts : [];
  return { result_id: result.result_id, status: result.status, summary: boundedCoordinationText(result.summary, 2048),
    summary_truncated: Buffer.byteLength(result.summary) > 2048, agent_run_id: result.agent_run_id,
    producer_node_id: result.producer_node_id || node.node_id, producer_task_id: result.producer_task_id || result.task_id,
    producer_result_id: result.producer_result_id || result.result_id, execution_generation: node.metadata.execution_generation ?? null,
    state_revision: result.state_revision ?? null, generated_at: result.generated_at || result.created_at,
    result_digest: dependencyResultDigest(result), verification_status: result.verification.status, error_code: result.error_code,
    artifact_refs: result.artifact_refs.slice(0, 16).map((artifact) => ({ artifact_id: artifact.artifact_id,
      name: boundedCoordinationText(artifact.name, 256), kind: boundedCoordinationText(artifact.kind, 128),
      uri: artifact.uri ? boundedCoordinationText(artifact.uri, 512) : null, sha256: artifact.sha256, size_bytes: artifact.size_bytes })),
    artifact_refs_omitted: Math.max(0, result.artifact_refs.length - 16),
    missing_artifacts: missing.slice(0, 16).map((value) => boundedCoordinationText(String(value), 256)),
    missing_artifacts_omitted: Math.max(0, missing.length - 16), output_omitted: true };
}

export function coordinationIdentity(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function recordAgentDagCoordinationEvent(input: {
  workspaceId: string; sessionId: string; dagId: string; nodeId: string; taskId: string;
  agentRunId: string | null; status: string; summary: string; content?: Record<string, unknown>;
}): SessionMessageRecord | null {
  if (input.status === "started") return null;
  const identity = coordinationIdentity([input.workspaceId, input.sessionId, input.dagId, input.nodeId, input.agentRunId, input.status]);
  const existing = listSessionMessages(input.sessionId).find((message) => message.content.coordination_event_id === identity);
  if (existing) return existing;
  const event = appendConversationEvent({ workspaceId: input.workspaceId, sessionId: input.sessionId,
    type: "agent_dag.coordination.pending", idempotencyKey: `dag-coordination:${identity}`,
    payload: { coordination_event_id: identity, dag_id: input.dagId, node_id: input.nodeId, task_id: input.taskId,
      agent_run_id: input.agentRunId, outcome: input.status } });
  return saveSessionMessage({ message_id: `dag-coordination-${identity}`, session_id: input.sessionId,
    role: "system", kind: "agent_activity", created_at: event.created_at, linked_run_id: null, linked_node_run_id: null,
    content: { ...input.content, text: input.summary, summary: input.summary, event: input.status,
      agent_dag_id: input.dagId, node_id: input.nodeId, task_id: input.taskId, agent_run_id: input.agentRunId,
      coordination_event_id: identity, coordination_state: "pending" } });
}

export function requiresAgentDagCoordination(status: string): boolean {
  return ["waiting_human", "failed", "cancelled", "incomplete"].includes(status);
}

export function pendingAgentDagCoordinationEvents(sessionId: string, dagId: string): SessionMessageRecord[] {
  return listSessionMessages(sessionId).filter((message) => message.content.agent_dag_id === dagId &&
    typeof message.content.coordination_event_id === "string" && message.content.coordination_state !== "acked");
}

export function acknowledgeAgentDagCoordination(events: SessionMessageRecord[], workspaceId: string, responseId: string): void {
  for (const event of events) {
    saveSessionMessage({ ...event, content: { ...event.content, coordination_state: "acked", coordination_response_id: responseId } });
    appendConversationEvent({ workspaceId, sessionId: event.session_id, type: "agent_dag.coordination.acked",
      idempotencyKey: `dag-coordination-ack:${event.content.coordination_event_id}`,
      payload: { coordination_event_id: event.content.coordination_event_id, response_message_id: responseId } });
  }
}

export function agentDagCoordinationStable(dag: AgentDagRecord): boolean {
  if (dag.status === "ready" || dag.status === "running") return dag.nodes.some((node) =>
    ["queued", "accepted", "running"].includes(node.status)) && dag.nodes.some((node) =>
    ["completed", "failed", "blocked", "cancelled"].includes(node.status));
  return ["ready", "running", "waiting_human", "completed", "failed", "cancelled"].includes(dag.status);
}

export function enqueueAgentDagCoordination(input: {
  dag: AgentDagRecord; sessionId: string; events: SessionMessageRecord[]; context: RequestAuthContext; facts: Record<string, unknown>;
}) {
  if (!input.events.length || !agentDagCoordinationStable(input.dag)) return null;
  const context = revalidateInboxContext(input.context, input.sessionId);
  if (context.selected_workspace.workspace_id !== input.dag.workspace_id) throw new Error("DAG coordination workspace mismatch.");
  const eventIds = input.events.map((message) => String(message.content.coordination_event_id)).sort();
  const requestId = `dag-coordination:${coordinationIdentity([input.dag.dag_id, eventIds])}`;
  const existing = getConversationInbox(input.dag.workspace_id, input.sessionId, requestId);
  if (existing) return existing;
  const content = JSON.stringify({ agent_dag_coordination: true, dag_id: input.dag.dag_id, event_ids: eventIds,
    facts: input.facts });
  return enqueueConversationInbox(input.sessionId, { type: "conversation.send", request_id: requestId, content,
    provider_connection_id: input.dag.orchestrator_binding.provider_connection_id || undefined,
    model: input.dag.orchestrator_binding.model }, context);
}

export function guardedCoordinationToolCall(input: {
  name: string; arguments: Record<string, unknown>; dag: AgentDagRecord; requestId: string; gatedTaskIds: string[];
  readableActionIds?: ReadonlySet<string>;
}) {
  if (!AGENT_DAG_COORDINATION_TOOLS.includes(input.name)) throw new Error("Tool exceeds the DAG coordination ceiling.");
  const args = input.arguments;
  if (input.name === "tool_result_read") {
    if (typeof args.action_id !== "string" || !input.readableActionIds?.has(args.action_id)) {
      throw new Error("Coordination can only read tool results produced by this continuation.");
    }
    return args;
  }
  if (args.dag_id !== input.dag.dag_id) throw new Error("Coordination tools must target the event DAG.");
  if (input.name === "dag_status" && args.node_id !== undefined && !input.dag.nodes.some((node) => node.node_id === args.node_id)) {
    throw new Error("Coordination status must target a node in the event DAG.");
  }
  if (input.name === "subagent_followup" || input.name === "subagent_interrupt") {
    const node = input.dag.nodes.find((candidate) => candidate.task_id === args.task_id);
    if (!node || node.status === "completed" || node.status === "skipped") throw new Error("Coordination cannot change completed siblings.");
    if (input.gatedTaskIds.includes(node.task_id)) throw new Error("Resolve the human Gate before steering this task.");
    if (input.name === "subagent_followup") return { ...args,
      idempotency_key: `${input.requestId}:${node.task_id}:followup` };
  }
  return args;
}

export function createAgentDagCoordinator(hooks: {
  fetchImpl?: typeof fetch;
  toolExecutor?: typeof executeConversationTool;
  streamSessionConversationTurn: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
  publishDurableSessionMessage: (message: SessionMessageRecord) => void;
  invalidateSessionWorkspace: (sessionId: string) => void;
}) {
  async function consumeAgentDagCoordination(input: ConversationStreamTurnInput, envelope: string): Promise<ConversationStreamTurnResult> {
    const payload = JSON.parse(envelope) as { dag_id: string; event_ids: string[] };
    const parent = getSession(input.sessionId)!;
    const workspaceId = parent.workspace_id || "default";
    const dag = getAgentDag(workspaceId, payload.dag_id);
    if (!dag || !agentDagCoordinationStable(dag)) throw new Error("DAG coordination waits for a stable execution boundary.");
    const owner = getSession(dag.session_id);
    if (!owner || rootSessionFor(owner) !== parent.session_id || !Array.isArray(payload.event_ids) || !payload.event_ids.length) {
      throw new Error("DAG coordination does not belong to this conversation.");
    }
    const events = pendingAgentDagCoordinationEvents(parent.session_id, dag.dag_id)
      .filter((message) => payload.event_ids.includes(String(message.content.coordination_event_id)));
    const responseId = `dag-coordination-response-${coordinationIdentity([input.turnRequestId])}`;
    const savedResponse = listSessionMessages(parent.session_id).find((message) => message.message_id === responseId);
    if (savedResponse) {
      acknowledgeAgentDagCoordination(events, workspaceId, savedResponse.message_id);
      return { session: parent, assistantMessage: savedResponse };
    }
    if (!events.length) throw new Error("DAG coordination outcomes have already been consumed.");
    const coordinationRequestKey = input.turnRequestId || `dag-coordination:${coordinationIdentity([dag.dag_id, payload.event_ids])}`;
    const coordinationOwnerId = `coordination:${dag.dag_id}:${coordinationRequestKey}`;
    const coordinationGeneration = 1;
    const hidden = createSession({ title: `[Main Agent coordination] ${dag.title}`, created_by: parent.created_by,
      workspace_id: workspaceId, autonomy_mode: "assisted", provider_connection_id: dag.orchestrator_binding.provider_connection_id,
      model: dag.orchestrator_binding.model, agent_id: dag.orchestrator_binding.agent_id,
      agent_version: dag.orchestrator_binding.agent_version, agent_binding_mode: "pinned", defer_conversation_reply: true });
    hidden.hidden = true;
    hidden.hidden_at = nowIso();
    hidden.hidden_by = "agent-dag-coordinator";
    hidden.metadata = { ...(hidden.metadata || {}), agent_binding_snapshot: dag.orchestrator_binding,
      hidden_from_task_list: true, subagent: true, parent_session_id: parent.session_id,
      agent_dag_id: dag.dag_id, coordination_request_id: input.turnRequestId };
    saveSession(hidden);
    const run = createAgentRun({ workspaceId, kind: "continuation", bindingSnapshot: dag.orchestrator_binding,
      sessionId: hidden.session_id, workflowRunId: dag.dag_id,
      metadata: { agent_dag_id: dag.dag_id, orchestration_phase: "coordinate", coordination_request_id: input.turnRequestId,
        cost_calibration: executionCostCalibrationProfile({ phase: "coordinate" }),
        execution_generation: coordinationGeneration,
        coordination_event_ids: payload.event_ids, coordination_budget: coordinationBudget,
        dag_node_budget_accounting: "separate_coordination_receipt" } });
    const prompt = [
      "Act as the Main Agent coordinating the existing DAG at a node outcome boundary.",
      "Consume the durable outcomes. Identify completed work, partial deliverables, failures and repair needs.",
      "Sibling tasks may still be running. Use only scoped controls for the affected unfinished task. Do not pause the graph, rerun completed siblings, create a new DAG, approve Gates, or apply changes.",
      "A human authorization/input Gate requires the user; report it without bypassing it. If no safe repair exists, state the missing input.",
      "A partial delivery is not full verification. Keep the gap explicit. Give a short coordination decision, not another full report.",
      "Result projections omit full output. If details are needed, use dag_status with the affected node_id and result_field (summary or typed_output), then read only that receipt with bounded tool_result_read pages. Never page the entire graph to inspect one node.",
      `Objective: ${boundedCoordinationText(dag.objective, 2048)}`,
      envelope,
    ].join("\n\n");
    const userMessage = createSessionMessage({ session_id: hidden.session_id, role: "user", kind: "text", content: { text: prompt } });
    const readableActionIds = new Set<string>();
    const startedAt = Date.now();
    const deadline = AbortSignal.timeout(coordinationBudget.max_runtime_seconds * 1000);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    let providerEvidence: ConversationProviderEvidence | undefined;
    let coordinationReservation: AgentDagBudgetReservation | null | undefined;
    let providerInvocationStarted = false;
    let reservationSettled = false;
    let completedResponse: SessionMessageRecord | null = null;
    try {
      const reservedCost = coordinationReservedCost(dag.orchestrator_binding);
      coordinationReservation = reserveAgentDagBudget({
        workspaceId,
        dagId: dag.dag_id,
        ownerId: coordinationOwnerId,
        idempotencyKey: `coordination:${dag.dag_id}:${coordinationRequestKey}`,
        reservationId: `dag_budget_${dag.dag_id}_coordination_${coordinationIdentity([dag.dag_id, coordinationRequestKey])}`,
        executionGeneration: coordinationGeneration,
        reserved: {
          agent_runs: 1,
          tool_rounds: coordinationBudget.max_tool_rounds,
          runtime_seconds: coordinationBudget.max_runtime_seconds,
          tokens: coordinationBudget.max_total_tokens,
          ...(reservedCost === undefined ? {} : { cost_usd: reservedCost }),
        },
        usage: dag.budget_usage,
        limits: {
          agent_runs: dag.policy.max_total_agent_runs,
          tool_rounds: dag.policy.max_total_tool_rounds,
          runtime_seconds: dag.policy.max_runtime_seconds,
          tokens: dag.policy.max_total_tokens,
          ...(dag.policy.max_cost_usd == null ? {} : { cost_usd: dag.policy.max_cost_usd }),
        },
        ttlMs: Math.max(120_000, coordinationBudget.max_runtime_seconds * 1_000 + 30_000),
      });
      if (coordinationReservation === null) {
        throw Object.assign(new Error("The DAG coordination budget is already consumed or unavailable; completed work is preserved for resume."), {
          code: "agent_dag_coordination_budget_exhausted",
          retryable: true,
        });
      }
      if (!coordinationReservation) {
        run.metadata = { ...run.metadata, budget_accounting: "unavailable" };
        saveAgentRun(run);
      } else {
      const dispatchBinding = {
        reservation_id: coordinationReservation.reservation_id,
        agent_run_id: run.agent_run_id,
        child_session_id: hidden.session_id,
        execution_generation: coordinationReservation.execution_generation ?? coordinationGeneration,
        execution_boundary: "control-plane-in-process",
        checkpoint_id: null,
        runtime_job_id: null,
        runtime_run_id: null,
        runtime_node_run_id: null,
        provider_request_key: coordinationIdentity([workspaceId, dag.dag_id, coordinationRequestKey, coordinationGeneration]),
      } as const;
      run.metadata = { ...run.metadata, budget_reservation_id: coordinationReservation.reservation_id, dispatch_binding: dispatchBinding };
      saveAgentRun(run);
      const bound = bindAgentDagBudgetReservation({ reservationId: coordinationReservation.reservation_id, ownerId: coordinationOwnerId, binding: dispatchBinding });
      const dispatched = dispatchAgentDagBudgetReservation({ reservationId: coordinationReservation.reservation_id, ownerId: coordinationOwnerId });
      if (!bound || !dispatched || dispatched.status !== "reserved" || !dispatched.dispatched_at) {
        throw Object.assign(new Error("The Main Agent coordination run could not be bound before the Provider request."), { code: "agent_dag_coordination_dispatch_failed" });
      }
      }
    } catch (error) {
      if (coordinationReservation?.status === "reserved") {
        try { releaseAgentDagBudgetReservation({ reservationId: coordinationReservation.reservation_id, ownerId: coordinationOwnerId, reason: "coordination_admission_failed" }); } catch { /* keep the original admission error */ }
      }
      run.status = "failed";
      run.error_code = (error as { code?: string })?.code || "agent_dag_coordination_budget_failed";
      run.error_message = error instanceof Error ? error.message : String(error);
      run.finished_at = nowIso();
      saveAgentRun(run);
      throw error;
    }
    function recordUsage(evidence: ConversationProviderEvidence | undefined) {
      const usageSummary = coordinationUsage(evidence, dag!.orchestrator_binding, startedAt, readableActionIds.size);
      run.metadata = { ...run.metadata, usage_summary: usageSummary, coordination_usage_receipt: {
        request_id: input.turnRequestId, agent_run_id: run.agent_run_id, dag_id: payload.dag_id,
        budget: coordinationBudget, usage: usageSummary, dag_node_budget_accounting: "separate_coordination_receipt" } };
      appendConversationEvent({ workspaceId, sessionId: parent.session_id, type: "agent_dag.coordination.usage",
        idempotencyKey: `dag-coordination-usage:${run.agent_run_id}`, payload: run.metadata.coordination_usage_receipt as Record<string, unknown> });
      return usageSummary;
    }
    function settleUsage(evidence: ConversationProviderEvidence | undefined) {
      const usageSummary = recordUsage(evidence);
      if (!coordinationReservation) return usageSummary;
      const actual: Record<string, number> = {
        agent_runs: 1,
        tool_rounds: Number(usageSummary.tool_rounds || 0),
        runtime_seconds: Number(usageSummary.runtime_seconds || 0),
        tokens: Number(usageSummary.total_tokens || 0),
      };
      if (typeof usageSummary.estimated_cost_usd === "number") actual.cost_usd = usageSummary.estimated_cost_usd;
      const committed = commitAgentDagBudgetReservation({
        reservationId: coordinationReservation.reservation_id,
        ownerId: coordinationOwnerId,
        actual,
        accountingStatus: usageSummary.accounting_status,
      });
      if (!committed || committed.status !== "committed") {
        throw Object.assign(new Error("The Main Agent coordination usage receipt could not be committed."), { code: "agent_dag_coordination_settlement_failed" });
      }
      reservationSettled = true;
      return usageSummary;
    }
    try {
      providerInvocationStarted = true;
      const reply = await streamProviderConversationReply({ session: hidden, messages: [userMessage],
        fetchImpl: hooks.fetchImpl, signal, turnRequestId: input.turnRequestId,
        executionBudget: { monotonicDeadlineNs: process.hrtime.bigint() + BigInt(coordinationBudget.max_runtime_seconds) * 1_000_000_000n,
          remainingTotalTokens: coordinationBudget.max_total_tokens },
        allowedToolNames: AGENT_DAG_COORDINATION_TOOLS, skillActivation: false,
        maxToolRounds: coordinationBudget.max_tool_rounds, maxToolCalls: coordinationBudget.max_tool_calls,
        onDelta: () => {}, onToolProgress: input.onToolProgress,
        toolExecutor: async (toolInput) => {
          if (!input.turnLease || !assertConversationTurnLeaseFence(input.turnLease)) throw new Error("DAG coordination lease was fenced.");
          const latestDag = getAgentDag(workspaceId, dag.dag_id)!;
          const gates = listAgentDagGates(workspaceId, dag.dag_id).filter((gate) => gate.status === "pending");
          const call = { ...toolInput.call, arguments: guardedCoordinationToolCall({ name: toolInput.call.name,
            arguments: toolInput.call.arguments, dag: latestDag, requestId: input.turnRequestId!,
            readableActionIds,
            gatedTaskIds: gates.flatMap((gate) => gate.task_id ? [gate.task_id] : latestDag.nodes.map((node) => node.task_id)) }) };
          const context = getRequestAuthContext();
          if (!context) throw new Error("DAG coordination requires the original user authority.");
          const result = await runWithRequestContext(revalidateInboxContext(context, parent.session_id), () =>
            (hooks.toolExecutor || executeConversationTool)({ ...toolInput, call }));
          if (result.action_id) readableActionIds.add(result.action_id);
          return result;
        } });
      providerEvidence = reply.evidence;
      if (reply.evidence.completion_contract?.status !== "satisfied") throw new Error("Main coordination did not complete its decision contract.");
      if (!input.turnLease || !assertConversationTurnLeaseFence(input.turnLease)) throw new Error("DAG coordination lease was fenced before ACK.");
      const response = runJsonStorageTransaction(() => {
      run.status = "completed";
      run.finished_at = nowIso();
      settleUsage(providerEvidence);
      saveAgentRun(run);
      const response = saveSessionMessage({ message_id: responseId, session_id: parent.session_id, role: "orchestrator",
        kind: "agent_activity", created_at: nowIso(), linked_run_id: null, linked_node_run_id: null,
        content: { text: reply.text, summary: reply.text, agent_dag_id: dag.dag_id, event: "coordinated",
          coordination_request_id: input.turnRequestId, coordination_event_ids: payload.event_ids, agent_dag_state_revision: dag.state_revision,
          completion_contract: reply.evidence.completion_contract } });
      const latestDag = getAgentDag(workspaceId, dag.dag_id) || dag;
      const latestPendingEvents = pendingAgentDagCoordinationEvents(parent.session_id, dag.dag_id);
      const latestResults = new Map(latestDag.nodes.flatMap((node) => {
        const result = listAgentResults(node.task_id).at(-1);
        return result ? [[node.task_id, result] as const] : [];
      }));
      const latestDelivery = agentDagDeliveryAssessment(latestDag, latestResults);
      // A scoped repair can finish the final active node while the Main turn
      // is still streaming. Once the DAG is terminal and its delivery is
      // determinable, those events are covered by this coordination decision;
      // leave non-terminal sibling outcomes for a later Main turn.
      const eventsToAcknowledge = ["completed", "failed", "cancelled"].includes(latestDag.status) &&
        ["full", "partial"].includes(latestDelivery.status)
        ? latestPendingEvents
        : events;
      acknowledgeAgentDagCoordination(eventsToAcknowledge, workspaceId, response.message_id);
      return response;
      });
      completedResponse = response;
      hooks.publishDurableSessionMessage(response);
      hooks.invalidateSessionWorkspace(parent.session_id);
      return { session: getSession(parent.session_id) || parent, assistantMessage: response, providerEvidence: reply.evidence };
    } catch (error) {
      if (completedResponse) return { session: getSession(parent.session_id) || parent, assistantMessage: completedResponse, providerEvidence };
      run.status = "failed";
      run.error_code = "agent_dag_coordination_failed";
      run.error_message = error instanceof Error ? error.message : String(error);
      run.finished_at = nowIso();
      const partialEvidence = providerEvidence || (error as { partial_evidence?: ConversationProviderEvidence }).partial_evidence;
      try {
        if (partialEvidence) settleUsage(partialEvidence);
        else if (coordinationReservation && !providerInvocationStarted && !reservationSettled) {
          const released = releaseAgentDagBudgetReservation({ reservationId: coordinationReservation.reservation_id, ownerId: coordinationOwnerId, reason: "coordination_provider_not_started" });
          if (!released) throw Object.assign(new Error("The Main Agent coordination reservation could not be released."), { code: "agent_dag_coordination_settlement_failed" });
          reservationSettled = true;
        }
      } catch (settlementError) {
        run.metadata = { ...run.metadata, budget_settlement_error: settlementError instanceof Error ? settlementError.message : String(settlementError), budget_reservation_pending_reconciliation: true };
      }
      saveAgentRun(run);
      throw error;
    }
  }

  async function reconcileAgentDagCoordination(workspaceId: string, dagId: string): Promise<void> {
    const dag = getAgentDag(workspaceId, dagId);
    if (!dag || !agentDagCoordinationStable(dag)) return;
    const owner = getSession(dag.session_id);
    const parent = owner ? getSession(rootSessionFor(owner)) : null;
    if (!parent) return;
    for (const entry of listConversationInbox(workspaceId, parent.session_id).filter((item) => item.request_id.startsWith("dag-coordination:"))) {
      const responseId = `dag-coordination-response-${coordinationIdentity([entry.request_id])}`;
      const response = listSessionMessages(parent.session_id).find((message) => message.message_id === responseId);
      if (!response || isConversationTurnLeaseActive(getConversationTurnLease(workspaceId, parent.session_id))) continue;
      const envelope = JSON.parse(entry.command.content!) as { dag_id: string; event_ids: string[] };
      if (envelope.dag_id !== dagId) continue;
      acknowledgeAgentDagCoordination(pendingAgentDagCoordinationEvents(parent.session_id, dagId)
        .filter((message) => envelope.event_ids.includes(String(message.content.coordination_event_id))), workspaceId, response.message_id);
      settleConversationInbox(entry, "completed");
      hooks.publishDurableSessionMessage(response);
    }
    for (const node of dag.nodes.filter((candidate) =>
      !["queued", "accepted", "running", "skipped"].includes(candidate.status) &&
      requiresAgentDagCoordination(candidate.status)
    )) {
      const result = listAgentResults(node.task_id).at(-1);
      recordAgentDagCoordinationEvent({ workspaceId, sessionId: parent.session_id, dagId, nodeId: node.node_id,
        taskId: node.task_id, agentRunId: result?.agent_run_id || getAgentTask(workspaceId, node.task_id)?.assigned_agent_run_id || null,
        status: result?.status === "partial" ? "incomplete" : node.status === "blocked" ? "waiting_human" : node.status,
        summary: result?.summary || node.name });
    }
    const events = pendingAgentDagCoordinationEvents(parent.session_id, dagId);
    if (!events.length) return;
    const results = new Map(dag.nodes.flatMap((node) => {
      const result = listAgentResults(node.task_id).at(-1);
      return result ? [[node.task_id, result] as const] : [];
    }));
    if (["full", "partial"].includes(agentDagDeliveryAssessment(dag, results).status)) {
      const delivered = listSessionMessages(parent.session_id).find((message) => message.content.orchestration_summary === true &&
        message.content.agent_dag_state_revision === dag.state_revision && message.content.agent_dag_status === dag.status &&
        message.content.agent_dag_id === dagId && isPlainObject(message.content.completion_contract) &&
        message.content.completion_contract.status === "satisfied");
      if (delivered) acknowledgeAgentDagCoordination(events, workspaceId, delivered.message_id);
      return;
    }
    const rawContext = parent.metadata?.agent_dag_coordination_context;
    if (!isPlainObject(rawContext)) return;
    const context = revalidateInboxContext(rawContext as unknown as Parameters<typeof runWithRequestContext>[0], parent.session_id);
    const entry = enqueueAgentDagCoordination({ dag, sessionId: parent.session_id, events, context,
      facts: { dag_status: dag.status, state_revision: dag.state_revision,
        nodes: dag.nodes.map((node) => ({ node_id: node.node_id, task_id: node.task_id,
          name: boundedCoordinationText(node.name, 256), status: node.status,
          result: coordinationResultProjection(node, results.get(node.task_id)) })),
        gates: listAgentDagGates(workspaceId, dagId).filter((gate) => gate.status === "pending").map((gate) =>
          ({ gate_id: gate.gate_id, task_id: gate.task_id, category: gate.category })) } });
    if (!entry || entry.status !== "queued" || listConversationInbox(workspaceId, parent.session_id)[0]?.sequence !== entry.sequence) return;
    const lease = acquireConversationTurnLease({ workspaceId, sessionId: parent.session_id,
      ownerId: `dag-coordination:${process.pid}:${randomUUID()}`, requestId: entry.request_id, requestDigest: entry.request_digest });
    if (!lease) return;
    try {
      if (!claimConversationInbox(entry, lease.lease_id)) return;
      const claimedEntry = { ...entry, status: "dispatching" as const, lease_id: lease.lease_id };
      const receipt = claimConversationRequestReceipt({ workspaceId, sessionId: parent.session_id,
        requestId: entry.request_id, requestDigest: entry.request_digest, leaseId: lease.lease_id });
      if (!receipt.claimed) {
        settleConversationInbox(claimedEntry, receipt.receipt.terminal_type === "conversation.completed" ? "completed" : "recovery_required",
          receipt.receipt.terminal_type === "conversation.completed" ? null : "Review the saved Main coordination outcome before replay.");
        return;
      }
      try {
        const result = await runWithRequestContext(context, () => hooks.streamSessionConversationTurn({ sessionId: parent.session_id,
          content: entry.command.content, turnRequestId: entry.request_id, turnLease: lease, onDelta: () => {} }));
        completeConversationRequestReceipt({ receipt: receipt.receipt, leaseId: lease.lease_id, checkpointId: null,
          terminalType: "conversation.completed", terminalPayload: { assistant_message: result.assistantMessage } });
        settleConversationInbox(claimedEntry, "completed");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        completeConversationRequestReceipt({ receipt: receipt.receipt, leaseId: lease.lease_id, checkpointId: null,
          terminalType: "conversation.error", terminalPayload: { message } });
        settleConversationInbox(claimedEntry, "recovery_required", message);
        const current = getSession(parent.session_id);
        if (current?.metadata?.latest_agent_dag_id === dagId) {
          current.metadata = { ...current.metadata, pending_decision: "Review the interrupted Main coordination before replaying lifecycle controls.",
            agent_dag_coordination_recovery: { dag_id: dagId, request_id: entry.request_id, reason: message } };
          saveSessionFromAsyncProjection(current, "agent_dag_coordination_recovery_required");
          hooks.invalidateSessionWorkspace(current.session_id);
        }
      }
    } finally { releaseConversationTurnLease(lease); }
  }

  const coordinationWakeups = new Map<string, Promise<void>>();
  const coordinationWakeAgain = new Set<string>();
  function wakeAgentDagCoordination(workspaceId: string, dagId: string): void {
    const key = `${workspaceId}:${dagId}`;
    if (coordinationWakeups.has(key)) {
      coordinationWakeAgain.add(key);
      return;
    }
    const continuation = Promise.resolve().then(async () => {
      do {
        coordinationWakeAgain.delete(key);
        await reconcileAgentDagCoordination(workspaceId, dagId);
      } while (coordinationWakeAgain.has(key));
    }).catch((error) => console.error(`Agent DAG coordination failed for ${key}:`, error))
      .finally(() => coordinationWakeups.delete(key));
    coordinationWakeups.set(key, continuation);
  }

  const onNodeActivity: NonNullable<ConstructorParameters<typeof AgentDagRunner>[0]["onNodeActivity"]> = async (event) => {
      const parentSession = getSession(event.parentSessionId);
      if (!parentSession) return;
      const eventKey = `${event.dagId}:${event.nodeId}:${event.agentRunId || "control"}:${event.status}`;
      const duplicate = listSessionMessages(parentSession.session_id).some((message) =>
        message.kind === "agent_activity" && message.content.event_key === eventKey,
      );
      const coordination = requiresAgentDagCoordination(event.status)
        ? recordAgentDagCoordinationEvent({ workspaceId: parentSession.workspace_id || "default",
          sessionId: parentSession.session_id, dagId: event.dagId, nodeId: event.nodeId, taskId: event.taskId,
          agentRunId: event.agentRunId, status: event.status, summary: event.summary,
          content: { event_key: eventKey, lifecycle_key: `${event.dagId}:${event.nodeId}`,
            parent_agent_dag_id: event.parentDagId, child_session_id: event.childSessionId,
            agent_name: event.agentName, agent_role: event.role, model: event.model } })
        : null;
      if (duplicate && !coordination) return;
      const activity = coordination || createSessionMessage({
        session_id: parentSession.session_id,
        role: "system",
        kind: "agent_activity",
        content: {
          event_key: eventKey,
          lifecycle_key: `${event.dagId}:${event.nodeId}`,
          event: event.status,
          text: event.summary,
          summary: event.summary,
          agent_dag_id: event.dagId,
          parent_agent_dag_id: event.parentDagId,
          node_id: event.nodeId,
          task_id: event.taskId,
          agent_run_id: event.agentRunId,
          child_session_id: event.childSessionId,
          agent_name: event.agentName,
          agent_role: event.role,
          model: event.model,
        },
      });
      parentSession.updated_at = activity.created_at;
      hooks.publishDurableSessionMessage(activity);
      parentSession.metadata = {
        ...(parentSession.metadata || {}),
        latest_agent_activity_at: activity.created_at,
        latest_agent_activity_node_id: event.nodeId,
      };
      saveSessionFromAsyncProjection(parentSession, "agent_dag_activity");
      hooks.invalidateSessionWorkspace(parentSession.session_id);
      if (coordination) wakeAgentDagCoordination(parentSession.workspace_id || "default", event.dagId);
  };

  return { consumeAgentDagCoordination, reconcileAgentDagCoordination, wakeAgentDagCoordination, onNodeActivity,
    waitForIdle: async () => {
      while (coordinationWakeups.size) await Promise.allSettled([...coordinationWakeups.values()]);
    } };
}
export function needsAgentDagReconciliation(dag: AgentDagRecord, hooks: {
  historical: boolean;
  aggregation: (workspaceId: string, dag: AgentDagRecord) => { status: string; latest_run_id: string | null; attempt_count: number };
  pendingDecision: (dag: AgentDagRecord, parent: import("./types.js").SessionRecord) => string | null;
}): boolean {
    if (!agentDagCoordinationStable(dag)) return false;
    const owner = getSession(dag.session_id);
    if (owner && owner.metadata?.latest_agent_dag_id !== dag.dag_id &&
      ["completed", "failed", "cancelled"].includes(dag.status)) return false;
    if (owner?.metadata?.latest_agent_dag_id === dag.dag_id &&
      owner.metadata.latest_agent_dag_aggregation_state_revision === dag.state_revision &&
      owner.status === "completed" && owner.metadata.agent_dag_delivery !== undefined &&
      pendingAgentDagCoordinationEvents(dag.session_id, dag.dag_id).length === 0) return false;
    const aggregation = hooks.aggregation(dag.workspace_id, dag);
    if (aggregation.status === "completed") {
      const parent = getSession(dag.session_id);
      if (!parent || parent.metadata?.latest_agent_dag_id !== dag.dag_id) return false;
      return parent?.metadata?.latest_agent_dag_aggregation_state_revision !== dag.state_revision ||
        parent?.metadata?.agent_dag_delivery === undefined || pendingAgentDagCoordinationEvents(dag.session_id, dag.dag_id).length > 0 ||
        parent?.status === "running" || parent?.status === "waiting_human" && !hooks.pendingDecision(dag, parent) &&
          ["full", "partial"].includes(String(isPlainObject(parent.metadata.agent_dag_delivery) ? parent.metadata.agent_dag_delivery.status : ""));
    }
    // A terminal DAG whose aggregation is blocked by a lifecycle invariant is
    // a durable incident, not an invitation to retry synthesis on every
    // supervisor tick. Keep the evidence available for inspection and let an
    // explicit recovery action repair the attempt before trying delivery again.
    if (["completed", "failed", "cancelled"].includes(dag.status)) {
      return !hooks.historical && aggregation.status === "not_started" && aggregation.attempt_count === 0;
    }
    if (hooks.historical) {
      const results = new Map(dag.nodes.flatMap((node) => {
        const result = listAgentResults(node.task_id).at(-1);
        return result ? [[node.task_id, result] as const] : [];
      }));
      return !!qualifiedAgentDagFinalResult(dag, results) || agentDagDeliveryAssessment(dag, results).status === "partial";
    }
    if (["ready", "running", "waiting_human"].includes(dag.status)) {
      const owner = getSession(dag.session_id);
      const parentId = owner ? rootSessionFor(owner) : dag.session_id;
      const messages = listSessionMessages(parentId);
      const missingOutcome = dag.nodes.some((node) => {
        if (["queued", "accepted", "running", "skipped"].includes(node.status)) return false;
        const result = listAgentResults(node.task_id).at(-1);
        if (!requiresAgentDagCoordination(node.status)) return false;
        const identity = coordinationIdentity([dag.workspace_id, parentId, dag.dag_id, node.node_id,
          result?.agent_run_id || getAgentTask(dag.workspace_id, node.task_id)?.assigned_agent_run_id || null,
          result?.status === "partial" ? "incomplete" : node.status === "blocked" ? "waiting_human" : node.status]);
        return !messages.some((message) => message.content.coordination_event_id === identity);
      });
      return missingOutcome || pendingAgentDagCoordinationEvents(parentId, dag.dag_id).some((message) => {
      const request = listConversationInbox(dag.workspace_id, parentId).find((entry) =>
        entry.command.content?.includes(String(message.content.coordination_event_id)));
      return !request || request.status === "queued" || messages.some((response) =>
        response.message_id === `dag-coordination-response-${coordinationIdentity([request.request_id])}`);
      });
    }
    if (aggregation.status === "running") return false;
    const latest = aggregation.latest_run_id ? getAgentRun(aggregation.latest_run_id) : null;
    return aggregation.attempt_count < 3 && (!latest?.finished_at || Date.now() - Date.parse(latest.finished_at) >= 30_000);
}

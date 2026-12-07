import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "./app.js";
import type { AgentDagRunnerOptions } from "./agent-dag-host.js";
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
const baseCoordinationBudget = { max_tool_rounds: 4, max_tool_calls: 8, max_runtime_seconds: 60, max_total_tokens: 32_768 };

function coordinationBudgetFor(outcomes: number) {
  const count = Math.max(1, outcomes);
  return { ...baseCoordinationBudget, max_tool_calls: Math.max(8, count * 4 + 4),
    max_tool_rounds: Math.max(4, count * 2 + 2), max_total_tokens: 32_768 * count,
    max_runtime_seconds: 60 * Math.max(1, Math.ceil(count / 2)) };
}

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

function coordinationReservedCost(binding: AgentDagRecord["orchestrator_binding"], coordinationBudget: typeof baseCoordinationBudget): number | undefined {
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
  return ["completed", "waiting_human", "failed", "cancelled", "incomplete"].includes(status);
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

const BLOCKED_REASON_TEXT: Record<string, string> = {
  artifact_authorization: "报告正文已保存，文件生成仍需任务工作区或桌面授权",
  artifact_worker_unavailable: "报告正文已保存，但 Docker Desktop 或 Artifact Worker 镜像尚未就绪，启动后重试即可直接生成文件",
  workspace_authorization: "这一步需要任务工作区写入授权",
  web_evidence_unusable: "调研仍缺少可核验的网页来源；生成文件不会补齐资料核验",
  tool_budget: "已用完这一步的工具调用预算",
  missing_web_tools: "这一步需要联网检索，但没有可用的联网工具",
  provider_unavailable: "模型服务没有响应",
  no_progress: "连续重试没有新的进展",
};

/** The last failed tool call of the blocked attempt, e.g. an unavailable Artifact Worker. */
function lastFailedToolObservation(result: AgentResultRecord | undefined): string | null {
  const evidence = result?.verification.evidence as Record<string, unknown> | undefined;
  const execution = evidence && isPlainObject(evidence.execution) ? evidence.execution : null;
  const actions = execution && Array.isArray(execution.actions) ? execution.actions.filter(isPlainObject) : [];
  const failed = actions.filter((action, index) => {
    if (action.status !== "failed") return false;
    if (!["pdf_create", "document_create", "spreadsheet_create", "presentation_create"].includes(String(action.tool_name)) ||
      !/^(?:desktop_|workspace_write_not_authorized)/u.test(String(action.error_code || ""))) return true;
    const name = isPlainObject(action.arguments) ? action.arguments.output_name : null;
    return !name || !actions.slice(index + 1).some(later => later.status === "succeeded" && later.tool_name === action.tool_name &&
      isPlainObject(later.arguments) && later.arguments.output_name === name);
  }).at(-1);
  if (!failed) return null;
  const body = isPlainObject(failed.result) ? isPlainObject(failed.result.preview) ? failed.result.preview : failed.result : {};
  const detail = typeof body.message === "string" && body.message.trim() ? body.message.trim() : String(failed.error_code || "tool_error");
  return `${String(failed.tool_name)} 调用失败：${boundedCoordinationText(detail, 300)}`;
}

/** One plain sentence saying why a blocked step is waiting; audit detail stays on the result. */
function blockedNodeReason(node: AgentDagNode, result: AgentResultRecord | undefined): string {
  const missing = Array.isArray(node.metadata.completion_missing_artifacts)
    ? node.metadata.completion_missing_artifacts.map(String).filter(Boolean) : [];
  const limitReason = typeof node.metadata.completion_limit_reason === "string" ? node.metadata.completion_limit_reason : "";
  const recoveryReason = typeof node.metadata.recovery_reason === "string" ? node.metadata.recovery_reason : "";
  const parts: string[] = [];
  if (missing.length) parts.push(`缺少交付物 ${boundedCoordinationText(missing.slice(0, 4).join("、"), 300)}`);
  if (BLOCKED_REASON_TEXT[recoveryReason]) parts.push(BLOCKED_REASON_TEXT[recoveryReason]!);
  else if (BLOCKED_REASON_TEXT[limitReason]) parts.push(BLOCKED_REASON_TEXT[limitReason]!);
  else {
    const failedTool = lastFailedToolObservation(result);
    if (failedTool) parts.push(failedTool);
  }
  if (!parts.length) {
    const evidence = result?.verification.evidence as Record<string, unknown> | undefined;
    const issues = evidence && isPlainObject(evidence.completion_contract) && Array.isArray(evidence.completion_contract.issues)
      ? evidence.completion_contract.issues.map(String).filter(Boolean) : [];
    parts.push(issues[0] ? boundedCoordinationText(issues[0], 300) : "仍有未完成的工作");
  }
  return parts.join("；");
}

/**
 * A blocked dependency must not leave the owner with only "Plan approved".
 * This is a status note, not a delivery: it says what is finished, what is
 * waiting and why. Step outputs stay in their own child conversations; pasting
 * truncated copies of every step here buried the one decision the user owes.
 */
export function agentDagBlockedReport(dag: AgentDagRecord): { identity: string; text: string } | null {
  if (dag.status !== "waiting_human" || dag.nodes.some(node => ["running", "accepted"].includes(node.status)) ||
    !dag.nodes.some(node => node.status === "blocked")) return null;
  const outcomes = dag.nodes.map(node => ({ node, result: listAgentResults(node.task_id).at(-1) }));
  const identity = coordinationIdentity([dag.dag_id, outcomes.map(({ node, result }) => [node.node_id, node.status, result?.result_id])]);
  const countable = dag.nodes.filter(node => node.status !== "skipped");
  const completed = countable.filter(node => node.status === "completed").length;
  const blocked = countable.filter(node => node.status === "blocked").length;
  const lines = outcomes.flatMap(({ node, result }) => {
    if (node.status === "skipped") return [];
    if (node.status === "completed") return [`- ${node.name}：已完成。`];
    if (node.status === "queued") return [`- ${node.name}：等待上游结果，尚未执行。`];
    if (node.status === "blocked") return [`- **${node.name}：等待你的决定。** ${blockedNodeReason(node, result).replace(/[。.\s]+$/u, "")}。`];
    return [`- ${node.name}：${node.status === "failed" ? "执行失败" : node.status === "cancelled" ? "已取消" : node.status}。`];
  });
  const text = [
    `当前工作流尚未完成：已完成 ${completed}/${countable.length} 步，有 ${blocked} 步在等待你的决定。`,
    lines.join("\n"),
    "请在等待中的步骤上选择继续、保留现有结果或到此为止；已完成步骤的结果已保存，不会重跑。全部步骤有结论后，我会给出正式汇总。",
  ].join("\n\n");
  return { identity, text };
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
    if (!events.length) {
      // Overlapping outcome sets enqueue more than one coordination request. A
      // later request whose outcomes an earlier decision already acknowledged
      // is a duplicate, not a failed turn: answer with that decision instead of
      // surfacing a conversation error the user is then asked to retry.
      const consumedBy = listSessionMessages(parent.session_id).filter((message) =>
        message.content.agent_dag_id === dag.dag_id && message.content.coordination_state === "acked" &&
        payload.event_ids.includes(String(message.content.coordination_event_id)) &&
        typeof message.content.coordination_response_id === "string")
        .map((message) => String(message.content.coordination_response_id)).at(-1);
      const priorResponse = consumedBy
        ? listSessionMessages(parent.session_id).find((message) => message.message_id === consumedBy)
        : undefined;
      if (priorResponse) return { session: parent, assistantMessage: priorResponse };
      throw new Error("DAG coordination outcomes have already been consumed.");
    }
    const coordinationBudget = coordinationBudgetFor(new Set(events.map(event => event.content.node_id)).size);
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
      "Your reply is posted to the user in the main conversation, so write it for them, in the language of the Objective. Use at most a few short sentences or bullets: what finished, what is still running, and, only if something needs the user, the one decision they owe and the choices they have. Refer to steps by their names. Never include internal identifiers or field names: no DAG, node, task, result, run or Gate ids, no status enums such as waiting_human or verification_status, no error codes and no tool names. If nothing needs the user and nothing needs repair, reply in one sentence.",
      "The envelope already contains current durable status, result summaries and pending gates. Do not poll those facts again. Read one affected result only if needed for a specific repair decision; then finish the decision promptly.",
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
      const reservedCost = coordinationReservedCost(dag.orchestrator_binding, coordinationBudget);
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
      if (reply.evidence.completion_contract?.status !== "satisfied") throw new Error(`Main coordination did not complete its decision contract: ${reply.evidence.completion_contract?.reason || reply.evidence.budget_limit_reason || "unknown"}`);
      if (!input.turnLease || !assertConversationTurnLeaseFence(input.turnLease)) throw new Error("DAG coordination lease was fenced before ACK.");
      const response = runJsonStorageTransaction(() => {
      const latestDag = getAgentDag(workspaceId, dag.dag_id) || dag;
      const visibleText = freshCoordinationText(dag, latestDag, reply.text);
      run.status = "completed";
      run.finished_at = nowIso();
      run.metadata = { ...run.metadata, coordination_snapshot_refreshed: visibleText !== reply.text };
      settleUsage(providerEvidence);
      saveAgentRun(run);
      const response = saveSessionMessage({ message_id: responseId, session_id: parent.session_id, role: "orchestrator",
        kind: "agent_activity", created_at: nowIso(), linked_run_id: null, linked_node_run_id: null,
        content: { text: visibleText, summary: visibleText, agent_dag_id: dag.dag_id, event: "coordinated",
          coordination_request_id: input.turnRequestId, coordination_event_ids: payload.event_ids, agent_dag_state_revision: latestDag.state_revision,
          coordination_input_state_revision: dag.state_revision,
          completion_contract: reply.evidence.completion_contract } });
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

  /**
   * Every reconcile enqueues a request for the outcomes pending at that moment,
   * so requests overlap while an earlier one is still queued or in flight. Two
   * kinds have nothing left to decide and must not hold the strictly ordered
   * Inbox: a request whose outcomes an earlier decision already acknowledged
   * (including one parked as recovery_required for exactly that reason), and a
   * queued request whose open outcomes a later queued request also covers.
   */
  function settleRedundantCoordinationRequests(workspaceId: string, sessionId: string, dagId: string): void {
    const pendingIds = new Set(pendingAgentDagCoordinationEvents(sessionId, dagId)
      .map((message) => String(message.content.coordination_event_id)));
    const requests = listConversationInbox(workspaceId, sessionId).flatMap((entry) => {
      if (!entry.request_id.startsWith("dag-coordination:") || entry.status === "dispatching") return [];
      try {
        const envelope = JSON.parse(entry.command.content!) as { dag_id?: unknown; event_ids?: unknown };
        if (envelope.dag_id !== dagId || !Array.isArray(envelope.event_ids)) return [];
        return [{ entry, open: envelope.event_ids.map(String).filter((id) => pendingIds.has(id)) }];
      } catch { return []; }
    });
    const settled = requests.filter(({ entry, open }, index) => open.length === 0 ||
      entry.status === "queued" && requests.slice(index + 1).some((later) =>
        later.entry.status === "queued" && open.every((id) => later.open.includes(id))));
    if (!settled.length) return;
    for (const { entry } of settled) settleConversationInbox(entry, "completed");
    const session = getSession(sessionId);
    const recovery = session?.metadata?.agent_dag_coordination_recovery;
    if (session && isPlainObject(recovery) && recovery.dag_id === dagId &&
        settled.some(({ entry }) => entry.request_id === recovery.request_id)) {
      const { agent_dag_coordination_recovery: _recovery, ...metadata } = session.metadata;
      session.metadata = { ...metadata,
        ...(metadata.pending_decision === "Review the interrupted Main coordination before replaying lifecycle controls." ? { pending_decision: null } : {}) };
      saveSessionFromAsyncProjection(session, "agent_dag_coordination_recovery_settled");
    }
    hooks.invalidateSessionWorkspace(sessionId);
  }

  async function reconcileAgentDagCoordination(workspaceId: string, dagId: string): Promise<void> {
    const dag = getAgentDag(workspaceId, dagId);
    if (!dag || !agentDagCoordinationStable(dag)) return;
    const owner = getSession(dag.session_id);
    const parent = owner ? getSession(rootSessionFor(owner)) : null;
    if (!parent || parent.archived || owner?.archived) return;
    const partial = agentDagBlockedReport(dag);
    if (partial) {
      const messageId = `dag-blocked-report-${partial.identity}`;
      if (!listSessionMessages(parent.session_id).some(message => message.message_id === messageId)) {
        const message = saveSessionMessage({ message_id: messageId, session_id: parent.session_id, role: "orchestrator", kind: "text",
          created_at: nowIso(), linked_run_id: null, linked_node_run_id: null,
          content: { text: partial.text, agent_dag_id: dag.dag_id, agent_dag_partial_report: true,
            completion_contract: { status: "incomplete", reason: "Required upstream evidence is still missing.", successful_action_ids: [], failed_action_ids: [], auto_resume_eligible: false } } });
        hooks.publishDurableSessionMessage(message);
        hooks.invalidateSessionWorkspace(parent.session_id);
      }
    }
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
    settleRedundantCoordinationRequests(workspaceId, parent.session_id, dagId);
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
    // The terminal delivery consumes success notifications. Running a separate
    // coordination model here would summarize the same completed work twice.
    if (["completed", "failed", "cancelled"].includes(dag.status) &&
        events.every(event => event.content.event === "completed")) return;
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
    let context: ReturnType<typeof revalidateInboxContext> | null = null;
    try {
      if (isPlainObject(rawContext)) context = revalidateInboxContext(rawContext as unknown as Parameters<typeof runWithRequestContext>[0], parent.session_id);
    } catch { /* Revoked authority requires a fresh human turn, not repeated background failures. */ }
    if (!context) {
      const recovery = parent.metadata?.agent_dag_coordination_recovery;
      if (!isPlainObject(recovery) || recovery.dag_id !== dagId || recovery.code !== "coordination_context_missing") {
        parent.metadata = { ...parent.metadata,
          agent_dag_coordination_recovery: { dag_id: dagId, code: "coordination_context_missing",
            reason: "Send a message in this conversation to reconnect background task updates." } };
        saveSessionFromAsyncProjection(parent, "agent_dag_coordination_context_missing");
        appendConversationEvent({ workspaceId, sessionId: parent.session_id, type: "agent_dag.coordination.blocked",
          idempotencyKey: `dag-coordination-context-missing:${dagId}`,
          payload: { dag_id: dagId, code: "coordination_context_missing" } });
        hooks.invalidateSessionWorkspace(parent.session_id);
      }
      return;
    }
    const entry = enqueueAgentDagCoordination({ dag, sessionId: parent.session_id, events, context,
      facts: { dag_status: dag.status, state_revision: dag.state_revision,
        nodes: dag.nodes.map((node) => ({ node_id: node.node_id, task_id: node.task_id,
          name: boundedCoordinationText(node.name, 256), status: node.status,
          result: coordinationResultProjection(node, results.get(node.task_id)) })),
        gates: listAgentDagGates(workspaceId, dagId).filter((gate) => gate.status === "pending").map((gate) =>
          ({ gate_id: gate.gate_id, task_id: gate.task_id, category: gate.category })) } });
    // The request just enqueued covers every pending outcome; older queued
    // requests for a subset would only repeat the same decision.
    settleRedundantCoordinationRequests(workspaceId, parent.session_id, dagId);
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

  const onNodeActivity: NonNullable<AgentDagRunnerOptions["onNodeActivity"]> = async (event) => {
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

  return { consumeAgentDagCoordination, reconcileAgentDagCoordination, settleRedundantCoordinationRequests, wakeAgentDagCoordination, onNodeActivity,
    waitForIdle: async (scope?: { workspaceId: string; dagId: string }) => {
      if (scope) {
        const key = `${scope.workspaceId}:${scope.dagId}`;
        while (coordinationWakeups.has(key)) await Promise.allSettled([coordinationWakeups.get(key)!]);
        return;
      }
      while (coordinationWakeups.size) await Promise.allSettled([...coordinationWakeups.values()]);
    } };
}
/** Provider latency must not publish an obsolete node-status snapshot. */
export function freshCoordinationText(initial: AgentDagRecord, current: AgentDagRecord, text: string): string {
  if (initial.nodes.length === current.nodes.length && initial.nodes.every(node =>
    current.nodes.some(latest => latest.node_id === node.node_id && latest.status === node.status))) return text;
  const completed = current.nodes.filter(node => node.status === "completed").length;
  const active = current.nodes.filter(node => ["running", "accepted"].includes(node.status)).map(node => node.name).join("、");
  const attention = current.nodes.filter(node => ["blocked", "failed"].includes(node.status)).map(node => node.name).join("、");
  return /\p{Script=Han}/u.test(current.objective)
    ? `进度已更新：已完成 ${completed}/${current.nodes.length} 步。${active ? `正在处理：${active}。` : ""}${attention ? `需要处理：${attention}，请查看步骤中的具体原因。` : ""}${completed === current.nodes.length ? "正在整理最终交付。" : "其余步骤将按依赖继续执行。"}`
    : `Progress updated: ${completed}/${current.nodes.length} steps completed.${active ? ` Working: ${active}.` : ""}${attention ? ` Needs attention: ${attention}; inspect the step for details.` : ""}${completed === current.nodes.length ? " Final delivery is being prepared." : " Remaining steps follow their dependencies."}`;
}

export function needsAgentDagReconciliation(dag: AgentDagRecord, hooks: {
  historical: boolean;
  aggregation: (workspaceId: string, dag: AgentDagRecord) => { status: string; latest_run_id: string | null; attempt_count: number };
  pendingDecision: (dag: AgentDagRecord, parent: import("./types.js").SessionRecord) => string | null;
}): boolean {
    if (!agentDagCoordinationStable(dag)) return false;
    const owner = getSession(dag.session_id);
    const recovery = owner?.metadata?.agent_dag_coordination_recovery;
    const recoveryPending = isPlainObject(recovery) && recovery.dag_id === dag.dag_id;
    if (owner && owner.metadata?.latest_agent_dag_id !== dag.dag_id &&
      ["completed", "failed", "cancelled"].includes(dag.status)) return false;
    if (owner?.metadata?.latest_agent_dag_id === dag.dag_id &&
      owner.metadata.latest_agent_dag_aggregation_state_revision === dag.state_revision &&
      owner.metadata.latest_agent_dag_aggregation_dag_status === dag.status &&
      owner.status === "completed" && owner.metadata.agent_dag_delivery !== undefined &&
      !recoveryPending &&
      pendingAgentDagCoordinationEvents(dag.session_id, dag.dag_id).length === 0) return false;
    const aggregation = hooks.aggregation(dag.workspace_id, dag);
    if (aggregation.status === "completed") {
      const parent = getSession(dag.session_id);
      if (!parent || parent.metadata?.latest_agent_dag_id !== dag.dag_id) return false;
      return parent?.metadata?.latest_agent_dag_aggregation_state_revision !== dag.state_revision ||
        recoveryPending ||
        parent?.metadata?.agent_dag_delivery === undefined || pendingAgentDagCoordinationEvents(dag.session_id, dag.dag_id).length > 0 ||
        parent?.status === "running" || parent?.status === "waiting_human" && !hooks.pendingDecision(dag, parent) &&
          ["full", "partial"].includes(String(isPlainObject(parent.metadata.agent_dag_delivery) ? parent.metadata.agent_dag_delivery.status : ""));
    }
    // A terminal DAG whose aggregation is blocked by a lifecycle invariant is
    // a durable incident, not an invitation to retry synthesis on every
    // supervisor tick. Keep the evidence available for inspection and let an
    // explicit recovery action repair the attempt before trying delivery again.
    if (["completed", "failed", "cancelled"].includes(dag.status)) {
      if (aggregation.status !== "not_started") return false;
      if (aggregation.attempt_count === 0) return !hooks.historical;
      if (dag.status !== "completed") return false;
      // A previous terminal outcome may already have been summarized. An
      // accepted final result for the current outcome can now be published directly.
      const results = new Map(dag.nodes.flatMap((node) => {
        const result = listAgentResults(node.task_id).at(-1);
        return result ? [[node.task_id, result] as const] : [];
      }));
      return !!qualifiedAgentDagFinalResult(dag, results);
    }
    if (hooks.historical) return false;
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

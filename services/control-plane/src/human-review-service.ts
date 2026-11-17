import { createHash } from "node:crypto";
import type { RequestAuthContext } from "@my-mate/shared-types/identity";
import { createConversationAction, getConversationAction, listConversationActions, saveConversationAction } from "./conversation-action-store.js";
import { getAgentDag, getAgentDagGate, listAgentDagGates, listAgentDags, listAgentResults, resolveAgentDagGate } from "./agent-orchestration-store.js";
import { getAgentRun, saveAgentRun } from "./agent-runtime-store.js";
import { acquireConversationTurnLease, assertConversationTurnLeaseFence, releaseConversationTurnLease, renewConversationTurnLease } from "./conversation-turn-lease-store.js";
import { createSessionMessage, listSessionMessages } from "./session-message-store.js";
import { getSession } from "./session-store.js";
import { revalidateInboxContext } from "./conversation-inbox-store.js";
import { runWithRequestContext } from "./request-security.js";
import { streamProviderConversationReply } from "./conversation-provider.js";
import { executeConversationTool } from "./conversation-tools.js";
import { HUMAN_DISCUSSION_TOOLS } from "./human-input.js";
import { scheduleHumanLoop } from "./human-loop-outbox.js";
import type { AgentDagGateRecord, AgentDagNode, AgentDagRecord, AgentDagReworkConfig, ConversationActionRecord } from "./types.js";

function reviewError(code: string, message: string): Error { return Object.assign(new Error(message), { code }); }

export function humanReviewScope(dag: AgentDagRecord, gate: AgentDagGateRecord): { targets: string[]; returnNodeId: string | null; maxRounds: number } {
  const node = dag.nodes.find(candidate => candidate.node_id === gate.node_id);
  if (node?.kind !== "human_gate" || !node.rework || gate.category) throw reviewError("human_review_not_business", "This request is not a workflow business review. Technical authorization remains separate.");
  const returnNode = dag.nodes.find(candidate => candidate.node_id === node.rework!.return_to_node_id);
  const policy = node.rework.allowed_target_node_ids.length ? node.rework : returnNode?.rework;
  return { targets: policy?.allowed_target_node_ids || [], returnNodeId: policy?.return_to_node_id || returnNode?.node_id || null,
    maxRounds: Math.min(node.rework.max_rounds, policy?.max_rounds ?? node.rework.max_rounds) };
}

function baseline(dag: AgentDagRecord, gate: AgentDagGateRecord): string {
  const scope = humanReviewScope(dag, gate);
  return createHash("sha256").update(JSON.stringify({ gate: gate.gate_id, route: dag.orchestrator_binding,
    nodes: dag.nodes.filter(node => scope.targets.includes(node.node_id) || node.node_id === scope.returnNodeId)
      .map(node => [node.node_id, node.status, node.metadata.completed_result_id, node.metadata.execution_generation]) })).digest("hex");
}

function reviewJobs(sessionId: string, gateId: string): ConversationActionRecord[] {
  return listConversationActions(sessionId).filter(action => action.human_review_job?.gate_id === gateId);
}

export function publicHumanReview(dag: AgentDagRecord, gate: AgentDagGateRecord): Record<string, unknown> {
  const jobs = reviewJobs(dag.session_id, gate.gate_id);
  const latest = jobs.at(-1)?.human_review_job;
  return { request_id: gate.gate_id, session_id: dag.session_id, dag_id: dag.dag_id, source: "workflow_review",
    explicit_rejection: jobs.at(-1)?.arguments.explicit_rejection === true,
    question: gate.prompt, revision: jobs.length, state: gate.status === "pending" ? latest?.intent === "defer" ? "deferred" : latest?.state || "waiting" : "applied",
    messages: jobs.flatMap(action => [{ role: "user", text: String(action.arguments.text || ""), intent: action.human_review_job!.intent },
      ...(action.human_review_job?.reply ? [{ role: "assistant", text: action.human_review_job.reply }] : [])]),
    error: latest?.error || null, summary: latest?.decision?.summary || null };
}

export function enqueueHumanReview(dag: AgentDagRecord, gate: AgentDagGateRecord, input: {
  intent: "discuss" | "continue" | "defer"; text: string; expected_revision: number; idempotency_key: string;
}, context: RequestAuthContext): ConversationActionRecord {
  const jobs = reviewJobs(dag.session_id, gate.gate_id);
  const duplicate = jobs.find(action => action.idempotency_key === input.idempotency_key);
  if (duplicate) {
    if (duplicate.arguments.text !== input.text || duplicate.human_review_job?.intent !== input.intent) throw reviewError("human_input_conflict", "Reply key conflicts with a previous submission.");
    return duplicate;
  }
  if (gate.status !== "pending" || ["cancelled", "completed", "failed"].includes(dag.status)) throw reviewError("human_input_stale", "This review is no longer pending in an active workflow.");
  if (jobs.length !== input.expected_revision || ["queued", "running"].includes(jobs.at(-1)?.human_review_job?.state || "")) throw reviewError("human_input_conflict", "The discussion changed or another answer is being processed. Refresh first.");
  if ((input.intent !== "defer" && !input.text.trim()) || input.text.length > 32000 || !input.idempotency_key.trim() || input.idempotency_key.length > 200) throw reviewError("human_input_invalid", "Supply a bounded instruction and a unique reply key.");
  const digest = baseline(dag, gate);
  const action = createConversationAction({ workspaceId: dag.workspace_id, sessionId: dag.session_id,
    toolCallId: `human-review:${input.idempotency_key}`, toolName: "human_review_consultation", arguments: { text: input.text },
    idempotencyKey: input.idempotency_key, riskLevel: "T0" });
  action.status = "waiting_input";
  action.human_review_job = { gate_id: gate.gate_id, intent: input.intent, state: input.intent === "defer" ? "waiting" : "queued", baseline: digest,
    expected_revision: input.expected_revision, context };
  if (input.intent !== "defer") scheduleHumanLoop(dag.workspace_id, dag.session_id);
  return saveConversationAction(action);
}

export function humanReviewReworkPolicy(dag: AgentDagRecord, node: AgentDagNode): AgentDagReworkConfig | null {
  if (node.kind !== "human_gate" || typeof node.metadata.gate_id !== "string") return null;
  const gate = getAgentDagGate(dag.workspace_id, node.metadata.gate_id);
  const actionId = gate?.response?.human_review_action_id;
  if (!gate || gate.status !== "rejected" || typeof actionId !== "string") return null;
  const action = getConversationAction(dag.session_id, actionId);
  if (action?.human_review_job?.gate_id !== gate.gate_id || action.human_review_job.intent !== "continue" || action.human_review_job.decision?.decision !== "revise") return null;
  const scope = humanReviewScope(dag, gate);
  const targets = action.human_review_job.decision.target_node_ids;
  if (!scope.returnNodeId || !Array.isArray(targets) || !targets.length || targets.some(target => !scope.targets.includes(String(target)))) return null;
  return { when: { path: "decision", operator: "equals", value: "rejected" }, allowed_target_node_ids: scope.targets,
    target_node_ids_path: "target_node_ids", return_to_node_id: scope.returnNodeId, max_rounds: scope.maxRounds };
}

export function enqueueRejectedHumanReview(dag: AgentDagRecord, gate: AgentDagGateRecord, feedback: string, context: RequestAuthContext): ConversationActionRecord | null {
  if (gate.category || !dag.nodes.some(node => node.node_id === gate.node_id && node.kind === "human_gate" && node.rework)) return null;
  const text = feedback.trim() || "人工拒绝了当前成果，但尚未说明具体修改内容。请先询问需要调整的地方，不要批准或重新执行已有任务。";
  const key = `human-reject:${gate.gate_id}:${createHash("sha256").update(text).digest("hex")}`;
  const duplicate = reviewJobs(dag.session_id, gate.gate_id).find(action => action.idempotency_key === key);
  if (duplicate) return duplicate;
  const lease = acquireConversationTurnLease({ workspaceId: dag.workspace_id, sessionId: dag.session_id, requestId: key });
  if (!lease) throw reviewError("human_input_busy", "This Agent is processing another turn. Your feedback has not been submitted; try again shortly.");
  try {
    const action = enqueueHumanReview(dag, gate, { intent: feedback.trim() ? "continue" : "discuss", text,
      expected_revision: reviewJobs(dag.session_id, gate.gate_id).length, idempotency_key: key }, context);
    action.arguments = { ...action.arguments, explicit_rejection: true };
    return saveConversationAction(action);
  } finally { releaseConversationTurnLease(lease); }
}

export async function processHumanReview(action: ConversationActionRecord, options: {
  fetchImpl?: typeof fetch; runDag: (input: { workspaceId: string; dagId: string }) => Promise<unknown>;
}): Promise<void> {
  const job = action.human_review_job;
  if (!job || job.state === "failed" || (job.state === "applied" && job.resume_dispatched)) return;
  const session = getSession(action.session_id);
  const gate = getAgentDagGate(action.workspace_id, job.gate_id);
  const dag = gate ? getAgentDag(action.workspace_id, gate.dag_id) : null;
  if (!session || !gate || !dag || ["cancelled", "failed"].includes(dag.status) ||
    (gate.status !== "pending" && gate.response?.human_review_action_id !== action.action_id)) {
    job.state = "failed"; job.error = "This review was superseded or the workflow stopped."; saveConversationAction(action); return;
  }
  const lease = acquireConversationTurnLease({ workspaceId: dag.workspace_id, sessionId: session.session_id, requestId: action.action_id });
  if (!lease) return;
  const controller = new AbortController();
  const heartbeat = setInterval(() => { if (!renewConversationTurnLease(lease)) controller.abort(new Error("Human discussion lease was superseded.")); }, 10_000);
  heartbeat.unref();
  try {
    if (JSON.stringify(getConversationAction(action.session_id, action.action_id)?.human_review_job) !== JSON.stringify(job)) return;
    await runWithRequestContext(revalidateInboxContext(job.context, session.session_id), async () => {
      if (gate.response?.human_review_action_id === action.action_id) {
        job.state = "applied";
        const currentGateId = dag.nodes.find(node => node.node_id === gate.node_id)?.metadata.gate_id;
        const currentGate = typeof currentGateId === "string" ? getAgentDagGate(dag.workspace_id, currentGateId) : null;
        if (dag.status === "completed" || currentGate && currentGate.gate_id !== gate.gate_id &&
          currentGate.dag_id === dag.dag_id && currentGate.node_id === gate.node_id && currentGate.status === "pending") job.resume_dispatched = true;
        saveConversationAction(action);
        return;
      }
      if (job.baseline !== baseline(dag, gate)) throw reviewError("human_review_baseline_changed", "Relevant results changed. Refresh and discuss the new version before applying a decision.");
      if (session.metadata.conversation_provider_connection_id !== dag.orchestrator_binding.provider_connection_id || session.metadata.conversation_model !== dag.orchestrator_binding.model) throw reviewError("human_review_route_changed", "The main Agent route changed; restore the workflow's frozen route before continuing.");
      const scope = humanReviewScope(dag, gate);
      if (job.state === "running" && !job.decision) {
        const recorded = listConversationActions(session.session_id).filter(item => item.turn_request_id === action.action_id && item.tool_name === "human_review_decide" && item.status === "succeeded").at(-1);
        if (!recorded?.result) throw reviewError("human_review_interrupted", "The discussion was interrupted before a decision receipt was saved. Results are retained; submit new guidance to retry explicitly.");
        job.decision = recorded.result; job.reply = String(recorded.result.summary); job.state = "waiting"; saveConversationAction(action);
      }
      if (!job.decision && job.state === "queued") {
        job.state = "running";
        saveConversationAction(action);
        const userMessage = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text",
          content: { text: action.arguments.text, human_review_request_id: gate.gate_id, human_review_intent: job.intent } });
        const startActions = new Set(listConversationActions(session.session_id).map(item => item.action_id));
        const prior = reviewJobs(session.session_id, gate.gate_id).filter(item => item.action_id !== action.action_id).map(item => ({ feedback: item.arguments.text, suggestion: item.human_review_job?.reply }));
        const reply = await streamProviderConversationReply({ session, messages: [userMessage], fetchImpl: options.fetchImpl,
          signal: controller.signal,
          turnRequestId: action.action_id, allowedToolNames: [...HUMAN_DISCUSSION_TOOLS].filter(name => name !== "request_human_input"),
          requiredToolName: "human_review_decide", memoryRecall: false, resumeHumanInput: false,
          ...(dag.policy.max_total_tokens != null ? { executionBudget: {
            monotonicDeadlineNs: process.hrtime.bigint() + BigInt(Math.max(1, dag.policy.max_runtime_seconds - dag.budget_usage.runtime_seconds)) * 1_000_000_000n,
            remainingTotalTokens: Math.max(0, dag.policy.max_total_tokens - dag.budget_usage.tokens),
          } } : {}),
          responseContract: `You are the existing Main Agent collaborating with a human about a workflow review. Record your current suggestion using human_review_decide, then explain it briefly in the user's language. Do not output JSON. User intent: ${job.intent}.${action.arguments.explicit_rejection === true ? " The human explicitly pressed Reject. Choose revise or clarify, NEVER approve. Select the requested workers directly; do not rerun Review merely to allocate work." : ""} Discussion NEVER applies changes. A continue instruction executes only if clear: choose the smallest affected set of permitted nodes, preserve independent results, then return through the existing Review and Human Gate. Never approve against a request for revision. If targets cannot be selected safely, choose clarify and ask one necessary question. Do not change the graph or model routes.\nWorkflow review: ${gate.prompt}\nExisting permitted nodes and current result references: ${JSON.stringify(dag.nodes.filter(node => scope.targets.includes(node.node_id) || node.node_id === scope.returnNodeId).map(node => ({ node_id: node.node_id, name: node.name, objective: node.objective, result_id: node.metadata.completed_result_id,
            artifact_refs: listAgentResults(node.task_id).at(-1)?.artifact_refs })))}\nEarlier discussion: ${JSON.stringify(prior)}`,
          toolExecutor: input => executeConversationTool({ ...input, humanDiscussion: true, humanReviewContext: { allowed_target_node_ids: scope.targets } }),
          onDelta: () => {},
        });
        const decision = listConversationActions(session.session_id).filter(item => !startActions.has(item.action_id) && item.tool_name === "human_review_decide" && item.status === "succeeded").at(-1)?.result;
        if (!assertConversationTurnLeaseFence(lease)) throw reviewError("human_review_lease_fenced", "The original discussion no longer owns this conversation.");
        job.reply = reply.text;
        job.decision = decision || undefined;
        job.state = "waiting";
        action.result = { ok: true, provider_evidence: reply.evidence };
        saveConversationAction(action);
        createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: {
          text: reply.text, provider_evidence: reply.evidence, human_review_request_id: gate.gate_id,
        } });
        const run = reply.evidence.provider_attempt_id ? getAgentRun(reply.evidence.provider_attempt_id) : null;
        if (run) {
          const usage = reply.evidence.usage;
          run.workflow_run_id = dag.dag_id;
          run.node_run_id = gate.node_id;
          run.metadata = { ...run.metadata, execution_purpose: "coordination", orchestration_phase: "coordinate", human_review_action_id: action.action_id,
            usage_summary: { source: "provider_evidence_fallback", input_tokens: usage.input_tokens ?? 0,
              reported_input_tokens: usage.input_tokens_reported ?? 0, estimated_input_tokens: usage.input_tokens_estimated ?? 0,
              output_tokens: usage.output_tokens ?? 0, total_tokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
              cache_read_tokens: usage.cache_read_tokens ?? null, cache_write_tokens: usage.cache_write_tokens ?? null,
              reasoning_tokens: usage.reasoning_tokens ?? null, input_token_accounting: usage.input_token_accounting || "unavailable",
              tool_rounds: reply.evidence.tool_rounds, estimated_cost_usd: null, cost_status: "unavailable" } };
          saveAgentRun(run);
        }
      }
      const decision = job.decision;
      if (!decision) throw reviewError("human_review_no_decision", "The Agent's reply was saved without an executable decision. Clarify your guidance before continuing; no work was dispatched.");
      if (action.arguments.explicit_rejection === true && decision.decision === "approve") throw reviewError("human_review_rejection_conflict", "The human rejected this result. No approval was applied; supply revision guidance instead.");
      if (job.intent !== "continue" || !decision || decision.decision === "clarify") return;
      const currentDag = getAgentDag(dag.workspace_id, dag.dag_id)!;
      if (baseline(currentDag, gate) !== job.baseline) throw reviewError("human_review_baseline_changed", "Relevant results changed while discussing. The decision was saved but not applied.");
      resolveAgentDagGate({ workspaceId: dag.workspace_id, gateId: gate.gate_id, approved: decision.decision === "approve",
        response: { decision: decision.decision === "approve" ? "approved" : "rejected", feedback: String(action.arguments.text),
          target_node_ids: decision.target_node_ids, agent_feedback: decision.feedback, human_review_action_id: action.action_id }, resolvedBy: job.context.principal.principal_id });
      job.state = "applied";
      action.status = "succeeded";
      saveConversationAction(action);
    });
  } catch (error) {
    if (!assertConversationTurnLeaseFence(lease)) return;
    job.state = "failed"; job.error = error instanceof Error ? error.message : String(error);
    action.status = "failed";
    saveConversationAction(action);
  } finally { clearInterval(heartbeat); releaseConversationTurnLease(lease); }
  if (action.human_review_job?.state === "applied" && job.intent === "continue" && !job.resume_dispatched) {
    await runWithRequestContext(revalidateInboxContext(job.context, session.session_id),
      () => options.runDag({ workspaceId: dag.workspace_id, dagId: dag.dag_id }));
    job.resume_dispatched = true;
    saveConversationAction(action);
  }
}

export function pendingHumanReviews(workspaceId: string, sessionId?: string, dags = listAgentDags(workspaceId, sessionId)): Array<{ dag: AgentDagRecord; gate: AgentDagGateRecord }> {
  return dags.flatMap(dag => listAgentDagGates(workspaceId, dag.dag_id)
    .filter(gate => gate.status === "pending" && dag.nodes.some(node => node.node_id === gate.node_id && node.kind === "human_gate" && node.rework) && !gate.category)
    .map(gate => ({ dag, gate })));
}

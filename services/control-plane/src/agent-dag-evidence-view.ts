import { getLatestAgentDagEvent, listAgentDagEvents } from "./agent-dag-event-store.js";
import { materializeAgentDagEvidence, notCapturedAgentDagEvidence } from "./agent-dag-evidence-store.js";
import { getAgentDag, getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import { listAgentRunEvents } from "./agent-run-event-store.js";
import { listAgentRuns } from "./agent-runtime-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { stripMessageReasoningContent, listSessionMessages } from "./session-message-store.js";
import { publicAgentRunEvent } from "./routes/agent-run-query-routes.js";
import type {
  AgentArtifactReference,
  AgentDagEvidenceValue,
  AgentDagEventRecord,
  AgentDagRouteDecision,
  NodeExecutionEvidenceView,
} from "./types.js";

function evidenceValue(value: unknown): AgentDagEvidenceValue | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Partial<AgentDagEvidenceValue>;
  if (!["captured", "externalized", "not_captured", "corrupt"].includes(String(row.capture_status))) return null;
  return row as AgentDagEvidenceValue;
}

function eventEvidence(event: AgentDagEventRecord | undefined): AgentDagEvidenceValue {
  if (!event || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return notCapturedAgentDagEvidence();
  return evidenceValue((event.payload as Record<string, unknown>).evidence) || notCapturedAgentDagEvidence();
}

function eventGeneration(event: AgentDagEventRecord): number {
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return 0;
  const generation = Number((event.payload as Record<string, unknown>).execution_generation || 0);
  return Number.isInteger(generation) && generation > 0 ? generation : 0;
}

export function getNodeExecutionEvidenceView(input: {
  workspaceId: string;
  dagId: string;
  nodeId: string;
}): NodeExecutionEvidenceView | null {
  const dag = getAgentDag(input.workspaceId, input.dagId);
  const node = dag?.nodes.find((candidate) => candidate.node_id === input.nodeId) || null;
  if (!dag || !node) return null;
  const task = getAgentTask(input.workspaceId, node.task_id);
  if (!task) return null;
  const orchestrationEvents = listAgentDagEvents({ workspaceId: input.workspaceId, dagId: input.dagId, limit: 1_000 })
    .filter((event) => event.node_id === input.nodeId || ["run.completed", "run.failed", "run.cancelled"].includes(event.type));
  const inputEvent = getLatestAgentDagEvent({ workspaceId: input.workspaceId, dagId: input.dagId, nodeId: input.nodeId, type: "node.input.captured" }) || undefined;
  const outputEvent = getLatestAgentDagEvent({ workspaceId: input.workspaceId, dagId: input.dagId, nodeId: input.nodeId, type: "node.output.captured" }) || undefined;
  const attempts = listAgentRuns(input.workspaceId)
    .filter((run) => run.workflow_run_id === input.dagId && run.node_run_id === input.nodeId)
    .sort((left, right) => left.attempt - right.attempt);
  const currentAttempt = attempts.at(-1) || null;
  const agentEvents = attempts
    .flatMap((attempt) => listAgentRunEvents({ workspaceId: input.workspaceId, agentRunId: attempt.agent_run_id, limit: 1_000 }))
    .map(publicAgentRunEvent);
  const results = listAgentResults(task.task_id);
  const artifacts = new Map<string, AgentArtifactReference>();
  for (const result of results) for (const artifact of result.artifact_refs) artifacts.set(artifact.artifact_id, artifact);
  const childSessionId = currentAttempt?.session_id || null;
  const actions = childSessionId ? listConversationActions(childSessionId) : [];
  const messages = childSessionId ? listSessionMessages(childSessionId).map(stripMessageReasoningContent) : [];
  const evidenceEvents = orchestrationEvents.filter((event) => event.type === "node.input.captured" || event.type === "node.output.captured");
  const generations = [...new Set(evidenceEvents.map(eventGeneration).filter((generation) => generation > 0))].sort((left, right) => left - right);
  const attemptEvidence = generations.map((executionGeneration, index) => {
    const attempt = attempts.find((candidate) => candidate.attempt === executionGeneration) || attempts[index] || null;
    const generationEvents = orchestrationEvents.filter((event) => eventGeneration(event) === executionGeneration);
    const generationInput = generationEvents.find((event) => event.type === "node.input.captured");
    const generationOutput = generationEvents.find((event) => event.type === "node.output.captured");
    const started = generationEvents.find((event) => event.type === "node.started");
    return {
      attempt: attempt?.attempt || executionGeneration,
      execution_generation: executionGeneration,
      agent_run_id: attempt?.agent_run_id || null,
      orchestration_event_id: started?.event_id || null,
      input: materializeAgentDagEvidence({ workspaceId: input.workspaceId, dagId: input.dagId, value: eventEvidence(generationInput) }),
      output: materializeAgentDagEvidence({ workspaceId: input.workspaceId, dagId: input.dagId, value: eventEvidence(generationOutput) }),
    };
  });
  return {
    dag_id: dag.dag_id,
    node_id: node.node_id,
    node_name: node.name,
    node_kind: node.kind,
    node_status: node.status,
    task_id: task.task_id,
    agent_run_id: currentAttempt?.agent_run_id || null,
    child_session_id: childSessionId,
    binding_snapshot: task.binding_snapshot,
    input: materializeAgentDagEvidence({ workspaceId: input.workspaceId, dagId: input.dagId, value: eventEvidence(inputEvent) }),
    output: materializeAgentDagEvidence({ workspaceId: input.workspaceId, dagId: input.dagId, value: eventEvidence(outputEvent) }),
    attempt_evidence: attemptEvidence,
    contracts: {
      input: task.context.input_contract && typeof task.context.input_contract === "object" && !Array.isArray(task.context.input_contract) ? task.context.input_contract as Record<string, unknown> : {},
      output: task.expected_output,
    },
    attempts,
    route_events: orchestrationEvents.filter((event): event is AgentDagEventRecord<AgentDagRouteDecision> => event.type === "route.evaluated"),
    orchestration_events: orchestrationEvents,
    agent_events: agentEvents,
    artifacts: [...artifacts.values()],
    execution: {
      action_count: actions.length,
      actions: actions.map((action) => ({
        action_id: action.action_id,
        tool_name: action.tool_name,
        status: action.status,
        risk_level: action.risk_level,
        error_code: action.error_code,
        completed_at: action.completed_at,
      })),
      conversation_message_count: messages.length,
      conversation_messages: messages.map((message) => ({
        message_id: message.message_id,
        role: message.role,
        kind: message.kind,
        created_at: message.created_at,
      })),
    },
    context: {
      memory_policy: task.binding_snapshot.memory_policy,
      context_policy: task.binding_snapshot.context_policy,
      memory_context_capture: "not_captured",
      task_context_keys: Object.keys(task.context).sort(),
    },
  };
}

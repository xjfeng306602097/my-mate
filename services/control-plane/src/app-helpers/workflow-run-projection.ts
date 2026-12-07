

import { revalidateInboxContext } from "../conversation-inbox-store.js";

import { listRuntimeWorkspaceChangeSets, listRuntimeWorkspaceChangeSetsForSession } from "../runtime/workspace-change-set.js";

import { agentDagAggregationProjection } from "../agent-dag-delivery.js";

import { getConfirmedProposalForAgentDag, listSessionDagProposals } from "../dag-proposal-store.js";

import { findLatestSessionMessagesByKey } from "../session-message-store.js";

import { collectWorkflowDags, collectWorkflowDagsByRoot, projectWorkflowRunSummary } from "../workflow-run-projection.js";

import { getRequestAuthContext } from "../request-security.js";

import { getSession, saveSession } from "../session-store.js";

import { listWorkflowAgentRuns } from "../agent-runtime-store.js";

import { getAgentDag, getAgentDagRetryPlan, listAgentDagGates, listAgentDags, listAgentResults } from "../agent-orchestration-store.js";

import type { AgentDagRecord, AgentDagGateRecord, AgentResultRecord, AgentRunRecord, DagProposalRecord, SessionRecord, SessionMessageRecord, WorkflowRunSummary } from "../types.js";
import { isPlainObject } from "../utils.js";

import { getSessionMetadataObject } from "./session-state.js";

export function captureAgentDagCoordinationContext(session: SessionRecord): void {
  const context = getRequestAuthContext();
  if (!context) return;
  // Capturing is opportunistic: it stores a member's authority for later DAG
  // coordination. A turn running under a service identity (checkpoint
  // recovery after a human reply, startup recovery) has no such authority to
  // store, and that must not abort the turn itself (session t6auof).
  let authorized: ReturnType<typeof revalidateInboxContext>;
  try { authorized = revalidateInboxContext(context, session.session_id); } catch { return; }
  session.metadata = { ...getSessionMetadataObject(session), agent_dag_coordination_context: structuredClone(authorized) };
  const recovery = session.metadata.agent_dag_coordination_recovery;
  if (isPlainObject(recovery) && recovery.code === "coordination_context_missing") delete session.metadata.agent_dag_coordination_recovery;
  saveSession(session);
}

export function workflowRunFacts(
  rootDag: AgentDagRecord,
  sessionDags = listAgentDags(rootDag.workspace_id, rootDag.session_id),
  allSessionChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSets>,
  prefetched: {
    dags?: AgentDagRecord[];
    agentRunsByDagId?: ReadonlyMap<string, AgentRunRecord[]>;
    gatesByDagId?: ReadonlyMap<string, AgentDagGateRecord[]>;
    resultsByTaskId?: ReadonlyMap<string, AgentResultRecord[]>;
    aggregationSummary?: SessionMessageRecord | null;
    confirmedProposal?: DagProposalRecord | null;
  } = {},
) {
  const dags = prefetched.dags || collectWorkflowDags(rootDag, sessionDags);
  const dagIds = new Set(dags.map((dag) => dag.dag_id));
  const agentRuns = dags.flatMap((dag) =>
    prefetched.agentRunsByDagId?.get(dag.dag_id) || listWorkflowAgentRuns(rootDag.workspace_id, dag.dag_id)
  );
  const runIds = new Set(agentRuns.map((run) => run.agent_run_id));
  const nodeIds = new Set(dags.flatMap((dag) => dag.nodes.map((node) => node.node_id)));
  const gates = dags.flatMap((dag) =>
    prefetched.gatesByDagId?.get(dag.dag_id) || listAgentDagGates(rootDag.workspace_id, dag.dag_id)
  );
  const results = dags.flatMap((dag) => dag.nodes.flatMap((node) =>
    prefetched.resultsByTaskId?.get(node.task_id) || listAgentResults(node.task_id)
  ));
  const session = getSession(rootDag.session_id);
  const linkedChangeSetId = session?.metadata?.workspace_change_set_agent_dag_id === rootDag.dag_id &&
    typeof session.metadata.latest_workspace_change_set_id === "string"
    ? session.metadata.latest_workspace_change_set_id
    : null;
  const sessionChangeSets = allSessionChangeSets || listRuntimeWorkspaceChangeSetsForSession(rootDag.session_id);
  const changeSets = sessionChangeSets.filter((changeSet) =>
    changeSet.change_set_id === linkedChangeSetId ||
    runIds.has(changeSet.run_id) ||
    nodeIds.has(changeSet.node_run_id)
  );
  const proposal = prefetched.confirmedProposal === undefined
    ? getConfirmedProposalForAgentDag(rootDag.session_id, rootDag.dag_id)
    : prefetched.confirmedProposal;
  const aggregation = agentDagAggregationProjection(rootDag.workspace_id, rootDag, {
    latestSummary: prefetched.aggregationSummary,
    agentRuns: prefetched.agentRunsByDagId?.get(rootDag.dag_id),
    ownedDags: dags,
    ownedAgentRuns: agentRuns,
    ownedGates: gates,
    allChangeSets: sessionChangeSets,
    parentSession: session,
  });
  const retryPlan = getAgentDagRetryPlan(rootDag.workspace_id, rootDag.dag_id);
  const summary = projectWorkflowRunSummary({
    rootDag,
    dags,
    proposalId: proposal?.proposal_id || null,
    agentRuns,
    gates,
    results,
    changeSets,
    aggregation,
    retryable: retryPlan.retryable,
  });
  return { rootDag, dags, dagIds, agentRuns, gates, results, changeSets, proposal, aggregation, retryPlan, summary };
}

export function workflowRunListSummaries(
  rootDags: AgentDagRecord[],
  sessionDags: AgentDagRecord[],
  allSessionChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSets>,
  prefetched?: {
    resultsByTaskId?: ReadonlyMap<string, AgentResultRecord[]>;
    gatesByDagId?: ReadonlyMap<string, AgentDagGateRecord[]>;
  },
): WorkflowRunSummary[] {
  if (!rootDags.length) return [];
  const dagsByRoot = collectWorkflowDagsByRoot(rootDags, sessionDags);
  const dagsById = new Map<string, AgentDagRecord>();
  for (const dags of dagsByRoot.values()) {
    for (const dag of dags) dagsById.set(dag.dag_id, dag);
  }
  const agentRunsByDagId = new Map<string, AgentRunRecord[]>();
  const resultsByTaskId = new Map<string, AgentResultRecord[]>();
  for (const dag of dagsById.values()) {
    agentRunsByDagId.set(dag.dag_id, listWorkflowAgentRuns(dag.workspace_id, dag.dag_id));
    for (const node of dag.nodes) {
      const existingResults = prefetched?.resultsByTaskId?.get(node.task_id);
      resultsByTaskId.set(node.task_id, existingResults !== undefined ? existingResults : listAgentResults(node.task_id));
    }
  }
  const dagIds = new Set(dagsById.keys());
  const gatesByDagId = new Map<string, AgentDagGateRecord[]>();
  const missingGateDagIds: string[] = [];
  for (const dagId of dagIds) {
    const existingGates = prefetched?.gatesByDagId?.get(dagId);
    if (existingGates !== undefined) {
      gatesByDagId.set(dagId, existingGates);
    } else {
      gatesByDagId.set(dagId, []);
      missingGateDagIds.push(dagId);
    }
  }
  if (missingGateDagIds.length > 0) {
    const workspaceId = rootDags[0]!.workspace_id;
    if (missingGateDagIds.length <= 12) {
      for (const dagId of missingGateDagIds) {
        gatesByDagId.set(dagId, listAgentDagGates(workspaceId, dagId));
      }
    } else {
      const missingSet = new Set(missingGateDagIds);
      for (const gate of listAgentDagGates(workspaceId)) {
        if (!missingSet.has(gate.dag_id)) continue;
        gatesByDagId.get(gate.dag_id)!.push(gate);
      }
    }
  }
  const aggregationSummaries = findLatestSessionMessagesByKey(
    rootDags[0]!.session_id,
    rootDags.map((dag) => dag.dag_id),
    (message) => message.content?.orchestration_summary === true && typeof message.content?.agent_dag_id === "string"
      ? message.content.agent_dag_id
      : null,
  );
  const proposalsByDagId = new Map<string, DagProposalRecord>();
  for (const proposal of listSessionDagProposals(rootDags[0]!.session_id)) {
    if (proposal.status !== "confirmed" || !proposal.compiled_agent_dag_id || proposalsByDagId.has(proposal.compiled_agent_dag_id)) continue;
    proposalsByDagId.set(proposal.compiled_agent_dag_id, proposal);
  }
  return rootDags.map((rootDag) => workflowRunFacts(rootDag, sessionDags, allSessionChangeSets, {
    dags: dagsByRoot.get(rootDag.dag_id) || [rootDag],
    agentRunsByDagId,
    gatesByDagId,
    resultsByTaskId,
    aggregationSummary: aggregationSummaries.get(rootDag.dag_id) || null,
    confirmedProposal: proposalsByDagId.get(rootDag.dag_id) || null,
  }).summary);
}

export function workflowRunRoot(sessionId: string, workflowRunId: string): AgentDagRecord | null {
  const session = getSession(sessionId);
  if (!session) return null;
  const dag = getAgentDag(session.workspace_id || "default", workflowRunId);
  return dag && dag.session_id === sessionId && !dag.parent_dag_id ? dag : null;
}

export function workflowRunAttemptsPage(agentRuns: ReturnType<typeof listWorkflowAgentRuns>, before: string, requestedLimit: number) {
  const attempts = agentRuns
    .filter((run) => !!run.node_run_id)
    .sort((left, right) => right.created_at.localeCompare(left.created_at) || right.agent_run_id.localeCompare(left.agent_run_id));
  const beforeIndex = before ? attempts.findIndex((run) => run.agent_run_id === before) : -1;
  if (before && beforeIndex < 0) {
    throw Object.assign(new Error("Workflow attempt cursor is invalid."), { code: "workflow_attempt_cursor_invalid" });
  }
  const limit = Math.max(1, Math.min(100, requestedLimit || 50));
  const remaining = attempts.slice(beforeIndex + 1);
  const items = remaining.slice(0, limit);
  return {
    items,
    has_more: remaining.length > limit,
    next_before: remaining.length > limit ? items.at(-1)?.agent_run_id || null : null,
  };
}

export function workflowRunOutputsPage(
  facts: ReturnType<typeof workflowRunFacts>,
  before: string,
  requestedLimit: number,
) {
  const items = [
    ...facts.results.flatMap((result) => result.artifact_refs.map((artifact) => ({
      output_id: `artifact:${artifact.artifact_id}`,
      kind: "artifact" as const,
      status: result.status,
      created_at: result.created_at,
      logical_node_id: facts.dags.flatMap((dag) => dag.nodes).find((node) => node.task_id === result.task_id)?.node_id || null,
      summary: result.summary || artifact.name || artifact.kind,
      artifact,
    }))),
    ...facts.changeSets.map((changeSet) => ({
      output_id: `change_set:${changeSet.change_set_id}`,
      kind: "workspace_change_set" as const,
      status: changeSet.status,
      created_at: changeSet.created_at,
      logical_node_id: changeSet.node_run_id || null,
      summary: changeSet.blocked_reason || `${changeSet.changes.length} workspace file changes`,
      change_set: {
        change_set_id: changeSet.change_set_id,
        status: changeSet.status,
        change_count: changeSet.changes.length,
        resolved_at: changeSet.resolved_at,
      },
    })),
    ...facts.results.filter((result) => !result.artifact_refs.length).map((result) => ({
      output_id: `result:${result.result_id}`,
      kind: "result" as const,
      status: result.status,
      created_at: result.created_at,
      logical_node_id: facts.dags.flatMap((dag) => dag.nodes).find((node) => node.task_id === result.task_id)?.node_id || null,
      summary: result.summary,
    })),
  ].sort((left, right) => right.created_at.localeCompare(left.created_at) || right.output_id.localeCompare(left.output_id));
  const beforeIndex = before ? items.findIndex((item) => item.output_id === before) : -1;
  if (before && beforeIndex < 0) {
    throw Object.assign(new Error("Workflow output cursor is invalid."), { code: "workflow_output_cursor_invalid" });
  }
  const limit = Math.max(1, Math.min(100, requestedLimit || 50));
  const remaining = items.slice(beforeIndex + 1);
  const page = remaining.slice(0, limit);
  return {
    items: page,
    has_more: remaining.length > limit,
    next_before: remaining.length > limit ? page.at(-1)?.output_id || null : null,
  };
}

import { getConfirmedProposalForAgentDag } from "./dag-proposal-store.js";
import {
  getAgentDag,
  listAgentDags,
  listAgentResults,
  listAgentTasks,
} from "./agent-orchestration-store.js";
import { listAgentRuns } from "./agent-runtime-store.js";
import { listTemplates } from "./template-store.js";
import type {
  AgentArtifactReference,
  AgentDagNode,
  AgentDagRecord,
  AgentResultRecord,
  AgentRunRecord,
  AgentTaskRecord,
  DagDefinitionNodeKind,
} from "./types.js";

export interface AgentDagGridAttempt {
  agent_run_id: string;
  attempt: number;
  status: AgentRunRecord["status"];
  execution_origin: AgentRunRecord["execution_origin"];
  agent_id: string;
  agent_name: string;
  model: string;
  started_at: string | null;
  finished_at: string | null;
  error_code: string | null;
}

export interface AgentDagGridCell {
  dag_id: string;
  applicable: boolean;
  status: string;
  node_ids: string[];
  instance_count: number;
  attempt_count: number;
  attempts: AgentDagGridAttempt[];
  agent: { agent_id: string; name: string; model: string } | null;
  result: { summary: string; status: AgentResultRecord["status"]; created_at: string } | null;
  artifacts: AgentArtifactReference[];
  artifact_count: number;
  verification_status: AgentResultRecord["verification"]["status"] | "not_available";
}

export interface AgentDagGridRow {
  definition_node_id: string;
  name: string;
  kind: DagDefinitionNodeKind;
  cells: AgentDagGridCell[];
}

export interface AgentDagRunGridView {
  workflow: {
    key: string;
    family_id: string | null;
    template_id: string | null;
    name: string;
  };
  selected_dag_id: string;
  run_count: number;
  total_run_count: number;
  runs: Array<{
    dag_id: string;
    session_id: string;
    title: string;
    status: AgentDagRecord["status"];
    created_at: string;
    updated_at: string;
    parent_dag_id: string | null;
    state_revision: number;
  }>;
  rows: AgentDagGridRow[];
}

type GridProjectionInput = {
  workflow: AgentDagRunGridView["workflow"];
  selectedDagId: string;
  dags: AgentDagRecord[];
  tasks: AgentTaskRecord[];
  runs: AgentRunRecord[];
  results: AgentResultRecord[];
  totalRunCount?: number;
};

const STATUS_PRIORITY = [
  "failed",
  "waiting_human",
  "waiting_approval",
  "blocked",
  "running",
  "queued",
  "pending",
  "cancelled",
  "completed",
  "skipped",
];

function definitionNodeId(node: AgentDagNode): string {
  const explicit = typeof node.metadata?.definition_node_id === "string"
    ? node.metadata.definition_node_id.trim()
    : "";
  if (explicit) return explicit;
  const fanout = node.metadata?.dynamic_fanout;
  if (fanout && typeof fanout === "object" && !Array.isArray(fanout)) {
    const templateNodeId = (fanout as Record<string, unknown>).template_node_id;
    if (typeof templateNodeId === "string" && templateNodeId.trim()) return templateNodeId.trim();
  }
  return node.node_id.replace(/__fanout_\d+$/u, "");
}

function aggregateStatus(values: string[]): string {
  for (const status of STATUS_PRIORITY) if (values.includes(status)) return status;
  return values.find(Boolean) || "not_started";
}

function latestResult(results: AgentResultRecord[]): AgentResultRecord | null {
  return results.slice().sort((left, right) =>
    right.created_at.localeCompare(left.created_at) || right.result_id.localeCompare(left.result_id),
  )[0] || null;
}

function aggregateVerification(results: AgentResultRecord[]): AgentDagGridCell["verification_status"] {
  const statuses = results.map((result) => result.verification.status);
  if (statuses.includes("rejected")) return "rejected";
  if (statuses.includes("unverified")) return "unverified";
  if (statuses.includes("verified")) return "verified";
  return "not_available";
}

function nodeDisplayName(nodes: AgentDagNode[], fallback: string): string {
  const value = nodes.find((node) => !/__fanout_\d+$/u.test(node.node_id))?.name || nodes[0]?.name || fallback;
  return value.replace(/\s+\d+\/\d+$/u, "");
}

export function projectAgentDagRunGrid(input: GridProjectionInput): AgentDagRunGridView {
  const tasksByNode = new Map(input.tasks.map((task) => [`${task.dag_id}:${task.node_id}`, task]));
  const resultsByTask = new Map<string, AgentResultRecord[]>();
  for (const result of input.results) {
    const items = resultsByTask.get(result.task_id) || [];
    items.push(result);
    resultsByTask.set(result.task_id, items);
  }
  const runsByDagNode = new Map<string, AgentRunRecord[]>();
  for (const run of input.runs) {
    if (!run.workflow_run_id || !run.node_run_id) continue;
    const key = `${run.workflow_run_id}:${run.node_run_id}`;
    const items = runsByDagNode.get(key) || [];
    items.push(run);
    runsByDagNode.set(key, items);
  }

  const rowOrder: string[] = [];
  const rowMeta = new Map<string, { name: string; kind: DagDefinitionNodeKind }>();
  for (const dag of input.dags) {
    for (const node of dag.nodes) {
      const key = definitionNodeId(node);
      if (!rowMeta.has(key)) {
        rowOrder.push(key);
        rowMeta.set(key, { name: nodeDisplayName([node], key), kind: node.kind });
      }
    }
  }

  const rows = rowOrder.map((definitionId) => {
    const cells = input.dags.map((dag): AgentDagGridCell => {
      const nodes = dag.nodes.filter((node) => definitionNodeId(node) === definitionId);
      if (!nodes.length) {
        return {
          dag_id: dag.dag_id,
          applicable: false,
          status: "not_applicable",
          node_ids: [],
          instance_count: 0,
          attempt_count: 0,
          attempts: [],
          agent: null,
          result: null,
          artifacts: [],
          artifact_count: 0,
          verification_status: "not_available",
        };
      }
      const attempts = nodes.flatMap((node) => runsByDagNode.get(`${dag.dag_id}:${node.node_id}`) || [])
        .sort((left, right) => left.attempt - right.attempt || left.created_at.localeCompare(right.created_at));
      const nodeResults = nodes.flatMap((node) => {
        const task = tasksByNode.get(`${dag.dag_id}:${node.node_id}`);
        return task ? resultsByTask.get(task.task_id) || [] : [];
      });
      const result = latestResult(nodeResults);
      const artifacts = [...new Map(nodeResults.flatMap((item) => item.artifact_refs).map((artifact) => [artifact.artifact_id, artifact])).values()];
      const binding = nodes[0]!.binding_snapshot;
      return {
        dag_id: dag.dag_id,
        applicable: true,
        status: aggregateStatus([
          ...nodes.map((node) => String(node.status)),
          ...attempts.map((attempt) => String(attempt.status)),
        ]),
        node_ids: nodes.map((node) => node.node_id),
        instance_count: nodes.length,
        attempt_count: attempts.length,
        attempts: attempts.map((attempt) => ({
          agent_run_id: attempt.agent_run_id,
          attempt: attempt.attempt,
          status: attempt.status,
          execution_origin: attempt.execution_origin,
          agent_id: attempt.binding_snapshot.agent_id,
          agent_name: attempt.binding_snapshot.agent_name,
          model: attempt.binding_snapshot.model,
          started_at: attempt.started_at,
          finished_at: attempt.finished_at,
          error_code: attempt.error_code,
        })),
        agent: { agent_id: binding.agent_id, name: binding.agent_name, model: binding.model },
        result: result ? { summary: result.summary, status: result.status, created_at: result.created_at } : null,
        artifacts,
        artifact_count: artifacts.length,
        verification_status: aggregateVerification(nodeResults),
      };
    });
    const meta = rowMeta.get(definitionId)!;
    const allNodes = input.dags.flatMap((dag) => dag.nodes.filter((node) => definitionNodeId(node) === definitionId));
    return {
      definition_node_id: definitionId,
      name: nodeDisplayName(allNodes, meta.name),
      kind: meta.kind,
      cells,
    };
  });

  return {
    workflow: input.workflow,
    selected_dag_id: input.selectedDagId,
    run_count: input.dags.length,
    total_run_count: input.totalRunCount ?? input.dags.length,
    runs: input.dags.map((dag) => ({
      dag_id: dag.dag_id,
      session_id: dag.session_id,
      title: dag.title,
      status: dag.status,
      created_at: dag.created_at,
      updated_at: dag.updated_at,
      parent_dag_id: dag.parent_dag_id,
      state_revision: dag.state_revision,
    })),
    rows,
  };
}

function templateIdentity(dag: AgentDagRecord): { templateId: string; familyId: string; name: string } | null {
  const proposal = getConfirmedProposalForAgentDag(dag.session_id, dag.dag_id);
  const templateId = proposal?.dag_definition?.source.template_id
    || (typeof proposal?.metadata?.execution_template_id === "string" ? proposal.metadata.execution_template_id : null)
    || (typeof proposal?.metadata?.template_id === "string" ? proposal.metadata.template_id : null);
  if (!templateId) return null;
  const template = listTemplates().find((item) => item.template_id === templateId) || null;
  const versioning = template?.metadata?.versioning;
  const familyId = versioning && typeof versioning === "object" && !Array.isArray(versioning)
    && typeof (versioning as Record<string, unknown>).family_id === "string"
      ? String((versioning as Record<string, unknown>).family_id)
      : templateId;
  return { templateId, familyId, name: template?.name || proposal?.title || dag.title };
}

function lineageRoot(dag: AgentDagRecord, byId: Map<string, AgentDagRecord>): string {
  const seen = new Set<string>();
  let current = dag;
  while (current.parent_dag_id && !seen.has(current.dag_id)) {
    seen.add(current.dag_id);
    const parent = byId.get(current.parent_dag_id);
    if (!parent) break;
    current = parent;
  }
  return current.dag_id;
}

export function getAgentDagRunGridView(input: {
  workspaceId: string;
  dagId: string;
  maxRuns?: number;
}): AgentDagRunGridView | null {
  const selected = getAgentDag(input.workspaceId, input.dagId);
  if (!selected) return null;
  const allDags = listAgentDags(input.workspaceId);
  const byId = new Map(allDags.map((dag) => [dag.dag_id, dag]));
  const selectedTemplate = templateIdentity(selected);
  const selectedRoot = lineageRoot(selected, byId);
  const identityCache = new Map<string, ReturnType<typeof templateIdentity>>();
  const identityFor = (dag: AgentDagRecord) => {
    if (identityCache.has(dag.dag_id)) return identityCache.get(dag.dag_id) || null;
    const own = templateIdentity(dag);
    if (own) { identityCache.set(dag.dag_id, own); return own; }
    let parent = dag.parent_dag_id ? byId.get(dag.parent_dag_id) || null : null;
    while (parent) {
      const inherited = templateIdentity(parent);
      if (inherited) { identityCache.set(dag.dag_id, inherited); return inherited; }
      parent = parent.parent_dag_id ? byId.get(parent.parent_dag_id) || null : null;
    }
    identityCache.set(dag.dag_id, null);
    return null;
  };
  const related = allDags.filter((dag) => {
    if (selectedTemplate) return identityFor(dag)?.familyId === selectedTemplate.familyId;
    return lineageRoot(dag, byId) === selectedRoot;
  }).sort((left, right) => left.created_at.localeCompare(right.created_at) || left.dag_id.localeCompare(right.dag_id));
  const totalRunCount = related.length;
  const maxRuns = Math.max(1, Math.min(50, input.maxRuns || 12));
  const dags = related.slice(-maxRuns);
  const dagIds = new Set(dags.map((dag) => dag.dag_id));
  const tasks = dags.flatMap((dag) => listAgentTasks(input.workspaceId, dag.dag_id));
  const taskIds = new Set(tasks.map((task) => task.task_id));
  const runs = listAgentRuns(input.workspaceId).filter((run) => !!run.workflow_run_id && dagIds.has(run.workflow_run_id));
  const results = [...taskIds].flatMap((taskId) => listAgentResults(taskId));
  const workflow = selectedTemplate
    ? { key: `template:${selectedTemplate.familyId}`, family_id: selectedTemplate.familyId, template_id: selectedTemplate.templateId, name: selectedTemplate.name }
    : { key: `lineage:${selectedRoot}`, family_id: null, template_id: null, name: selected.title };
  return projectAgentDagRunGrid({ workflow, selectedDagId: selected.dag_id, dags, tasks, runs, results, totalRunCount });
}

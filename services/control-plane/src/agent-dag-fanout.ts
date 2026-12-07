// Dynamic fan-out materialization.
import { appendAgentMessage, getAgentTask, saveAgentDag, saveAgentTask } from "./agent-orchestration-store.js";
import { listAgentRuns } from "./agent-runtime-store.js";
import { expandedFanoutQuorum } from "./agent-dag-quorum-policy.js";
import { getSession } from "./session-store.js";
import type { AgentDagNode, AgentDagRecord, AgentRunRecord, AgentTaskRecord } from "./types.js";
import { nowIso } from "./utils.js";
import { workflowAuthorityKeyForSession } from "./workflow-authority-key.js";
import { activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { valueAtPath, assignAtPath } from "./agent-dag-routing.js";
import { requiresAgentExecution } from "./agent-dag-scheduler.js";

export interface AgentDagFanoutConfig {
  itemsPath: string;
  itemKey: string;
  indexKey: string;
  maxIterations: number;
  concurrency: number;
}

export function fanoutConfig(node: AgentDagNode): AgentDagFanoutConfig | null {
  const workflowConfig = node.metadata.workflow_config && typeof node.metadata.workflow_config === "object"
    ? node.metadata.workflow_config as Record<string, unknown>
    : {};
  const loop = workflowConfig.loop && typeof workflowConfig.loop === "object" && !Array.isArray(workflowConfig.loop)
    ? workflowConfig.loop as Record<string, unknown>
    : null;
  if (!loop) return null;
  const positiveInteger = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return {
    itemsPath: typeof loop.items_path === "string" && loop.items_path.trim() ? loop.items_path.trim() : "items",
    itemKey: typeof loop.item_key === "string" && loop.item_key.trim() ? loop.item_key.trim() : "item",
    indexKey: typeof loop.index_key === "string" && loop.index_key.trim() ? loop.index_key.trim() : "index",
    maxIterations: positiveInteger(loop.max_iterations, 10),
    concurrency: positiveInteger(loop.concurrency, 1),
  };
}

export function materializeAgentDagFanout(input: {
  dag: AgentDagRecord;
  sourceNode: AgentDagNode;
  sourceTask: AgentTaskRecord;
  config: AgentDagFanoutConfig;
}): { itemCount: number; generatedNodeCount: number; branchCount: number } {
  const { dag, sourceNode, sourceTask, config } = input;
  const alreadyMaterialized = sourceNode.metadata.dynamic_fanout;
  if (alreadyMaterialized && typeof alreadyMaterialized === "object" && !Array.isArray(alreadyMaterialized)) {
    const record = alreadyMaterialized as Record<string, unknown>;
    return {
      itemCount: Number(record.item_count || 0),
      generatedNodeCount: Number(record.generated_node_count || 0),
      branchCount: Number(record.branch_count || 0),
    };
  }
  const items = valueAtPath(dag.state, config.itemsPath);
  if (!Array.isArray(items)) {
    throw Object.assign(
      new Error(`Loop items path ${config.itemsPath} did not resolve to an array.`),
      { code: "agent_dag_fanout_items_invalid" },
    );
  }
  if (items.length > config.maxIterations) {
    throw Object.assign(
      new Error(`Loop produced ${items.length} items, exceeding max_iterations ${config.maxIterations}.`),
      { code: "agent_dag_fanout_limit_exceeded" },
    );
  }
  const branchRoots = dag.nodes.filter((candidate) => candidate.depends_on.includes(sourceNode.node_id));
  const rootIds = new Set(branchRoots.map((candidate) => candidate.node_id));
  if (branchRoots.some((root) => root.depends_on.some((dependency) => rootIds.has(dependency)))) {
    throw Object.assign(
      new Error("Loop downstream branch roots cannot depend on one another."),
      { code: "agent_dag_fanout_branch_ambiguous" },
    );
  }
  const branchTasks = new Map(branchRoots.map((root) => [root.node_id, getAgentTask(dag.workspace_id, root.task_id)]));
  const missingBranch = branchRoots.find((root) => !branchTasks.get(root.node_id));
  if (missingBranch) {
    throw Object.assign(new Error(`Loop branch task ${missingBranch.task_id} was not found.`), { code: "agent_dag_fanout_task_missing" });
  }
  const additionalAgentRuns = Math.max(0, items.length - 1) * branchRoots.filter(requiresAgentExecution).length;
  const existingAgentRuns = dag.nodes.filter(requiresAgentExecution).length;
  if (existingAgentRuns + additionalAgentRuns > dag.policy.max_total_agent_runs) {
    throw Object.assign(
      new Error(`Loop requires ${existingAgentRuns + additionalAgentRuns} Agent runs, exceeding max_total_agent_runs ${dag.policy.max_total_agent_runs}.`),
      { code: "agent_dag_fanout_budget_exceeded" },
    );
  }

  const fanoutStateBase = `fanout.${sourceNode.node_id}`;
  assignAtPath(dag.state, `${fanoutStateBase}.items`, Object.fromEntries(items.map((item, index) => [`item_${String(index + 1).padStart(3, "0")}`, item])));
  assignAtPath(dag.state, `${fanoutStateBase}.indexes`, Object.fromEntries(items.map((_item, index) => [`index_${String(index + 1).padStart(3, "0")}`, index])));
  const createdAt = nowIso();
  let generatedNodeCount = 0;
  const pendingTaskRequests: Array<{ task: AgentTaskRecord; node: AgentDagNode; index: number }> = [];

  for (const root of branchRoots) {
    const templateTask = branchTasks.get(root.node_id)!;
    const downstream = dag.nodes.filter((candidate) => !rootIds.has(candidate.node_id) && candidate.depends_on.includes(root.node_id));
    if (items.length === 0) {
      root.status = "skipped";
      root.metadata = {
        ...root.metadata,
        skipped_reason: "fanout_empty",
        skipped_at: createdAt,
        dynamic_fanout: { source_node_id: sourceNode.node_id, item_count: 0, item_index: null, concurrency: config.concurrency },
      };
      templateTask.status = "skipped";
      templateTask.context = { ...templateTask.context, fanout_source_node_id: sourceNode.node_id, fanout_item_count: 0 };
      saveAgentTask(templateTask);
      appendAgentMessage({
        workspaceId: dag.workspace_id,
        dagId: dag.dag_id,
        taskId: templateTask.task_id,
        messageType: "task.progress",
        correlationId: templateTask.task_id,
        idempotencyKey: `task.skipped:${root.node_id}:fanout-empty`,
        payload: { state: "skipped", reason: "fanout_empty", source_node_id: sourceNode.node_id },
        artifactRefs: [],
      });
      for (const candidate of downstream) {
        candidate.depends_on = [...new Set(candidate.depends_on.flatMap((dependency) => dependency === root.node_id ? [sourceNode.node_id] : [dependency]))];
      }
      for (const edge of dag.edges) {
        if (edge.from_node_id === root.node_id) edge.from_node_id = sourceNode.node_id;
      }
      continue;
    }

    const materializedNodeIds: string[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const suffix = String(index + 1).padStart(3, "0");
      const itemPath = `${fanoutStateBase}.items.item_${suffix}`;
      const indexPath = `${fanoutStateBase}.indexes.index_${suffix}`;
      if (index === 0) {
        root.name = `${templateTask.title} 1/${items.length}`;
        root.state_input = { ...root.state_input, [config.itemKey]: itemPath, [config.indexKey]: indexPath };
        root.metadata = {
          ...root.metadata,
          dynamic_fanout: {
            source_node_id: sourceNode.node_id,
            template_node_id: root.node_id,
            item_index: index,
            item_count: items.length,
            concurrency: config.concurrency,
          },
        };
        templateTask.title = root.name;
        templateTask.context = {
          ...templateTask.context,
          fanout_source_node_id: sourceNode.node_id,
          fanout_item: items[index],
          fanout_index: index,
          fanout_item_count: items.length,
        };
        saveAgentTask(templateTask);
        materializedNodeIds.push(root.node_id);
        generatedNodeCount += 1;
        continue;
      }
      const cloneNodeId = `${root.node_id}__fanout_${suffix}`;
      const cloneTaskId = `${templateTask.task_id}__fanout_${suffix}`;
      const cloneTask: AgentTaskRecord = {
        ...structuredClone(templateTask),
        task_id: cloneTaskId,
        node_id: cloneNodeId,
        status: "queued",
        title: `${templateTask.title.replace(/ 1\/\d+$/u, "")} ${index + 1}/${items.length}`,
        context: {
          ...templateTask.context,
          fanout_source_node_id: sourceNode.node_id,
          fanout_item: items[index],
          fanout_index: index,
          fanout_item_count: items.length,
        },
        assigned_agent_run_id: null,
        idempotency_key: `${templateTask.idempotency_key}:fanout:${suffix}`,
        created_at: createdAt,
        updated_at: createdAt,
      };
      const cloneNode: AgentDagNode = {
        ...structuredClone(root),
        node_id: cloneNodeId,
        task_id: cloneTaskId,
        name: cloneTask.title,
        status: "queued",
        state_input: { ...root.state_input, [config.itemKey]: itemPath, [config.indexKey]: indexPath },
        metadata: {
          ...root.metadata,
          dynamic_fanout: {
            source_node_id: sourceNode.node_id,
            template_node_id: root.node_id,
            item_index: index,
            item_count: items.length,
            concurrency: config.concurrency,
          },
        },
      };
      saveAgentTask(cloneTask);
      dag.nodes.push(cloneNode);
      for (const edge of dag.edges.filter((edge) => edge.from_node_id === root.node_id || edge.to_node_id === root.node_id)) {
        dag.edges.push({
          ...structuredClone(edge),
          edge_id: `${edge.edge_id}__fanout_${suffix}`,
          from_node_id: edge.from_node_id === root.node_id ? cloneNodeId : edge.from_node_id,
          to_node_id: edge.to_node_id === root.node_id ? cloneNodeId : edge.to_node_id,
        });
      }
      pendingTaskRequests.push({ task: cloneTask, node: cloneNode, index });
      materializedNodeIds.push(cloneNodeId);
      generatedNodeCount += 1;
    }
    for (const candidate of downstream) {
      const previousDependencyCount = candidate.depends_on.length;
      candidate.depends_on = [...new Set(candidate.depends_on.flatMap((dependency) => dependency === root.node_id ? materializedNodeIds : [dependency]))];
      if (candidate.join_policy === "quorum" && candidate.join_quorum) {
        candidate.join_quorum = expandedFanoutQuorum({
          previousDependencyCount,
          previousQuorum: candidate.join_quorum,
          expandedDependencyCount: candidate.depends_on.length,
          materializedBranchCount: materializedNodeIds.length,
        });
      }
    }
  }
  sourceNode.metadata = {
    ...sourceNode.metadata,
    dynamic_fanout: {
      items_path: config.itemsPath,
      item_count: items.length,
      generated_node_count: generatedNodeCount,
      branch_count: branchRoots.length,
      concurrency: config.concurrency,
      materialized_at: createdAt,
    },
  };
  sourceTask.context = {
    ...sourceTask.context,
    fanout_items_path: config.itemsPath,
    fanout_item_count: items.length,
    fanout_generated_node_count: generatedNodeCount,
  };
  dag.revision += 1;
  saveAgentTask(sourceTask);
  saveAgentDag(dag, { fence: activeLeaseFence(dag.dag_id) });
  for (const request of pendingTaskRequests) {
    appendAgentMessage({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      taskId: request.task.task_id,
      messageType: "task.request",
      correlationId: request.task.task_id,
      idempotencyKey: `task.request:${request.task.idempotency_key}`,
      payload: {
        title: request.task.title,
        objective: request.task.objective,
        node_id: request.node.node_id,
        fanout_index: request.index,
      },
      artifactRefs: [],
    });
  }
  return { itemCount: items.length, generatedNodeCount, branchCount: branchRoots.length };
}

export function fanoutConcurrency(node: AgentDagNode): { sourceNodeId: string; limit: number } | null {
  const raw = node.metadata.dynamic_fanout;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.source_node_id !== "string") return null;
  const limit = typeof record.concurrency === "number" && Number.isFinite(record.concurrency)
    ? Math.max(1, Math.floor(record.concurrency))
    : 1;
  return { sourceNodeId: record.source_node_id, limit };
}

export function latestMainAgentRun(dag: AgentDagRecord): AgentRunRecord | null {
  // The supervising root run is identified by its explicit marker; the
  // orchestrator role is kept for records created before the marker existed.
  // Matching on role alone left root runs of non-orchestrator bindings open
  // forever (terminal_active_attempt) and created a new one on every resume.
  return listAgentRuns(dag.workspace_id).find((run) =>
    run.session_id === dag.session_id &&
    run.workflow_run_id === dag.dag_id &&
    run.node_run_id === null &&
    (run.metadata.root_orchestrator === true || run.binding_snapshot.agent_role === "orchestrator"),
  ) || null;
}

export function rootSessionIdForDag(dag: AgentDagRecord): string {
  const owner = getSession(dag.session_id);
  return typeof owner?.metadata?.coding_workspace_owner_session_id === "string"
    ? owner.metadata.coding_workspace_owner_session_id
    : dag.session_id;
}

export function workflowAuthorityKeyForDag(dag: AgentDagRecord): string {
  const owner = getSession(dag.session_id)?.metadata?.coding_workspace_owner_session_id;
  return workflowAuthorityKeyForSession(dag.session_id, typeof owner === "string" ? owner : null);
}


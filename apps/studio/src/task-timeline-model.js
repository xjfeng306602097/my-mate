const IMPORTANT_AGENT_EVENTS = new Set([
  "task.assigned",
  "agent.started",
  "agent.progress",
  "agent.message.completed",
  "tool.waiting_approval",
  "tool.failed",
  "checkpoint.saved",
  "artifact.created",
  "handoff.returned",
  "agent.completed",
  "agent.failed",
  "agent.cancelled",
]);

function asTime(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}
function readableStatus(value, fallback = "updated") {
  const text = String(value || fallback).replaceAll("_", " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : fallback;
}

function textContent(message) {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (typeof content?.text === "string") return content.text.trim();
  if (typeof content?.summary === "string") return content.summary.trim();
  return "";
}

function toneForStatus(status) {
  const value = String(status || "").toLowerCase();
  if (["completed", "succeeded", "success", "applied", "returned"].includes(value)) return "success";
  if (["failed", "cancelled", "rejected", "apply_failed"].includes(value)) return "danger";
  if (["waiting", "waiting_human", "pending", "pending_approval", "blocked"].includes(value)) return "warn";
  if (["running", "started", "in_progress"].includes(value)) return "info";
  return "neutral";
}

function pushUnique(items, seen, item) {
  if (!item?.key || seen.has(item.key)) return;
  seen.add(item.key);
  items.push(item);
}

export function taskTimelineFilters(items) {
  const counts = { all: items.length, conversation: 0, workflows: 0, agents: 0, tools: 0, files: 0, decisions: 0 };
  for (const item of items) {
    if (Object.hasOwn(counts, item.group)) counts[item.group] += 1;
  }
  return counts;
}

export function filterTaskTimeline(items, filter = "all") {
  return filter === "all" ? items : items.filter((item) => item.group === filter);
}

export function buildTaskTimeline(detail = {}, options = {}) {
  const items = [];
  const seen = new Set();
  const summaryOnly = options.summaryOnly === true;

  for (const message of detail.messages || []) {
    if (!message || !["user", "orchestrator", "assistant"].includes(message.role)) continue;
    const summary = textContent(message);
    if (!summary) continue;
    const role = message.role === "user" ? "You" : "My Mate";
    pushUnique(items, seen, {
      key: `message:${message.message_id || `${message.role}:${message.created_at || summary.slice(0, 40)}`}`,
      group: "conversation",
      kind: "message",
      title: role === "You" ? "You updated the task" : "My Mate replied",
      summary,
      status: "completed",
      tone: "neutral",
      timestamp: message.created_at || message.updated_at || "",
      messageId: message.message_id || "",
    });
  }

  for (const action of detail.conversation_actions || []) {
    const status = action.status || "running";
    if (summaryOnly && !["running", "pending_approval", "waiting_human", "blocked", "failed"].includes(status)) continue;
    const command = action.arguments?.command || action.arguments?.path || action.arguments?.url || "";
    pushUnique(items, seen, {
      key: `action:${action.action_id || `${action.tool_name}:${action.started_at || action.created_at || ""}`}`,
      group: "tools",
      kind: "action",
      title: action.tool_name || "Tool operation",
      summary: command || action.summary || readableStatus(status),
      status,
      tone: toneForStatus(status),
      timestamp: action.completed_at || action.updated_at || action.started_at || action.created_at || "",
      actionId: action.action_id || "",
    });
  }

  const workflowRuns = Array.isArray(detail.workflow_runs)
    ? detail.workflow_runs.filter((run) => run?.workflow_run_id)
    : [];
  // Prefer the bounded product contract when present. Raw AgentDag records
  // remain a compatibility fallback for old Servers and persisted snapshots.
  for (const run of workflowRuns) {
    const progress = run.progress || {};
    const completedCount = Number(progress.completed || 0);
    const skippedCount = Number(progress.skipped || 0);
    const failedCount = Number(progress.failed || 0);
    const cancelledCount = Number(progress.cancelled || 0);
    const total = Number(progress.total || run.node_summaries?.length || 0);
    const runningCount = Number.isFinite(Number(progress.running))
      ? Number(progress.running)
      : (run.node_summaries || []).filter((node) => node.status === "running").length;
    const waitingCount = Number.isFinite(Number(progress.waiting))
      ? Number(progress.waiting)
      : (run.node_summaries || []).filter((node) => node.status === "waiting_human").length;
    const status = String(run.status || "queued");
    const progressText = `${completedCount + skippedCount}/${total} steps`;
    const summary = run.current_blocker
      ? `${progressText} completed · ${run.current_blocker}`
      : run.result_summary
        ? run.result_summary
        : status === "completed"
          ? `${progressText} completed · Final result ready`
          : status === "failed"
            ? `${progressText} completed · Workflow failed`
            : status === "cancelled"
              ? `${progressText} completed · Workflow cancelled`
              : status === "waiting_human"
                ? `${progressText} completed · Waiting for input`
                : status === "running"
                  ? `${progressText} completed · ${Math.max(1, runningCount)} running`
                  : `${progressText} ready to run`;
    pushUnique(items, seen, {
      key: `workflow:${run.workflow_run_id}`,
      group: "workflows",
      kind: "workflow",
      title: run.title || "DAG workflow",
      summary,
      status,
      tone: toneForStatus(status),
      timestamp: run.updated_at || run.created_at || "",
      dagId: run.workflow_run_id,
      workflowRunId: run.workflow_run_id,
      active: run.active === true,
      workflowNodeCount: total,
      workflowCompletedCount: completedCount,
      workflowRunningCount: runningCount,
      workflowWaitingCount: waitingCount,
      workflowFailedCount: failedCount + cancelledCount,
      workflowDagCount: Number(run.child_dag_count || 0) + 1,
    });
  }

  const dagRecords = workflowRuns.length ? [] : [...new Map([
    ...(Array.isArray(detail.agent_dags) ? detail.agent_dags : []),
    ...(detail.agent_dag ? [detail.agent_dag] : []),
  ].filter((dag) => dag?.dag_id).map((dag) => [dag.dag_id, dag])).values()];
  const dagById = new Map(dagRecords.map((dag) => [dag.dag_id, dag]));
  const rootDags = dagRecords.filter((dag) => !dag.parent_dag_id || !dagById.has(dag.parent_dag_id));
  const terminalDagStatuses = new Set(["completed", "failed", "cancelled"]);
  const descendantDags = (root) => {
    const scoped = [];
    const pending = [root];
    const scopedIds = new Set();
    while (pending.length) {
      const dag = pending.shift();
      if (!dag?.dag_id || scopedIds.has(dag.dag_id)) continue;
      scopedIds.add(dag.dag_id);
      scoped.push(dag);
      pending.push(...dagRecords.filter((candidate) => candidate.parent_dag_id === dag.dag_id));
    }
    return scoped;
  };

  // One Task activity entry represents one proposal-confirmed DAG execution.
  // Child DAGs and Agent retries stay inside that workflow's drill-down instead
  // of expanding into sibling activity cards.
  for (const root of rootDags) {
    const scopedDags = descendantDags(root);
    const nodes = scopedDags.flatMap((dag) => Array.isArray(dag.nodes) ? dag.nodes : []);
    const completedCount = nodes.filter((node) => ["completed", "skipped"].includes(String(node.status || ""))).length;
    const runningCount = nodes.filter((node) => ["running", "dispatching", "working", "in_progress"].includes(String(node.status || ""))).length;
    const waitingCount = nodes.filter((node) => ["waiting_human", "blocked", "paused"].includes(String(node.status || ""))).length;
    const failedCount = nodes.filter((node) => ["failed", "cancelled"].includes(String(node.status || ""))).length;
    const status = String(root.status || "ready");
    const active = !terminalDagStatuses.has(status);
    const progress = `${completedCount}/${nodes.length} steps`;
    const summary = status === "completed"
      ? `${progress} completed · Final result ready`
      : status === "failed"
        ? `${progress} completed · Workflow failed`
        : status === "cancelled"
          ? `${progress} completed · Workflow cancelled`
          : waitingCount > 0 || ["waiting_human", "paused"].includes(status)
            ? `${progress} completed · Waiting for input`
            : runningCount > 0 || ["running", "dispatching"].includes(status)
              ? `${progress} completed · ${Math.max(1, runningCount)} running`
              : `${progress} ready to run`;
    pushUnique(items, seen, {
      key: `workflow:${root.dag_id}`,
      group: "workflows",
      kind: "workflow",
      title: root.title || "DAG workflow",
      summary,
      status,
      tone: toneForStatus(status),
      timestamp: root.updated_at || root.created_at || "",
      dagId: root.dag_id,
      active,
      workflowNodeCount: nodes.length,
      workflowCompletedCount: completedCount,
      workflowRunningCount: runningCount,
      workflowWaitingCount: waitingCount,
      workflowFailedCount: failedCount,
      workflowDagCount: scopedDags.length,
    });
  }

  // Legacy/direct delegations without an owning DAG keep their Agent entries.
  // Once DAG records exist, every delegation belongs inside its workflow card.
  for (const delegation of workflowRuns.length || rootDags.length ? [] : detail.agent_delegations || []) {
    const events = (delegation.events || []).filter((event) =>
      IMPORTANT_AGENT_EVENTS.has(String(event.type || "")) &&
      (!summaryOnly || [
        "task.assigned",
        "agent.started",
        "tool.waiting_approval",
        "tool.failed",
        "artifact.created",
        "handoff.returned",
        "agent.completed",
        "agent.failed",
        "agent.cancelled",
      ].includes(String(event.type || "")))
    );
    if (!events.length) {
      const status = delegation.status || "not_started";
      pushUnique(items, seen, {
        key: `agent:${delegation.agent_run_id || delegation.node_id}:${status}`,
        group: "agents",
        kind: "agent",
        title: delegation.role_label || delegation.agent_name || delegation.node_name || "Agent work",
        summary: delegation.latest_summary || delegation.objective || readableStatus(status),
        status,
        tone: toneForStatus(status),
        timestamp: delegation.updated_at || delegation.created_at || "",
        nodeId: delegation.node_id || "",
      });
      continue;
    }
    // Timeline cards represent logical node lifecycles, not individual audit
    // events. Retries and progress remain available in the Agent drawer while
    // this overview keeps one stable card for the DAG node.
    const latestEvent = events.at(-1);
    const status = latestEvent?.status || delegation.status || "running";
    const latestSummary = latestEvent?.summary || readableStatus(latestEvent?.type?.split(".").at(-1), "Agent activity");
    pushUnique(items, seen, {
      key: `agent-lifecycle:${delegation.dag_id || "dag"}:${delegation.node_id || delegation.agent_run_id || "agent"}`,
      group: "agents",
      kind: "agent",
      title: delegation.role_label || delegation.agent_name || delegation.node_name || "Agent work",
      summary: events.length > 1 ? `${latestSummary} · ${events.length} lifecycle events` : latestSummary,
      status,
      tone: toneForStatus(status),
      timestamp: latestEvent?.created_at || delegation.updated_at || "",
      nodeId: delegation.node_id || "",
      dagId: delegation.dag_id || "",
      eventCount: events.length,
    });
  }

  const changeSets = [...(detail.workspace_change_sets || [])];
  if (detail.workspace_change_set && !changeSets.some((item) => item.change_set_id === detail.workspace_change_set.change_set_id)) {
    changeSets.push(detail.workspace_change_set);
  }
  for (const changeSet of changeSets) {
    const changes = Array.isArray(changeSet.changes) ? changeSet.changes : [];
    const status = changeSet.status || "pending";
    pushUnique(items, seen, {
      key: `change-set:${changeSet.change_set_id || changeSet.created_at || changes.length}`,
      group: "files",
      kind: "change_set",
      title: `${changes.length} file${changes.length === 1 ? "" : "s"} changed`,
      summary: status === "pending" ? "Ready for review" : readableStatus(status),
      status,
      tone: toneForStatus(status),
      timestamp: changeSet.updated_at || changeSet.created_at || "",
      changeSetId: changeSet.change_set_id || "",
      relativePath: changes[0]?.relative_path || "",
    });
  }

  for (const artifact of [...(detail.artifacts || []), ...(detail.agent_dag_artifacts || [])]) {
    const artifactId = artifact.artifact_id || "";
    pushUnique(items, seen, {
      key: `artifact:${artifactId || artifact.uri || artifact.storage_uri || artifact.name}`,
      group: "files",
      kind: "artifact",
      title: artifact.name || artifact.kind || "Artifact created",
      summary: artifact.summary || artifact.mime_type || "Task output",
      status: artifact.status || "completed",
      tone: "success",
      timestamp: artifact.created_at || artifact.updated_at || "",
      artifactId,
    });
  }

  for (const approval of detail.pending_approvals || []) {
    pushUnique(items, seen, {
      key: `approval:${approval.approval_id}`,
      group: "decisions",
      kind: "decision",
      title: "Approval required",
      summary: approval.summary || approval.description || "Review the requested action",
      status: "waiting_human",
      tone: "warn",
      timestamp: approval.created_at || approval.updated_at || "",
    });
  }
  for (const input of detail.pending_human_inputs || []) {
    pushUnique(items, seen, {
      key: `input:${input.input_request_id}`,
      group: "decisions",
      kind: "decision",
      title: "Input required",
      summary: input.summary || input.prompt || "The task is waiting for your response",
      status: "waiting_human",
      tone: "warn",
      timestamp: input.created_at || input.updated_at || "",
    });
  }

  const sorted = items
    .map((item, order) => ({ ...item, order }))
    .sort((left, right) => {
      const leftPriority = left.kind === "workflow" && left.active ? 1 : 0;
      const rightPriority = right.kind === "workflow" && right.active ? 1 : 0;
      return rightPriority - leftPriority || asTime(right.timestamp) - asTime(left.timestamp) || right.order - left.order;
    })
    .map(({ order: _order, ...item }) => item);
  const limit = Number(options.limit || 80);
  return Number.isFinite(limit) && limit > 0 ? sorted.slice(0, limit) : sorted;
}

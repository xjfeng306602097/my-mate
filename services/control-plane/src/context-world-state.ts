import { getAgentDag, listAgentDags, listAgentTasks } from "./agent-orchestration-store.js";
import { listWorkflowAgentRuns } from "./agent-runtime-store.js";
import { getLatestTaskCheckpoint } from "./task-checkpoint-store.js";
import { listBrowserPreviews, publicBrowserPreview } from "./browser-preview-store.js";
import { resolvePreviewOwnerSession } from "./preview-owner.js";
import type { SessionRecord } from "./types.js";
import { getWorkspaceBinding } from "./workspace-binding-store.js";
import { taskChecklistFromSession } from "./task-checklist.js";
import { listSessionDagProposals } from "./dag-proposal-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { browserRuntimeContext } from "./browser-runtime-state.js";

function compactJson(value: unknown, maxCharacters: number): string {
  const encoded = JSON.stringify(value);
  if (encoded.length <= maxCharacters) return encoded;
  return `${encoded.slice(0, Math.max(0, maxCharacters - 64))}...[truncated authoritative field]`;
}

function metadataString(session: SessionRecord, key: string): string | null {
  const value = session.metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export interface ConversationWorldState {
  text: string;
  dag_id: string | null;
  checkpoint_id: string | null;
}

export function buildConversationWorldState(session: SessionRecord): ConversationWorldState {
  const workspaceId = session.workspace_id || "default";
  const requestedDagId = metadataString(session, "agent_dag_id")
    || metadataString(session, "latest_agent_dag_id");
  const related = listAgentDags(workspaceId, session.session_id);
  const requested = requestedDagId ? getAgentDag(workspaceId, requestedDagId) : null;
  // A persisted pointer can lag after a retry creates a newer DAG. Prefer it
  // only when it belongs to this Session and is at least as recent as every
  // related DAG; otherwise use the newest related DAG by durable timestamp.
  const latestRelated = [...related].sort((left, right) =>
    right.created_at.localeCompare(left.created_at) || right.updated_at.localeCompare(left.updated_at)
  )[0] || null;
  const requestedIsCurrent = requested && requested.session_id === session.session_id &&
    (!latestRelated || requested.created_at >= latestRelated.created_at);
  const dags = related.length ? related : (requested ? [requested] : []);
  const dag = (requestedIsCurrent ? requested : null)
    || latestRelated
    || dags.find((item) => item.status === "running" || item.status === "waiting_human")
    || dags[0]
    || null;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, workspaceId);
  let previewOwnerSessionId = session.session_id;
  try {
    previewOwnerSessionId = resolvePreviewOwnerSession(session.session_id).session_id;
  } catch {
    // Unbound direct conversations have no registered local Preview.
  }
  const ownedPreviews = listBrowserPreviews(previewOwnerSessionId);
  const browserPreviews = ownedPreviews
    .filter((preview) => {
      if (preview.status !== "ready" || preview.lifecycle_status !== "active" || !preview.workspace_binding_id) return false;
      return getWorkspaceBinding(preview.workspace_binding_id)?.status === "active";
    })
    .slice(0, 3)
    .map(publicBrowserPreview);
  const taskById = dag
    ? new Map(listAgentTasks(workspaceId, dag.dag_id).map((task) => [task.task_id, task]))
    : new Map();
  const assignedTaskId = metadataString(session, "agent_task_id");
  const assignedTask = assignedTaskId ? taskById.get(assignedTaskId) || null : null;
  const proposal = assignedTask || session.metadata?.subagent === true ? null : listSessionDagProposals(session.session_id)
    .find(candidate => ["draft", "review_ready", "confirmed"].includes(candidate.status)) || null;
  const proposalAction = proposal ? listConversationActions(session.session_id).find(action => action.tool_name === "dag_propose"
    && action.status === "succeeded" && action.result?.created === true
    && (action.result.proposal as Record<string, unknown> | undefined)?.proposal_id === proposal.proposal_id) : null;
  const runs = dag
    ? listWorkflowAgentRuns(workspaceId, dag.dag_id)
    : [];
  const runByTask = new Map<string, typeof runs[number]>();
  for (const run of runs) {
    const taskId = typeof run.metadata?.task_id === "string" ? run.metadata.task_id : null;
    if (taskId && !runByTask.has(taskId)) runByTask.set(taskId, run);
  }
  const payload = {
    schema_version: 1,
    clock: { now: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      instruction: "Use this current date when planning. A requested year is not a forecast merely because it is later than model training data. Separate source publication dates, observation periods and forecasts; never invent current data." },
    session: {
      session_id: session.session_id,
      status: session.status,
      goal: assignedTask?.objective || session.current_goal,
      plan_summary: assignedTask ? assignedTask.title : session.current_plan_summary,
      pending_decision: metadataString(session, "pending_decision"),
      current_turn_execution: session.metadata?.orchestration_decision || null,
      autonomy_mode: metadataString(session, "autonomy_mode"),
      task_checklist: taskChecklistFromSession(session)?.items || null,
    },
    mission: assignedTask ? null : session.mission_spec_contract || session.mission_spec || null,
    dag_proposal: proposal ? { proposal_id: proposal.proposal_id, status: proposal.status, title: proposal.title,
      compiled_agent_dag_id: proposal.compiled_agent_dag_id, supersedes_proposal_id: proposal.supersedes_proposal_id,
      node_count: proposal.dag_definition?.nodes.length || 0,
      source_action_id: proposalAction?.action_id || null,
      read_tool: "dag_status", read_arguments: { proposal_id: proposal.proposal_id },
      revision_tool: ["draft", "review_ready"].includes(proposal.status) && !proposal.compiled_agent_dag_id
        ? "Read the complete current graph with dag_status(proposal_id). Creation receipts only acknowledge submission and do not contain the graph. Use dag_propose(supersedes_proposal_id=proposal_id) with a new idempotency_key and the full revised graph only when the user requests changes. A revision never confirms or starts work." : null } : null,
    registered_browser_previews: browserPreviews,
    browser_context: {
      runtime: browserRuntimeContext(previewOwnerSessionId),
      owner_task_id: previewOwnerSessionId,
      availability: browserPreviews.length ? "registered" : "no_ready_preview",
      shared_page: "The visible native tab and browser tools use the same page. Read browser_tabs or browser_snapshot before acting; user tab switches invalidate prior element references.",
      takeover: "When paused, observe only. A user takeover must be resumed by the user; never resume it yourself.",
      login_retention: "Cookies and site storage persist for each task and primary origin on this device. Other tasks and the system Chrome profile are separate.",
      unavailable_previews: ownedPreviews.filter(preview => !browserPreviews.some(ready => ready.preview_session_id === preview.preview_session_id)).slice(0, 3).map(preview => ({
        owner_task_id: preview.session_id, status: preview.status,
        reason: preview.close_reason || preview.runtime_state?.error || (!preview.workspace_binding_id || getWorkspaceBinding(preview.workspace_binding_id)?.status !== "active" ? "workspace_binding_inactive" : `preview_${preview.status}`),
      })),
      recovery: "No ready preview does not mean browser tools are unsupported. Check available tools and their actual error codes. A stale/crashed local preview needs an active Desktop runtime and workspace binding; a loading preview needs to finish loading. Never claim browser access or an opened page without a successful tool result.",
    },
    checkpoint: checkpoint ? {
      checkpoint_id: checkpoint.checkpoint_id,
      status: checkpoint.status,
      reason: checkpoint.reason,
      version: checkpoint.version,
      progress_summary: checkpoint.progress_summary,
      context_summary: checkpoint.context_summary,
      next_action: checkpoint.next_action,
      resume_attempts: checkpoint.resume_attempts,
      max_resume_attempts: checkpoint.max_resume_attempts,
      long_task_runtime: checkpoint.long_task_runtime,
      last_error_code: checkpoint.last_error_code,
      last_error_message: checkpoint.last_error_message,
    } : null,
    agent_task: assignedTask ? {
      task_id: assignedTask.task_id,
      node_id: assignedTask.node_id,
      title: assignedTask.title,
      objective: assignedTask.objective,
      status: assignedTask.status,
      expected_output: assignedTask.expected_output,
      acceptance_criteria: assignedTask.acceptance_criteria || [],
      verification_steps: assignedTask.verification_steps || [],
      permission_ceiling: assignedTask.permission_ceiling,
      budget: assignedTask.budget,
    } : null,
    agent_dag: dag ? {
      dag_id: dag.dag_id,
      title: dag.title,
      ...(assignedTask ? {} : { objective: dag.objective }),
      status: dag.status,
      state_revision: dag.state_revision,
      ...(assignedTask ? {} : { state: dag.state }),
      budget_usage: dag.budget_usage,
      nodes: dag.nodes.filter(node => !assignedTask || node.task_id === assignedTask.task_id ||
        dag.nodes.find(candidate => candidate.task_id === assignedTask.task_id)?.depends_on.includes(node.node_id)).map((node) => {
        const task = taskById.get(node.task_id);
        const run = runByTask.get(node.task_id);
        return {
          node_id: node.node_id,
          name: node.name,
          kind: node.kind,
          role: node.role,
          status: node.status,
          agent_id: node.binding_snapshot.agent_id,
          depends_on: node.depends_on,
          task_status: task?.status || null,
          agent_run_id: run?.agent_run_id || task?.assigned_agent_run_id || null,
          run_status: run?.status || null,
        };
      }),
    } : null,
  };
  return {
    text: [
      "Authoritative World State for the current Task. This state is server-owned and takes precedence over conversational summaries. Do not infer completed work that is not recorded here. Goals, missions, and DAGs describe persisted task context, not a new instruction to execute them. Follow the latest user request and session.current_turn_execution for this turn:",
      compactJson(payload, 24_000),
    ].join("\n"),
    dag_id: dag?.dag_id || null,
    checkpoint_id: checkpoint?.checkpoint_id || null,
  };
}

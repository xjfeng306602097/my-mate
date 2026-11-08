import assert from "node:assert/strict";
import test from "node:test";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import { taskDagStatus } from "../src/task-status-vocabulary.js";
import { dagProposalReviewPresentation, taskAttentionPresentation } from "../src/task-workspace-model.js";

function createHarness(detail) {
  const state = createStudioState({ workspaceDetail: detail, selectedSessionId: detail.session.session_id,
    planner: { activeProposal: { proposal_id: "approved-proposal", status: "confirmed" } } });
  const globals = {
    getVisibleOrchestratorMessages: () => [], getConversationMessageCount: () => 0,
    getConversationTargets: () => [], getTaskConversationTarget: () => null, getSelectedConversationTarget: () => null,
    providerConnectionSetupState: () => ({ disabledVerifiedConnections: [] }),
    filterConversationInputAttachments: () => [], workspaceMentionFiles: () => [],
    conversationSearchState: () => ({ open: false }), planningBlocksTaskComposerSend: () => false,
    currentTaskExecutionRouteModel: () => ({ workflowSuggested: false }),
    buildTaskExperience: (current) => ({ guidance: deriveTaskGuidance(current) }),
    renderProgressFloat: () => "", renderTaskActivityHeaderEntry: () => "", renderTaskFilesHeaderEntry: () => "",
    renderOrchestratorConversation: () => "", renderTaskMemoryRecommendationContent: () => "",
    renderWorkspaceMentionPickerContent: () => "", renderConversationModelPicker: () => "", renderTaskExecutionOptions: () => "",
    escapeHtml: (value) => String(value ?? ""), deriveTaskGuidance, taskDagStatus, dagProposalReviewPresentation, taskAttentionPresentation,
  };
  return createAppRenderHarness({ functions: ["renderTaskConversationRail"], exclude: Object.keys(globals), globals, state });
}

test("approved paused DAG suppresses obsolete proposal approval and conversation recovery banners", () => {
  for (const status of ["waiting_human", "resumable"]) {
    for (const center of [true, false]) {
      const detail = {
        session: { session_id: "P2", status: "waiting_human", metadata: { latest_orchestrator_intent: "dag_proposal_review_ready" } },
        agent_dag: { dag_id: "approved-paused", status: "paused" },
        task_checkpoint: { status, next_action: "Check steps then approve", reason: "proposal_review" },
        wait_state: { category: "approval", actionable: true, next_action: "Check steps then approve" },
      };
      const { fns } = createHarness(detail);
      const html = fns.renderTaskConversationRail([], { center });
      assert.match(html, /task-composer-context-status">Paused/);
      assert.doesNotMatch(html, /Approval required|Check steps then approve|task-checkpoint-notice|resume-task-checkpoint|review-task-plan/);
    }
  }
});

test("compact pause intent suppresses obsolete checkpoint banners before DAG hydration", () => {
  const detail = { session: { session_id: "P2", status: "running", metadata: { latest_orchestrator_intent: "agent_dag_paused" } },
    task_checkpoint: { status: "waiting_human", next_action: "Check steps then approve" },
    wait_state: { category: "approval", actionable: true } };
  assert.doesNotMatch(createHarness(detail).fns.renderTaskConversationRail([]), /task-checkpoint-notice|Approval required|Check steps then approve/);
});

test("unapproved proposals and real workflow gates retain their actionable banners", () => {
  const detail = { session: { session_id: "review", status: "waiting_human" },
    task_checkpoint: { status: "waiting_human", next_action: "Check steps then approve" },
    wait_state: { category: "approval", actionable: true, next_action: "Check steps then approve" } };
  const { fns, state } = createHarness(detail);
  state.planner.activeProposal.status = "review_ready";
  assert.match(fns.renderTaskConversationRail([]), /Plan ready for review/);
  assert.match(fns.renderTaskConversationRail([]), /data-action="review-task-plan"/);
  detail.agent_dag = { dag_id: "gate", status: "waiting_human" };
  state.planner.activeProposal.status = "confirmed";
  detail.wait_state = { category: "workspace_authorization", actionable: true, next_action: "Authorize sandbox writes" };
  const html = fns.renderTaskConversationRail([]);
  assert.match(html, /Desktop authorization required/);
  assert.match(html, /Authorize sandbox writes/);
});

test("completed DAG followups expose checkpoint recovery in center and rail, not during another active request", () => {
  for (const last_error_code of ["conversation_manual_interrupt", "conversation_provider_timeout", "conversation_provider_http_error"]) {
    const detail = {
      session: { session_id: "followup", status: "completed" },
      agent_dag: { dag_id: "old", status: "completed", source_message_id: "old-user", updated_at: "2026-10-09T01:00:00Z" },
      task_checkpoint: { checkpoint_id: "new-checkpoint", status: "resumable", reason: "provider_interrupted", last_error_code,
        source_user_message_id: "new-user", created_at: "2026-10-09T02:00:00Z" },
    };
    const { fns, state } = createHarness(detail);
    for (const center of [true, false]) {
      assert.match(fns.renderTaskConversationRail([], { center }), /data-action="resume-task-checkpoint"/);
      state.conversationStream = { sessionId: "foreign", completed: false };
      assert.match(fns.renderTaskConversationRail([], { center }), /data-action="resume-task-checkpoint"/);
      state.conversationStream = { sessionId: "followup", completed: false };
      assert.doesNotMatch(fns.renderTaskConversationRail([], { center }), /data-action="resume-task-checkpoint"/);
      state.conversationStream = null;
    }
    const reloaded = createHarness(structuredClone(detail));
    assert.match(reloaded.fns.renderTaskConversationRail([], { center: true }), /data-action="resume-task-checkpoint"/);
    detail.task_checkpoint.status = "completed";
    assert.doesNotMatch(fns.renderTaskConversationRail([], { center: true }), /data-action="resume-task-checkpoint"/);
    detail.task_checkpoint.status = "resumable";
    detail.task_checkpoint.source_user_message_id = "old-user";
    assert.doesNotMatch(fns.renderTaskConversationRail([]), /data-action="resume-task-checkpoint"/);
  }
});

test("completed DAG followup resumes its saved checkpoint rather than starting a new task or DAG", async () => {
  const state = createStudioState({ selectedSessionId: "followup", workspaceDetail: {
    session: { session_id: "followup", status: "completed" },
    agent_dag: { dag_id: "old", status: "completed" },
    task_checkpoint: { checkpoint_id: "saved-followup", status: "resumable" },
  } });
  const calls = [];
  const globals = {
    getSelectedConversationTarget: () => ({ connection: { connection_id: "frozen-provider" }, model: "frozen-model" }),
    getConversationTargets: () => [], getTaskConversationTarget: () => null,
    render: () => {},
    openConversationSocket: async (sessionId) => { calls.push(["subscribe", sessionId]); },
    request: async (endpoint, options) => {
      const body = JSON.parse(options.body);
      calls.push([endpoint, options.method, body]);
      return { accepted: true, request_id: body.request_id };
    },
  };
  const { fns } = createAppRenderHarness({ functions: ["resumeTaskCheckpoint"], exclude: Object.keys(globals), globals, state });
  await fns.resumeTaskCheckpoint();
  assert.deepEqual(calls, [["subscribe", "followup"], ["/api/sessions/followup/checkpoints/saved-followup/resume", "POST", {
    request_id: state.conversationStream.requestId, provider_connection_id: "frozen-provider", model: "frozen-model",
  }]]);
  assert.equal(state.workspaceDetail.task_checkpoint.status, "in_progress");
  assert.equal(state.workspaceDetail.agent_dag.status, "completed");
  assert.equal(state.conversationStream.sessionId, "followup");
  assert.equal(state.conversationStream.completed, false);
  await fns.resumeTaskCheckpoint();
  assert.equal(calls.length, 2);
});

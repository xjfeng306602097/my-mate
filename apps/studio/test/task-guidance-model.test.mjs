import test from "node:test";
import assert from "node:assert/strict";

import { cleanupRescanRequest, deriveTaskGuidance, taskGuidanceDirective } from "../src/task-guidance-model.js";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

function detail(input = {}) {
  return {
    session: { status: "draft", metadata: {}, ...(input.session || {}) },
    pending_approvals: input.pending_approvals || [],
    pending_human_inputs: input.pending_human_inputs || [],
    messages: input.messages || [],
    artifacts: input.artifacts || [],
    workspace_change_set: input.workspace_change_set || null,
    workspace_change_sets: input.workspace_change_sets || [],
    workspace_files: input.workspace_files || [],
    latest_run: input.latest_run || null,
    workspace_state: input.workspace_state || {},
    mission_snapshot: input.mission_snapshot || null,
    mission_spec: input.mission_spec || null,
    mission_spec_contract: input.mission_spec_contract || null,
    mission_projection: input.mission_projection || null,
    runtime_graph: input.runtime_graph || null,
    agent_delegations: input.agent_delegations || [],
    agent_dag: input.agent_dag || null,
    agent_dag_gates: input.agent_dag_gates || [],
    agent_dag_retry: input.agent_dag_retry || null,
    task_checkpoint: input.task_checkpoint || null,
    task_guide: input.task_guide || [],
    conversation_actions: input.conversation_actions || [],
  };
}

test("a cleanup-only blocker prepares a scoped read-only rescan, not a stale approval", () => {
  const current = detail({ session: { status: "waiting_human" }, task_checkpoint: { status: "waiting_human",
    provider_state: { completion_contract: { status: "blocked", failed_action_ids: ["busy", "timed-out"] } } },
    conversation_actions: [
      { action_id: "scan", tool_name: "desktop_cleanup_scan", status: "succeeded", arguments: { target_path: "C:\\temp\\fixture", categories: ["user_temp"], min_age_hours: 24 }, result: { desktop_attested: true, plan_id: "plan" } },
      ...["busy", "timed-out"].map((action_id) => ({ action_id, tool_name: "desktop_cleanup_execute", executor: "desktop", risk_level: "T3", status: "failed", error_code: action_id === "busy" ? "cleanup_plan_busy" : "tool_execution_failed", arguments: { plan_id: "plan" } })),
    ],
  });
  const guidance = deriveTaskGuidance(current);
  assert.equal(guidance.primaryAction, "prepare-cleanup-rescan");
  assert.equal(guidance.primaryLabel, "Rescan cleanup");
  const request = cleanupRescanRequest(current);
  assert.ok(request.includes('"min_age_hours":24'));
  assert.ok(request.includes('"categories":["user_temp"]'));
  assert.match(request, /不调用 desktop_cleanup_execute/u);
  const state = createStudioState({ workspaceDetail: current, planner: { intent: "" } });
  let saves = 0;
  const harness = createAppRenderHarness({ functions: ["prepareCleanupRescan"], state,
    exclude: ["render", "saveTaskComposerContinuity"], globals: { cleanupRescanRequest, deriveTaskGuidance,
      render: () => {}, saveTaskComposerContinuity: () => { saves += 1; }, document: { querySelector: () => null } } });
  harness.fns.prepareCleanupRescan();
  assert.equal(state.planner.intent, request);
  assert.equal(saves, 1);
  state.planner.intent = "Existing user draft";
  harness.fns.prepareCleanupRescan();
  assert.equal(state.planner.intent, "Existing user draft");
  assert.match(state.planner.error, /existing draft is preserved/u);
  assert.equal(saves, 1);
  assert.notEqual(deriveTaskGuidance({ ...current, pending_approvals: [{}] }).primaryAction, "prepare-cleanup-rescan");
  assert.notEqual(deriveTaskGuidance({ ...current, agent_dag: { status: "running" } }).primaryAction, "prepare-cleanup-rescan");
  current.task_checkpoint.provider_state.completion_contract.failed_action_ids.push("other-blocker");
  assert.equal(cleanupRescanRequest(current), null);
  assert.notEqual(deriveTaskGuidance(current).primaryAction, "prepare-cleanup-rescan");
});

test("an active cleanup approval only offers focus, never renderer authorization", () => {
  const current = detail({ session: { status: "running" }, conversation_actions: [{ tool_name: "desktop_cleanup_execute", status: "pending_approval" }] });
  assert.equal(deriveTaskGuidance(current).primaryAction, "focus-cleanup-confirmation");
  assert.equal(deriveTaskGuidance(current).decisionKind, "cleanup_confirmation");
});

test("durable paused DAG outranks completed checkpoints and stale session or node projections", () => {
  for (const status of ["waiting_human", "running", "completed", "failed"]) {
    for (const checkpointStatus of ["completed", "failed"]) {
      const paused = detail({
        session: { status, metadata: { latest_orchestrator_intent: "agent_dag_paused" } },
        agent_dag: { dag_id: "paused-dag", status: "paused" },
        agent_delegations: [{ status: "completed" }, { status: "queued" }],
        task_checkpoint: { status: checkpointStatus, provider_state: { completion_contract: { status: "satisfied" } } },
        latest_run: { status: "completed" },
      });
      const guidance = deriveTaskGuidance(paused);
      assert.equal(guidance.statusKey, "paused");
      assert.equal(guidance.statusLabel, "Paused");
      assert.equal(guidance.phase, "paused");
      assert.equal(guidance.stage.id, "run");
      assert.equal(guidance.signals[0].value, "Paused");
      assert.equal(guidance.primaryAction, "view-task-progress");
    }
  }
});

test("compact pause intent gives guidance Paused until an explicit resumed DAG supersedes it", () => {
  const paused = detail({ session: { status: "running", metadata: { latest_orchestrator_intent: "agent_dag_paused" } },
    task_checkpoint: { status: "completed" } });
  assert.equal(deriveTaskGuidance(paused).statusKey, "paused");
  assert.equal(deriveTaskGuidance({ ...paused, agent_dag: { dag_id: "resumed", status: "running" } }).statusKey, "in_progress");
});

test("a pending current-step Gate stays actionable when the downstream budget is exhausted", () => {
  const current = detail({ session: { status: "waiting_human" },
    agent_dag: { dag_id: "dag", status: "waiting_human", blocking_reason: { code: "budget_exhausted", message: "Budget reached" } },
    agent_dag_gates: [{ dag_id: "dag", status: "pending", prompt: "Accept the work or describe the changes." }] });
  const guidance = deriveTaskGuidance(current);
  assert.equal(guidance.primaryAction, "review-task-gate");
  assert.equal(guidance.decisionKind, "runtime_decision");
  assert.equal(guidance.detail, "Accept the work or describe the changes.");
  assert.equal(current.agent_dag.blocking_reason.code, "budget_exhausted");
  assert.equal(deriveTaskGuidance({ ...current, agent_dag_gates: [{ dag_id: "other", status: "pending" }] }).decisionKind, "budget_limit");
  assert.equal(deriveTaskGuidance({ ...current, agent_dag_gates: [{ dag_id: "dag", status: "resolved" }] }).decisionKind, "budget_limit");
});

test("a DAG budget pause does not ask to approve its already confirmed plan", () => {
  const current = detail({
    session: { status: "waiting_human" },
    agent_dag: { dag_id: "budget-dag", status: "waiting_human", blocking_reason: { code: "budget_exhausted", message: "The DAG exhausted its token budget." } },
    workspace_state: { latest_proposal_status: "confirmed" },
    task_checkpoint: { status: "waiting_human", reason: "waiting_approval", next_action: "Approve the plan to start." },
    agent_delegations: [{ status: "completed" }, { status: "queued" }],
  });
  const guidance = deriveTaskGuidance(current);
  assert.equal(guidance.statusKey, "needs_decision");
  assert.equal(guidance.title, "Workflow budget reached");
  assert.equal(guidance.primaryAction, "view-task-progress");
  assert.equal(guidance.decisionKind, "budget_limit");
});

test("active DAG outranks old completed or blocked conversation state while real approvals stay actionable", () => {
  for (const status of ["completed", "failed", "waiting_human"]) {
    const active = detail({ session: { status }, agent_dag: { dag_id: "active", status: "running" },
      latest_run: { status: "completed" }, agent_delegations: [{ status: "completed" }],
      task_checkpoint: { status: "waiting_human", provider_state: { completion_contract: { status: "blocked" } } } });
    assert.equal(deriveTaskGuidance(active).statusKey, "in_progress");
    assert.equal(deriveTaskGuidance({ ...active, pending_approvals: [{}] }).statusKey, "needs_decision");
  }
});

test("a current DAG authorization gate takes precedence over an old failed main reply and queued summary", () => {
  const current = detail({
    session: { session_id: "parent", status: "draft" },
    task_checkpoint: { status: "failed", last_error_code: "conversation_invalid_approval_claim" },
    agent_dag: { dag_id: "dag-current", status: "waiting_human", blocking_reason: { message: "Authorize sandbox writes for the summary." } },
    agent_delegations: [{ status: "completed" }, { status: "queued" }],
    agent_dag_gates: [{ dag_id: "dag-current", gate_id: "write-gate", status: "pending", category: "workspace_authorization" }],
  });
  const guidance = deriveTaskGuidance(current);
  assert.equal(guidance.statusKey, "needs_decision");
  assert.equal(guidance.primaryAction, "review-task-gate");
  assert.match(guidance.detail, /sandbox writes/);
  const unrelated = deriveTaskGuidance({ ...current, agent_dag_gates: [{ ...current.agent_dag_gates[0], dag_id: "old-dag" }] });
  assert.notEqual(unrelated.primaryAction, "review-task-gate");
});

test("a saved conversation resumes through guidance without inventing an Inbox decision", () => {
  const paused = detail({
    session: { session_id: "paused", status: "waiting_human" },
    task_checkpoint: { status: "resumable", reason: "manual_interrupt" },
  });
  assert.equal(deriveTaskGuidance(paused).primaryAction, "resume-task-checkpoint");
  assert.equal(deriveTaskGuidance(paused).statusLabel, "Paused");
  assert.equal(deriveTaskGuidance({ ...paused, pending_approvals: [{}] }).primaryAction, "open-task-inbox");
  const completed = { ...paused, agent_dag: { dag_id: "completed", status: "completed", nodes: [] } };
  assert.notEqual(deriveTaskGuidance(completed).primaryAction, "resume-task-checkpoint");
  assert.notEqual(deriveTaskGuidance({ ...paused, session: { ...paused.session, status: "cancelled" } }).primaryAction, "resume-task-checkpoint");
});

test("a new checkpoint owns recovery after a completed DAG without bypassing current execution or review boundaries", () => {
  const current = detail({
    session: { session_id: "followup", status: "completed" },
    agent_dag: { dag_id: "old", session_id: "followup", status: "completed", source_message_id: "old-user", updated_at: "2026-10-09T01:00:00Z" },
    latest_run: { status: "completed" },
    agent_delegations: [{ status: "completed" }],
    mission_spec_contract: { executionContract: { status: "awaiting_acceptance" } },
    task_checkpoint: { session_id: "followup", status: "resumable", source_user_message_id: "new-user", created_at: "2026-10-09T02:00:00Z" },
  });
  for (const last_error_code of ["conversation_manual_interrupt", "conversation_provider_timeout", "conversation_provider_http_error"]) {
    current.task_checkpoint.last_error_code = last_error_code;
    assert.equal(deriveTaskGuidance(current).primaryAction, "resume-task-checkpoint");
    assert.equal(deriveTaskGuidance(structuredClone(current)).statusKey, "paused");
  }
  const checkpoint = current.task_checkpoint;
  for (const overrides of [
    { source_user_message_id: "old-user" },
    { created_at: "2026-10-09T00:00:00Z" },
    { session_id: "foreign" },
  ]) {
    assert.notEqual(deriveTaskGuidance({ ...current, task_checkpoint: { ...checkpoint, ...overrides } }).primaryAction, "resume-task-checkpoint");
  }
  assert.equal(deriveTaskGuidance(current, { activeConversation: true }).statusKey, "in_progress");
  for (const status of ["paused", "running", "waiting_human", "failed", "cancelled"]) {
    assert.notEqual(deriveTaskGuidance({ ...current, agent_dag: { ...current.agent_dag, status } }).primaryAction, "resume-task-checkpoint");
  }
  for (const status of ["failed", "cancelled"]) {
    assert.notEqual(deriveTaskGuidance({ ...current, session: { ...current.session, status } }).primaryAction, "resume-task-checkpoint");
  }
  assert.notEqual(deriveTaskGuidance({ ...current, pending_approvals: [{}] }).primaryAction, "resume-task-checkpoint");
  assert.notEqual(deriveTaskGuidance({ ...current, pending_human_inputs: [{}] }).primaryAction, "resume-task-checkpoint");
  assert.notEqual(deriveTaskGuidance({ ...current, workspace_change_set: { status: "pending" } }).primaryAction, "resume-task-checkpoint");
  current.session.status = "waiting_human";
  checkpoint.status = "in_progress";
  assert.equal(deriveTaskGuidance(current).statusKey, "in_progress");
  checkpoint.status = "completed";
  assert.equal(deriveTaskGuidance(current).statusKey, "completed");
});

test("historical verification stays intact while a newer interrupted turn owns Continue", () => {
  const current = detail({
    session: { session_id: "followup", status: "waiting_human" },
    agent_dag: { dag_id: "old", session_id: "followup", status: "completed", source_message_id: "old-user", updated_at: "2026-10-09T11:29:57.793Z" },
    mission_spec_contract: { executionContract: { status: "awaiting_acceptance" } },
    agent_delegations: [
      { dag_id: "old", node_id: "gate", status: "completed", acceptance_result: { status: "pending" } },
      { dag_id: "old", node_id: "reviewer", status: "completed", acceptance_result: { status: "verified" } },
    ],
    task_checkpoint: { session_id: "followup", status: "resumable", reason: "manual_interrupt", source_user_message_id: "new-user", created_at: "2026-10-09T11:30:00.671Z" },
  });
  const original = structuredClone(current);
  assert.equal(deriveTaskGuidance(current).primaryAction, "resume-task-checkpoint");
  assert.deepEqual(current, original);
  for (const overrides of [
    { source_user_message_id: "old-user" },
    { created_at: "2026-10-09T11:29:50Z" },
    { session_id: "foreign" },
  ]) {
    const guidance = deriveTaskGuidance({ ...current, task_checkpoint: { ...current.task_checkpoint, ...overrides } });
    assert.equal(guidance.phase, "verification");
    assert.equal(guidance.primaryAction, "view-task-progress");
  }
  assert.equal(deriveTaskGuidance({ ...current, agent_dag: { ...current.agent_dag, source_message_id: null } }).primaryAction, "resume-task-checkpoint");
});

test("checkpoint status takes precedence over stale task-state projections", () => {
  const cases = [
    {
      name: "failed checkpoint",
      input: detail({
        session: { status: "waiting_human" },
        workspace_state: { stage: "understand", needs_confirmation: true },
        pending_approvals: [{ approval_id: "stale-approval" }],
        task_checkpoint: { status: "failed", detail: "Provider rejected the request." },
      }),
      expected: { phase: "recovery", statusLabel: "Failed", tone: "danger" },
    },
    {
      name: "resumable checkpoint",
      input: detail({
        session: { status: "waiting_human" },
        workspace_state: { stage: "understand" },
        task_checkpoint: { status: "resumable", reason: "manual_interrupt" },
      }),
      expected: { phase: "paused", statusLabel: "Paused", tone: "warn" },
    },
    {
      name: "blocked checkpoint",
      input: detail({
        session: { status: "waiting_human" },
        task_checkpoint: { status: "waiting_human", provider_state: { completion_contract: { status: "blocked" } } },
      }),
      expected: { phase: "decision", statusLabel: "Needs your decision", tone: "warn" },
    },
    {
      name: "plan confirmation",
      input: detail({
        session: { status: "waiting_human" },
        workspace_state: { stage: "confirm", needs_confirmation: true },
      }),
      expected: { phase: "decision", statusLabel: "Needs your decision", tone: "warn" },
    },
    {
      name: "new active turn after a failed checkpoint",
      input: detail({
        session: { status: "running" },
        task_checkpoint: { status: "failed" },
      }),
      expected: { phase: "running", statusLabel: "In progress", tone: "info" },
    },
    {
      name: "new active turn after a completed checkpoint",
      input: detail({
        session: { status: "running" },
        latest_run: { status: "completed" },
        task_checkpoint: { status: "completed", provider_state: { completion_contract: { status: "satisfied" } } },
      }),
      expected: { phase: "running", statusLabel: "In progress", tone: "info" },
    },
    {
      name: "current completed DAG awaiting acceptance",
      input: detail({
        session: { status: "completed" },
        task_checkpoint: { status: "failed" },
        mission_spec_contract: { executionContract: { status: "awaiting_acceptance" } },
        agent_dag: { dag_id: "current", status: "completed", nodes: [{ node_id: "worker", status: "completed" }] },
        agent_delegations: [{ dag_id: "current", node_id: "worker", status: "completed", acceptance_result: { status: "pending" } }],
      }),
      expected: { phase: "verification", statusLabel: "Needs your decision", tone: "warn" },
    },
  ];

  for (const { name, input, expected } of cases) {
    const guidance = deriveTaskGuidance(input);
    for (const [key, value] of Object.entries(expected)) assert.equal(guidance[key], value, name);
  }
});

test("historical planning-contract failure is shown as a recoverable decision", () => {
  const guidance = deriveTaskGuidance(detail({
    session: { status: "failed" },
    task_checkpoint: {
      status: "failed",
      last_error_code: "conversation_dag_proposal_required",
      next_action: "Review the planning blocker and retry or switch models.",
    },
  }));
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.statusLabel, "Needs your decision");
  assert.equal(guidance.tone, "warn");
  assert.equal(guidance.primaryAction, "review-task-conversation");
  assert.equal(guidance.primaryLabel, "Review blocker");
  assert.equal(guidance.decisionKind, "planning_contract");
});

test("task guidance prioritizes blocking human decisions", () => {
  const guidance = deriveTaskGuidance(
    detail({
      pending_approvals: [{ approval_id: "approval-1" }],
      latest_run: { status: "running" },
    }),
  );
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.primaryAction, "open-task-inbox");
  assert.equal(guidance.signals[1].value, "1");
});

test("a blocked completion contract without an approval shows the actual blocker instead of Start work or an empty Inbox", () => {
  const reason = "The selected Agent cannot write salary_report_2025.md. Choose an authorized writer Agent.";
  for (const status of ["waiting_human", "ready"]) {
    const blocked = detail({
      session: { status },
      task_checkpoint: { status: "waiting_human", provider_state: { completion_contract: { status: "blocked", reason } } },
    });
    const guidance = deriveTaskGuidance(blocked);
    assert.equal(guidance.statusLabel, "Needs your decision");
    assert.equal(guidance.tone, "warn");
    assert.equal(guidance.detail, reason);
    assert.equal(guidance.primaryAction, "review-task-conversation");
    assert.equal(guidance.primaryLabel, "Review blocker");
    assert.equal(guidance.signals[0].value, "Blocked");
    assert.equal(guidance.signals[1].value, "None");
    blocked.pending_approvals = [{ approval_id: "real-approval" }];
    assert.equal(deriveTaskGuidance(blocked).primaryAction, "open-task-inbox", "a real approval retains its own resolution entry");
  }
  assert.equal(deriveTaskGuidance(detail({ session: { status: "ready" }, messages: [{ content: { text: "The Agent cannot write a file." } }] })).primaryAction, "start-task-work", "prose alone is not a control signal");
});

test("a failed Desktop authorization reviews its persisted blocker without opening an empty Inbox", () => {
  const nextAction = "Open this Task in My Mate Desktop, review its authorization, then explicitly retry. No action was executed.";
  const blocked = detail({
    session: { status: "waiting_human", metadata: { latest_orchestrator_intent: "desktop_authorization_required" } },
    task_checkpoint: {
      status: "waiting_human", reason: "waiting_approval", next_action: nextAction,
      last_error_code: "desktop_client_required", provider_state: null,
    },
    conversation_actions: [{ tool_name: "artifact_worker_run", status: "failed", error_code: "desktop_client_required" }],
  });
  const guidance = deriveTaskGuidance(blocked);
  assert.equal(guidance.title, "Desktop authorization required");
  assert.equal(guidance.detail, nextAction);
  assert.equal(guidance.primaryAction, "review-task-conversation");
  assert.equal(guidance.primaryLabel, "Review blocker");
  assert.equal(guidance.decisionKind, "desktop_authorization");
  assert.equal(guidance.signals[1].value, "None");
  assert.equal(deriveTaskGuidance({ ...blocked, pending_approvals: [{ approval_id: "actual-approval" }] }).primaryAction, "open-task-inbox");
  assert.equal(deriveTaskGuidance({ ...blocked, pending_human_inputs: [{ input_request_id: "actual-input" }] }).primaryAction, "open-task-inbox");
  assert.notEqual(deriveTaskGuidance({ ...blocked, task_checkpoint: { status: "completed" } }).decisionKind, "desktop_authorization", "stale session metadata does not invent a current blocker");
  assert.notEqual(deriveTaskGuidance(blocked, { activeConversation: true }).decisionKind, "desktop_authorization", "an active retry is not presented as the previous blocker");
});

test("task guidance projects a persisted DAG Proposal confirmation into the page status", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      workspace_state: {
        stage: "confirm",
        needs_confirmation: true,
        next_recommended_action: "confirm",
        next_recommended_detail: "Review and confirm DAG Proposal prop-review before execution.",
      },
    }),
  );
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.tone, "warn");
  assert.equal(guidance.statusLabel, "Needs your decision");
  assert.equal(guidance.title, "Execution plan needs your review");
  // Internal Proposal ids stay out of user copy (docs/146 U-12).
  assert.doesNotMatch(guidance.detail, /prop-review|DAG Proposal/);
  assert.equal(guidance.detail, "Check the steps and who does them, then approve to start.");
  assert.equal(guidance.primaryAction, "review-task-plan");
  assert.equal(guidance.primaryLabel, "Review plan");
});

test("task guidance exposes Reviewer rejection recovery without sending users to an empty Inbox", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      agent_dag: {
        dag_id: "dag-review-rejected",
        status: "waiting_human",
        nodes: [{
          node_id: "review",
          role: "reviewer",
          status: "blocked",
          metadata: {
            review_verdict: "rejected",
            review: {
              issues: ["A diagnosis cites the wrong upstream evidence."],
              required_revisions: ["Correct the evidence reference and lower the confidence level."],
            },
          },
        }],
      },
      agent_delegations: [{ node_id: "review", status: "blocked" }],
      agent_dag_retry: {
        retryable: true,
        reason_code: null,
        reason: "The reviewed material can still be revised.",
        recovery_node_ids: ["work", "review"],
      },
    }),
  );
  assert.equal(guidance.phase, "recovery");
  assert.equal(guidance.primaryAction, "retry-task-agent-dag");
  assert.equal(guidance.primaryLabel, "Revise and retry");
  assert.match(guidance.detail, /Correct the evidence reference/);
});

test("task guidance does not offer a no-change Reviewer retry after revision limits are exhausted", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      agent_dag: {
        dag_id: "dag-review-exhausted",
        status: "waiting_human",
        nodes: [{
          node_id: "review",
          role: "reviewer",
          status: "blocked",
          metadata: {
            review_verdict: "rejected",
            review: { required_revisions: ["Provide live-source evidence."] },
          },
        }],
      },
      agent_delegations: [{ node_id: "review", status: "blocked" }],
      agent_dag_retry: {
        retryable: false,
        reason_code: "agent_dag_retry_no_material_change",
        reason: "Upstream work has reached its revision limit, so another review would use unchanged material.",
        recovery_node_ids: [],
      },
    }),
  );
  assert.equal(guidance.phase, "recovery");
  assert.equal(guidance.primaryAction, "review-task-recovery");
  assert.equal(guidance.primaryLabel, "Review blocker");
  assert.match(guidance.detail, /unchanged material/);
});

test("task guidance treats a pending Conversation Change Set as a review decision", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      workspace_change_set: {
        change_set_id: "change-set-1",
        status: "pending",
        changes: [
          { relative_path: "src/index.ts", kind: "modified" },
          { relative_path: "src/new.ts", kind: "added" },
        ],
      },
    }),
  );
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.decisionKind, "delivery_review");
  // docs/146 U-24: sandbox changes wait for the user without blocking the Task.
  assert.equal(guidance.statusLabel, "Changes ready to apply");
  assert.equal(guidance.tone, "info");
  assert.equal(guidance.primaryAction, "review-task-workspace-change");
  assert.equal(guidance.primaryLabel, "Review changes");
  assert.equal(guidance.signals[1].value, "1");
  assert.equal(guidance.signals[2].value, "2");
});

test("provider retry exhaustion is reported as Failed instead of Awaiting confirmation", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      pending_approvals: [{ approval_id: "provider-retry" }],
      task_checkpoint: {
        status: "failed",
        reason: "resume_limit",
        detail: "The bounded automatic resume budget was exhausted.",
        next_action: "Review the partial result and explicitly retry with new guidance.",
      },
    }),
  );
  assert.equal(guidance.phase, "recovery");
  assert.equal(guidance.statusLabel, "Failed");
  assert.equal(guidance.primaryAction, "review-task-recovery");
  assert.match(guidance.detail, /resume budget/);
});

test("a failed checkpoint uses the current DAG's retryable recovery plan", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "failed" },
      task_checkpoint: {
        status: "failed",
        detail: "The previous attempt stopped before completion.",
      },
      agent_dag: {
        dag_id: "dag-retry",
        status: "failed",
        nodes: [{ status: "failed" }, { status: "skipped" }],
      },
      agent_delegations: [{ status: "failed" }, { status: "skipped" }],
      agent_dag_retry: {
        retryable: true,
        reason: "Retry will recover failed or blocked nodes.",
        recovery_node_ids: ["failed", "blocked"],
      },
    }),
  );
  assert.equal(guidance.phase, "recovery");
  assert.equal(guidance.statusLabel, "Failed");
  assert.equal(guidance.primaryAction, "retry-task-agent-dag");
  assert.equal(guidance.primaryLabel, "Retry workflow");
  assert.match(guidance.detail, /previous attempt/);
});

test("a failed checkpoint does not offer retry when its DAG plan is not retryable", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "failed" },
      task_checkpoint: { status: "failed" },
      agent_dag: { dag_id: "dag-no-retry", status: "failed", nodes: [{ status: "failed" }] },
      agent_dag_retry: { retryable: false, recovery_node_ids: [] },
    }),
  );
  assert.equal(guidance.statusLabel, "Failed");
  assert.equal(guidance.primaryAction, "review-task-recovery");
  assert.equal(guidance.primaryLabel, "Review failure");
});

test("a stale retryable plan without a current DAG does not expose retry", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "failed" },
      task_checkpoint: { status: "failed" },
      agent_dag_retry: { retryable: true, recovery_node_ids: ["old-node"] },
    }),
  );
  assert.equal(guidance.primaryAction, "review-task-recovery");
  assert.equal(guidance.primaryLabel, "Review failure");
});

test("a pending current-DAG dispatch receipt outranks old failure evidence", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      task_checkpoint: {
        status: "failed",
        detail: "An older attempt stopped before producing a verifiable result.",
      },
      agent_dag: {
        dag_id: "dag-receipt",
        status: "waiting_human",
        nodes: [{ status: "failed" }, { status: "waiting_human" }],
      },
      agent_delegations: [{ status: "failed" }, { status: "blocked" }],
      agent_dag_gates: [{ dag_id: "dag-receipt", status: "pending", category: "dispatch_receipt" }],
    }),
  );
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.tone, "warn");
  assert.equal(guidance.statusLabel, "Needs your decision");
  assert.equal(guidance.stage.id, "run");
  assert.equal(guidance.primaryAction, "review-task-receipt");
  assert.equal(guidance.primaryLabel, "Review recovery");
  assert.equal(guidance.signals[0].value, "Needs your decision");
  assert.equal(guidance.signals[1].value, "1");
  assert.match(guidance.detail, /no verifiable result/);
});

test("an unrelated dispatch receipt does not override current-DAG failure recovery", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      task_checkpoint: { status: "failed" },
      agent_dag: { dag_id: "dag-current", status: "waiting_human", nodes: [{ status: "failed" }] },
      agent_dag_gates: [{ dag_id: "dag-old", status: "pending", category: "dispatch_receipt" }],
    }),
  );
  assert.equal(guidance.phase, "recovery");
  assert.equal(guidance.statusLabel, "Failed");
});

test("terminal DAG failure outranks stale pending decisions and offers retry", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "failed" },
      pending_approvals: [{ approval_id: "stale-proposal-decision" }],
      agent_dag: { dag_id: "dag-lease-lost", status: "failed", nodes: [] },
      agent_dag_retry: {
        retryable: true,
        reason: "The failed node can resume from its durable checkpoint.",
        recovery_node_ids: ["research"],
      },
    }),
  );
  assert.equal(guidance.phase, "recovery");
  assert.equal(guidance.statusLabel, "Failed");
  assert.equal(guidance.primaryAction, "retry-task-agent-dag");
  assert.equal(guidance.primaryLabel, "Retry workflow");
  assert.match(guidance.detail, /durable checkpoint/);
});

test("task guidance keeps generated file review inside the Task", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "waiting_human" },
      workspace_change_set: {
        change_set_id: "change-set-artifact",
        origin: "artifact",
        status: "pending",
        changes: [
          { relative_path: "outputs/report.docx", kind: "added" },
          { relative_path: "outputs/report.pdf", kind: "added" },
        ],
      },
    }),
  );
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.primaryAction, "review-task-results");
  assert.equal(guidance.primaryLabel, "Preview files");
  assert.equal(guidance.statusLabel, "Changes ready to apply");
  assert.equal(guidance.signals[2].value, "2");
});

test("new conversational documents invite content preview while source edits keep review", () => {
  const changeSet = { change_set_id: "report", origin: "conversation", status: "pending",
    changes: [{ relative_path: "四城市调研.md", kind: "added" }] };
  const generated = deriveTaskGuidance(detail({ workspace_change_set: changeSet }));
  assert.equal(generated.primaryAction, "review-task-results");
  assert.match(generated.detail, /Preview the generated files/u);
  assert.doesNotMatch(generated.detail, /Diff|Change Set/u);
  for (const changes of [
    [{ relative_path: "四城市调研.md", kind: "modified" }],
    [{ relative_path: "src/app.js", kind: "added" }],
    [{ relative_path: "report.md", kind: "deleted" }],
  ]) {
    const edited = deriveTaskGuidance(detail({ workspace_change_set: { ...changeSet, changes } }));
    assert.equal(edited.primaryAction, "review-task-workspace-change");
    assert.match(edited.detail, /each reply adds to the same review[\s\S]*Apply them to your Workspace/u);
  }
});

test("task guidance presents active execution as supervised progress", () => {
  const guidance = deriveTaskGuidance(
    detail({
      latest_run: { status: "running" },
      workspace_state: { latest_run_summary: "Two of four work packages are complete." },
    }),
  );
  assert.equal(guidance.phase, "running");
  assert.equal(guidance.stage.id, "run");
  assert.equal(guidance.primaryAction, "view-task-progress");
  assert.match(guidance.detail, /Two of four/);
});

test("task guidance leads completed tasks with returned results", () => {
  const guidance = deriveTaskGuidance(
    detail({
      latest_run: { status: "completed" },
      artifacts: [{ artifact_id: "artifact-1" }, { artifact_id: "artifact-2" }],
    }),
  );
  assert.equal(guidance.phase, "result");
  assert.equal(guidance.statusLabel, "Completed");
  assert.equal(guidance.primaryAction, "review-task-results");
  assert.match(guidance.title, /2 results/);
});

test("task guidance closes a satisfied direct checkpoint without inventing a DAG", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: {
        status: "draft",
        metadata: {
          orchestration_decision: { mode: "direct", requires_dag: false },
        },
      },
      workspace_state: { stage: "understand" },
      task_checkpoint: {
        status: "completed",
        provider_state: { completion_contract: { status: "satisfied" } },
      },
      task_guide: [{ step_id: "direct-objective", status: "completed" }],
    }),
  );
  assert.equal(guidance.phase, "result");
  assert.equal(guidance.statusLabel, "Completed");
  assert.equal(guidance.primaryAction, "review-task-evidence");
});

test("task guidance counts a published artifact file only once", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "completed" },
      latest_run: { status: "completed" },
      artifacts: [{ artifact_id: "artifact-pdf", name: "solar-terms.pdf" }],
      workspace_files: [{
        relative_path: "outputs/solar-terms.pdf",
        kind: "added",
        status: "applied",
        origin: "artifact",
        change_set_id: "change-set-pdf",
      }],
    }),
  );
  assert.equal(guidance.title, "1 result is ready");
  assert.equal(guidance.stage.id, "done");
  assert.equal(guidance.signals[2].value, "1");
});

test("task guidance counts the same final Workspace files as Workboard", () => {
  const guidance = deriveTaskGuidance(
    detail({
      session: { status: "completed" },
      latest_run: { status: "completed" },
      workspace_change_sets: [
        {
          change_set_id: "change-set-1",
          status: "applied",
          changes: [
            { relative_path: "index.html", kind: "added" },
            { relative_path: "src/app.js", kind: "added" },
          ],
        },
        {
          change_set_id: "change-set-2",
          status: "applied",
          changes: [
            { relative_path: "src/app.js", kind: "modified" },
            { relative_path: "src/style.css", kind: "added" },
          ],
        },
      ],
    }),
  );
  assert.equal(guidance.title, "3 results are ready");
  assert.equal(guidance.signals[2].value, "3");
});

test("task guidance refreshes stale routes before execution", () => {
  const guidance = deriveTaskGuidance(
    detail({
      mission_spec: { route: { stale: true } },
    }),
  );
  assert.equal(guidance.phase, "prepare");
  assert.equal(guidance.primaryAction, "refresh-task-plan");
  assert.match(taskGuidanceDirective(guidance.primaryAction), /Revise the plan/);
});

test("task guidance exposes one recommended start action for ready tasks", () => {
  const guidance = deriveTaskGuidance(detail());
  assert.equal(guidance.phase, "ready");
  assert.equal(guidance.primaryAction, "start-task-work");
  assert.match(taskGuidanceDirective(guidance.primaryAction), /Run this task/);
});

test("a confirmed Proposal projects Start workflow as the unique Next action", () => {
  const guidance = deriveTaskGuidance(
    detail({ agent_dag: { status: "ready" } }),
    { proposalStatus: "confirmed" },
  );
  assert.equal(guidance.phase, "ready");
  assert.equal(guidance.primaryAction, "launch-proposal-run");
  assert.equal(guidance.primaryLabel, "Start workflow");
});

test("task guidance keeps an understanding-stage task in conversation", () => {
  const guidance = deriveTaskGuidance(
    detail({ workspace_state: { stage: "understand" } }),
  );
  assert.equal(guidance.phase, "clarify");
  assert.equal(guidance.primaryAction, "review-task-conversation");
  assert.equal(guidance.signals[0].value, "Clarifying");
});

test("task guidance surfaces transition failures without inventing success", () => {
  const guidance = deriveTaskGuidance(
    detail({
      messages: [
        {
          role: "orchestrator",
          content: { failed_transition: "run", error_code: "run_validation_failed" },
        },
      ],
    }),
  );
  assert.equal(guidance.phase, "prepare");
  assert.equal(guidance.primaryAction, "review-task-conversation");
  assert.match(guidance.detail, /run validation failed/);
});

test("review-first autonomy replaces execution with plan review", () => {
  const guidance = deriveTaskGuidance(detail(), { autonomyMode: "review_first" });
  assert.equal(guidance.primaryAction, "review-task-plan");
  assert.equal(guidance.statusLabel, "Needs your decision");
});

test("unchecked completed results recommend one quality action", () => {
  const guidance = deriveTaskGuidance(
    detail({ latest_run: { run_id: "run-quality", status: "completed" }, artifacts: [{ artifact_id: "artifact-1" }] }),
    { quality: { state: "unchecked" } },
  );
  assert.equal(guidance.primaryAction, "check-task-quality");
  assert.equal(guidance.primaryLabel, "Check quality");
  assert.equal(guidance.actionTone, "secondary");
  assert.equal(guidance.statusLabel, "Completed");
  assert.equal(guidance.stage.id, "done");
  assert.match(guidance.detail, /does not block delivery/);
});

test("completed delegated responses without a legacy Run do not offer an unavailable quality check", () => {
  const current = detail({ session: { status: "completed" }, agent_dag: { dag_id: "delegated", status: "completed" },
    task_checkpoint: { status: "completed", provider_state: { completion_contract: { status: "satisfied" } } } });
  const guidance = deriveTaskGuidance(current, { quality: { state: "unchecked" } });
  assert.equal(guidance.primaryAction, "review-task-conversation");
  assert.equal(guidance.primaryLabel, "Review response");
  assert.equal(guidance.statusLabel, "Completed");
  assert.doesNotMatch(guidance.detail, /quality check is available/iu);
  current.selected_run_id = "run-quality";
  assert.equal(deriveTaskGuidance(current, { quality: { state: "unchecked" } }).primaryAction, "check-task-quality");
});

test("completed results require human quality review only for review or partial evidence", () => {
  for (const state of ["review", "partial"]) {
    const guidance = deriveTaskGuidance(
      detail({ latest_run: { status: "completed" }, artifacts: [{ artifact_id: "artifact-1" }] }),
      { quality: { state } },
    );
    assert.equal(guidance.statusLabel, "Needs your decision");
    assert.equal(guidance.primaryAction, "review-task-evidence");
    assert.equal(guidance.stage.id, "review");
  }
});

test("trusted completed results use the explicit Completed label", () => {
  const guidance = deriveTaskGuidance(
    detail({ latest_run: { status: "completed" }, artifacts: [{ artifact_id: "artifact-1" }] }),
    { quality: { state: "trusted" } },
  );
  assert.equal(guidance.statusLabel, "Completed");
  assert.equal(guidance.stage.id, "done");
  assert.match(guidance.title, /trusted result/);
});

test("lifecycle progress reports completed DAG steps and active work", () => {
  const guidance = deriveTaskGuidance(detail({
    latest_run: { status: "running" },
    runtime_graph: {
      nodes: [
        { node_id: "plan", status: "completed" },
        { node_id: "frontend", title: "Build frontend", status: "running" },
      ],
    },
  }));
  assert.equal(guidance.progressLabel, "1/2 steps");
  assert.equal(guidance.activeWorkLabel, "Build frontend");
});

test("completed Agent delegations override an idle top-level run", () => {
  const guidance = deriveTaskGuidance(detail({
    latest_run: { status: "idle" },
    workspace_files: [{ relative_path: "web/index.html", kind: "added", status: "applied" }],
    agent_delegations: [
      { node_id: "product", status: "completed" },
      { node_id: "frontend", status: "completed" },
      { node_id: "review", status: "completed" },
    ],
  }));
  assert.equal(guidance.phase, "result");
  assert.equal(guidance.stage.id, "done");
  assert.equal(guidance.statusLabel, "Completed");
  assert.equal(guidance.progressLabel, "3/3 steps");
});

test("active Agent delegation overrides an idle top-level run", () => {
  const guidance = deriveTaskGuidance(detail({
    latest_run: { status: "idle" },
    agent_delegations: [
      { node_id: "product", status: "completed" },
      { node_id: "frontend", title: "Build frontend", status: "running" },
    ],
  }));
  assert.equal(guidance.phase, "running");
  assert.equal(guidance.stage.id, "run");
  assert.equal(guidance.progressLabel, "1/2 steps");
  assert.equal(guidance.activeWorkLabel, "Build frontend");
});

test("repair guidance overrides a routine ready action", () => {
  const guidance = deriveTaskGuidance(detail(), {
    repair: {
      title: "Verify a model before starting work",
      detail: "Verify one model connection.",
      action: "open-task-settings",
      actionLabel: "Verify model",
    },
  });
  assert.equal(guidance.phase, "prepare");
  assert.equal(guidance.primaryAction, "open-task-settings");
});

test("one Task-level status vocabulary: every guidance label comes from the shared set (docs/146 U-01)", async () => {
  const { USER_TASK_STATUS } = await import("../src/task-status-vocabulary.js");
  const allowed = new Set(Object.values(USER_TASK_STATUS).map((status) => status.label));
  const fixtures = [
    detail({ session: { status: "waiting_human" }, workspace_state: { stage: "confirm", needs_confirmation: true } }),
    detail({ session: { status: "running" } }),
    detail({ session: { status: "failed" }, task_checkpoint: { status: "failed" } }),
    detail({ latest_run: { status: "completed" }, artifacts: [{ artifact_id: "a" }] }),
    detail({ session: { status: "waiting_human" }, pending_approvals: [{ approval_id: "x" }] }),
  ];
  for (const fixture of fixtures) {
    const guidance = deriveTaskGuidance(fixture);
    assert.ok(allowed.has(guidance.statusLabel), guidance.statusLabel);
  }
});

test("a first reply that only asks the user a question reads Waiting for your reply (docs/146 U-01)", () => {
  const guidance = deriveTaskGuidance(detail({
    session: { status: "completed" },
    task_checkpoint: { status: "completed", provider_state: { completion_contract: { status: "satisfied", awaiting_user_reply: true } } },
  }));
  assert.equal(guidance.statusLabel, "Waiting for your reply");
  assert.equal(guidance.primaryLabel, "Reply");
});

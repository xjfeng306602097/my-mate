import test from "node:test";
import assert from "node:assert/strict";

import { deriveTaskGuidance, taskGuidanceDirective } from "../src/task-guidance-model.js";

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
  };
}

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
    detail({ latest_run: { status: "completed" }, artifacts: [{ artifact_id: "artifact-1" }] }),
    { quality: { state: "unchecked" } },
  );
  assert.equal(guidance.primaryAction, "check-task-quality");
  assert.equal(guidance.primaryLabel, "Check quality");
  assert.equal(guidance.actionTone, "secondary");
  assert.equal(guidance.statusLabel, "Completed");
  assert.equal(guidance.stage.id, "done");
  assert.match(guidance.detail, /does not block delivery/);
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

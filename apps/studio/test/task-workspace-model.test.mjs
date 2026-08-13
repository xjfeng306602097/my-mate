import assert from "node:assert/strict";
import test from "node:test";
import {
  agentDagGateResolutionPayload,
  agentStepInspectionPresentation,
  buildTaskWorkflowGraph,
  buildTaskRunbook,
  buildConversationExecutionCards,
  clampTaskRailWidth,
  canPreviewAppliedWorkspaceHtml,
  conversationMessageIdentity,
  conversationTurnStatusPresentation,
  dagProposalReviewPresentation,
  effectiveAgentDelegationForInspection,
  effectiveAgentDelegationStatus,
  groupAgentOutputs,
  groupTaskOutputs,
  hasTaskBreakdown,
  isCurrentConversationRequestEvent,
  mergeAgentDelegationSnapshots,
  normalizeGuideSteps,
  pendingAgentDagGateForStep,
  preferredDagProposalId,
  proposalConfirmationErrorPresentation,
  resolveAgentDelegationForNode,
  runtimeFactsSummary,
  shouldMountTaskPreview,
  shouldStickConversationToLatest,
  taskProgressPresentation,
  taskResultPresentation,
  taskContextPreviewTarget,
  taskWorkspaceCenterMode,
  taskWorkspaceDefaultRailTab,
  taskWorkspaceRailTabs,
  upsertTaskInventoryMission,
} from "../src/task-workspace-model.js";

test("main Conversation execution cards project DAG nodes and preserve Agent drill-down identity", () => {
  const cards = buildConversationExecutionCards({
    session: { session_id: "parent" },
    agent_dag: {
      dag_id: "dag-1",
      nodes: [
        { node_id: "collect-a", kind: "agent_task", name: "Collect A", status: "running", binding_snapshot: { agent_name: "Researcher", model: "model-a" } },
        { node_id: "review", kind: "reviewer", name: "Review", status: "queued", binding_snapshot: { agent_name: "Reviewer", model: "model-r" } },
        { node_id: "join", kind: "join", name: "Join", status: "queued" },
      ],
    },
    agent_delegations: [{ node_id: "collect-a", agent_name: "Researcher", status: "running", agent_run_id: "run-a", latest_summary: "Reading sources" }],
  });
  assert.deepEqual(cards.map((card) => [card.key, card.status]), [["dag-1:collect-a", "working"], ["dag-1:review", "queued"]]);
  assert.equal(cards[0].clickable, true);
  assert.equal(cards[1].clickable, false);
});

test("multi-DAG compatibility projection shows every parallel Agent without node-id collisions", () => {
  const detail = {
    agent_dag: { dag_id: "dag-a", nodes: [{ node_id: "research", kind: "agent_task", name: "Domestic", status: "running" }] },
    agent_dags: [
      { dag_id: "dag-a", nodes: [{ node_id: "research", kind: "agent_task", name: "Domestic", status: "running", depends_on: [] }] },
      { dag_id: "dag-b", nodes: [{ node_id: "research", kind: "agent_task", name: "Global", status: "queued", depends_on: [] }] },
      { dag_id: "dag-c", nodes: [{ node_id: "research", kind: "agent_task", name: "Trends", status: "completed", depends_on: [] }] },
    ],
    task_guide: [
      { dag_id: "dag-a", step_id: "research", title: "Domestic", status: "working" },
      { dag_id: "dag-b", step_id: "research", title: "Global", status: "queued" },
      { dag_id: "dag-c", step_id: "research", title: "Trends", status: "completed" },
    ],
    agent_delegations: [
      { dag_id: "dag-a", node_id: "research", status: "running", agent_run_id: "run-a" },
      { dag_id: "dag-b", node_id: "research", status: "accepted", agent_run_id: "run-b" },
      { dag_id: "dag-c", node_id: "research", status: "completed", agent_run_id: "run-c" },
    ],
  };

  const graph = buildTaskWorkflowGraph(detail);
  assert.equal(graph.levels.length, 1);
  assert.deepEqual(graph.levels[0].map((step) => step.graph_id), ["dag-a:research", "dag-b:research", "dag-c:research"]);
  assert.deepEqual(buildConversationExecutionCards(detail).map((card) => [card.key, card.status]), [
    ["dag-a:research", "working"],
    ["dag-b:research", "queued"],
    ["dag-c:research", "completed"],
  ]);
});

test("Agent inspection resolves the exact DAG and sibling node without reusing another conversation", () => {
  const detail = {
    agent_dag: {
      dag_id: "dag-parent",
      nodes: [
        { node_id: "research-domestic", kind: "agent_task", name: "Domestic", status: "completed" },
        { node_id: "research-international", kind: "agent_task", name: "International", status: "completed" },
        { node_id: "review-product", kind: "reviewer", name: "Product review", status: "completed" },
      ],
    },
    agent_delegations: [
      { dag_id: "dag-parent", node_id: "research-domestic", child_session_id: "session-domestic", agent_run_id: "run-domestic" },
      { dag_id: "dag-child", node_id: "review-product", child_session_id: "session-child-review", agent_run_id: "run-child-review" },
      { dag_id: "dag-parent", node_id: "research-international", child_session_id: "session-international", agent_run_id: "run-international" },
      { dag_id: "dag-parent", node_id: "review-product", child_session_id: "session-product-review", agent_run_id: "run-product-review" },
    ],
  };

  const cards = buildConversationExecutionCards(detail);
  assert.deepEqual(cards.map((card) => [card.dagId, card.nodeId, card.childSessionId]), [
    ["dag-parent", "research-domestic", "session-domestic"],
    ["dag-parent", "research-international", "session-international"],
    ["dag-parent", "review-product", "session-product-review"],
  ]);
  assert.equal(resolveAgentDelegationForNode(detail, { dagId: "dag-parent", nodeId: "review-product" })?.child_session_id, "session-product-review");
  assert.equal(resolveAgentDelegationForNode(detail, { dagId: "dag-child", nodeId: "review-product" })?.child_session_id, "session-child-review");
});

test("direct single-Agent execution gets a main-Agent card while streaming", () => {
  const cards = buildConversationExecutionCards({ session: { session_id: "parent" } }, {
    sessionId: "parent",
    requestId: "turn-1",
    model: "model-main",
    userText: "Build the report",
    phase: { summary: "Running tools" },
  });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0], {
    key: "direct:parent:turn-1",
    dagId: "",
    nodeId: "",
    title: "Main Agent",
    objective: "Build the report",
    agentName: "Main Agent",
    model: "model-main",
    role: "orchestrator",
    status: "working",
    summary: "Running tools",
    childSessionId: "",
    clickable: false,
  });
});

function resultDetail({ dagStatus = "completed", stepStatus = "completed", acceptanceStatus = "verified", changeSet = null } = {}) {
  return {
    agent_dag: { dag_id: "dag-result", status: dagStatus, nodes: [{ node_id: "work", name: "Work", status: stepStatus }] },
    agent_delegations: [{ node_id: "work", status: stepStatus, acceptance_result: { status: acceptanceStatus } }],
    workspace_change_set: changeSet,
  };
}

test("task result uses Succeeded, Blocked, Failed, and Awaiting change review truthfully", () => {
  assert.equal(taskResultPresentation(resultDetail()).status, "succeeded");
  assert.equal(taskResultPresentation(resultDetail({ dagStatus: "waiting_human", stepStatus: "blocked" })).status, "blocked");
  assert.equal(taskResultPresentation(resultDetail({ dagStatus: "failed", stepStatus: "failed" })).status, "failed");
  const review = taskResultPresentation(resultDetail({ changeSet: { status: "pending", change_set_id: "change-1" } }));
  assert.equal(review.status, "awaiting_change_review");
  assert.equal(review.canApplyChangeSet, true);
});

test("a completed DAG with pending acceptance is Blocked and cannot apply changes", () => {
  const result = taskResultPresentation(resultDetail({ acceptanceStatus: "pending", changeSet: { status: "pending" } }));
  assert.equal(result.status, "blocked");
  assert.equal(result.canApplyChangeSet, false);
});

test("completed Human Gate and End controls do not require Agent acceptance records", () => {
  const detail = {
    agent_dag: {
      dag_id: "dag-controls",
      status: "completed",
      nodes: [
        { node_id: "worker", name: "Worker", kind: "agent_task", status: "completed" },
        { node_id: "gate", name: "Approval", kind: "human_gate", status: "completed" },
        { node_id: "end", name: "End", kind: "end", status: "completed" },
      ],
    },
    agent_delegations: [
      { node_id: "worker", status: "completed", acceptance_result: { status: "verified" } },
      { node_id: "gate", status: "completed", acceptance_result: { status: "pending" } },
      { node_id: "end", status: "completed", acceptance_result: { status: "pending" } },
    ],
  };
  assert.equal(taskResultPresentation(detail).status, "succeeded");
});

test("a direct Change Set requires a satisfied completion contract", () => {
  const pending = { status: "pending", change_set_id: "direct-change-1" };
  const withoutEvidence = taskResultPresentation({ workspace_change_set: pending });
  assert.equal(withoutEvidence.status, "awaiting_change_review");
  assert.equal(withoutEvidence.acceptancePassed, false);
  assert.equal(withoutEvidence.canApplyChangeSet, false);

  const completed = taskResultPresentation({
    workspace_change_set: pending,
    task_checkpoint: {
      status: "completed",
      provider_state: { completion_contract: { status: "satisfied" } },
    },
  });
  assert.equal(completed.canApplyChangeSet, true);
  assert.equal(completed.acceptancePassed, true);

  const failed = taskResultPresentation({
    workspace_change_set: pending,
    task_checkpoint: { status: "failed", detail: "Provider retries exhausted." },
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.canApplyChangeSet, false);
});

test("a generated artifact Change Set can be reviewed before the direct task completion contract settles", () => {
  const result = taskResultPresentation({
    workspace_change_set: {
      status: "pending",
      origin: "artifact",
      change_set_id: "generated-spreadsheet",
    },
    task_checkpoint: {
      status: "waiting_human",
      provider_state: {
        completion_contract: {
          status: "blocked",
          reason: "The generated file is waiting for Desktop review.",
        },
      },
    },
  });

  assert.equal(result.status, "awaiting_change_review");
  assert.equal(result.acceptancePassed, true);
  assert.equal(result.canApplyChangeSet, true);
  assert.equal(result.detail, undefined);
});

test("task context rows choose one predictable preview action", () => {
  assert.deepEqual(taskContextPreviewTarget({
    changeSetId: "changes-1",
    changeSetStatus: "pending",
    relativePath: "src/app.js",
    artifactId: "artifact-1",
  }, true), {
    action: "open-workspace-diff-preview",
    changeSetId: "changes-1",
    path: "src/app.js",
    label: "Preview changes",
  });
  assert.deepEqual(taskContextPreviewTarget({
    changeSetId: "changes-2",
    changeSetStatus: "applied",
    relativePath: "index.html",
    projectId: "project-1",
    canOpenWorkspaceChange: true,
    canPreviewWorkspaceHtml: true,
  }, true), {
    action: "preview-applied-workspace-site",
    path: "index.html",
    projectId: "project-1",
    label: "Preview site",
  });
  assert.deepEqual(taskContextPreviewTarget({ artifactId: "artifact-2" }, false), {
    action: "open-artifact-preview",
    artifactId: "artifact-2",
    label: "Preview file",
  });
  assert.equal(taskContextPreviewTarget({ title: "unavailable.log" }, false), null);
});

test("DAG confirmation failures remain attached to the review-ready proposal", () => {
  const proposal = {
    proposal_id: "proposal-1",
    status: "review_ready",
    metadata: {
      last_confirmation_error: {
        stage: "compile",
        code: "agent_contract_schema_invalid",
        message: "Node build output_contract is not a valid JSON Schema.",
        occurred_at: "2026-08-02T15:30:00.000Z",
      },
    },
  };
  assert.deepEqual(proposalConfirmationErrorPresentation(proposal), {
    proposalId: "proposal-1",
    code: "agent_contract_schema_invalid",
    stage: "compile",
    occurredAt: "2026-08-02T15:30:00.000Z",
    title: "Execution did not start",
    detail: "Node build output_contract is not a valid JSON Schema.",
  });
  assert.equal(proposalConfirmationErrorPresentation({ ...proposal, status: "confirmed" }), null);
  assert.equal(proposalConfirmationErrorPresentation(proposal, {
    proposalId: "another-proposal",
    code: "transient",
    message: "Wrong proposal",
  })?.code, "agent_contract_schema_invalid");
});

test("workspace authorization failure gives a recoverable Proposal action", () => {
  const presentation = proposalConfirmationErrorPresentation({
    proposal_id: "proposal-write",
    status: "review_ready",
  }, {
    proposalId: "proposal-write",
    code: "desktop_workspace_write_authorization_required",
    stage: "workspace_authorization",
    message: "Sandbox edit authorization is required before this DAG can start.",
  });
  assert.equal(presentation?.title, "Workspace authorization needed");
  assert.match(presentation?.detail || "", /allow sandbox edits/u);
  assert.match(presentation?.detail || "", /retry Approve & start/u);
  assert.equal(presentation?.stage, "workspace_authorization");
});

test("review-ready DAG proposals remain visible when capability gaps block confirmation", () => {
  assert.deepEqual(dagProposalReviewPresentation({
    status: "review_ready",
    metadata: { capability_plan_status: "partial", capability_gap_count: 2 },
  }), {
    visible: true,
    blocked: true,
    canConfirm: false,
    gapCount: 2,
    regenerationRequired: false,
    title: "Execution plan needs your review",
    detail: "2 capability gaps must be resolved before execution can start.",
  });
  assert.equal(dagProposalReviewPresentation({
    status: "review_ready",
    metadata: { capability_plan_status: "ready", capability_gap_count: 0 },
  }).canConfirm, true);
  assert.equal(dagProposalReviewPresentation({ status: "confirmed" }).visible, false);
  assert.deepEqual(dagProposalReviewPresentation({
    status: "draft",
    metadata: {
      intent_conformance: {
        status: "failed",
        gaps: ["Expected 8 executable nodes, but the Proposal contains 1."],
      },
    },
  }), {
    visible: true,
    blocked: false,
    canConfirm: true,
    gapCount: 0,
    regenerationRequired: false,
    title: "Execution plan needs validation",
    detail: "The plan will be revalidated before it can start.",
  });
  assert.deepEqual(dagProposalReviewPresentation({
    status: "draft",
    metadata: {
      intent_conformance: { status: "failed" },
      intent_conformance_evaluator_version: "end-node-total-v3",
    },
  }), {
    visible: true,
    blocked: true,
    canConfirm: false,
    gapCount: 0,
    regenerationRequired: true,
    title: "Execution plan needs revision",
    detail: "Update the execution plan to resolve the current validation issues before it can start.",
  });
});

test("conversation stays pinned based on its position before a large stream update", () => {
  assert.equal(shouldStickConversationToLatest(0, false), true);
  assert.equal(shouldStickConversationToLatest(80, false), true);
  assert.equal(shouldStickConversationToLatest(180, false), false);
  assert.equal(shouldStickConversationToLatest(180, true), true);
});

test("fresh task details replace stale planning state in the sidebar inventory", () => {
  const stale = [{
    session_id: "task-1",
    title: "Long task",
    status: "planning",
    mission_snapshot: { missionStatusLabel: "Planning" },
  }];
  const refreshed = upsertTaskInventoryMission(stale, {
    session_id: "task-1",
    status: "waiting_human",
    mission_snapshot: { missionStatusLabel: "Waiting" },
  });
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].title, "Long task");
  assert.equal(refreshed[0].status, "waiting_human");
  assert.equal(refreshed[0].mission_snapshot.missionStatusLabel, "Waiting");
  assert.equal(stale[0].status, "planning");
});

test("run book projects graph assignments and durable Agent activity without message deltas", () => {
  const runbook = buildTaskRunbook({
    agent_dag: {
      dag_id: "dag-1",
      status: "running",
      nodes: [
        { node_id: "research", name: "Research", status: "completed", depends_on: [], binding_snapshot: { agent_name: "Research Agent" } },
        { node_id: "build", name: "Build", status: "running", depends_on: ["research"], binding_snapshot: { agent_name: "Builder" } },
      ],
    },
    agent_delegations: [
      {
        node_id: "build",
        agent_name: "Builder",
        status: "running",
        events: [
          { event_id: "event-1", sequence: 1, type: "task.assigned", status: "succeeded", summary: "Assignment pinned.", created_at: "2026-08-02T00:00:00.000Z" },
          { event_id: "event-2", sequence: 2, type: "agent.message.delta", status: "running", summary: "partial", created_at: "2026-08-02T00:00:01.000Z" },
          { event_id: "event-3", sequence: 3, type: "tool.started", status: "running", summary: "Inspecting files", payload: { tool_name: "shell" }, created_at: "2026-08-02T00:00:02.000Z" },
        ],
      },
    ],
  });

  assert.equal(runbook.dagId, "dag-1");
  assert.equal(runbook.activeCount, 1);
  assert.equal(runbook.controlLabel, "Orchestrator is coordinating 1 active step");
  assert.deepEqual(runbook.steps[1].dependencyNames, ["Research"]);
  assert.equal(runbook.steps[1].scheduleLabel, "After Research");
  assert.deepEqual(runbook.steps[1].activities.map((item) => item.title), [
    "Orchestrator assigned this step to Builder",
    "Running shell",
  ]);
});

test("run book exposes child-session tools while durable tool events have not arrived", () => {
  const runbook = buildTaskRunbook({
    task_guide: [
      { step_id: "design", title: "Design", status: "working", summary: "Preparing UI" },
      { step_id: "review", title: "Review", status: "queued", summary: "Review the result" },
    ],
    agent_dag: {
      dag_id: "dag-2",
      status: "running",
      nodes: [
        { node_id: "design", name: "Design", depends_on: [], binding_snapshot: { agent_name: "Designer" } },
        { node_id: "review", name: "Review", depends_on: ["design"], binding_snapshot: { agent_name: "Reviewer" } },
      ],
    },
    agent_delegations: [{
      node_id: "design",
      agent_name: "Designer",
      status: "running",
      actions: [{ action_id: "action-1", tool_name: "browser", status: "running", arguments: { url: "http://127.0.0.1:5174" } }],
      events: [],
    }],
  });

  assert.equal(runbook.steps[0].activities[0].source, "orchestrator");
  assert.equal(runbook.steps[0].activities[1].title, "Running browser");
  assert.equal(runbook.steps[1].activities[0].summary, "Scheduled after Design");
});

test("run book registers each completed step's deliverables, acceptance, and changed files", () => {
  const runbook = buildTaskRunbook({
    task_guide: [{ step_id: "backend", title: "Backend", status: "completed", summary: "API complete" }],
    agent_dag: {
      dag_id: "dag-result",
      status: "completed",
      nodes: [{ node_id: "backend", name: "Backend", depends_on: [], binding_snapshot: { agent_name: "Backend Agent" } }],
    },
    agent_delegations: [{
      node_id: "backend",
      agent_name: "Backend Agent",
      status: "completed",
      latest_result_id: "result-1",
      result_created_at: "2026-08-03T00:00:00.000Z",
      result_output: { deliverables: ["api-contract", "backend-change-summary"] },
      acceptance_criteria: ["Focused backend checks pass."],
      verification_steps: ["Run the backend test command."],
      acceptance_result: { status: "verified", evidence: { command: "npm test" } },
      changed_files: [
        { relative_path: "src/api.ts", kind: "modified" },
        { relative_path: "test/api.test.ts", kind: "added" },
      ],
      events: [],
    }],
  });

  assert.equal(runbook.steps[0].acceptanceStatus, "verified");
  assert.deepEqual(runbook.steps[0].deliverables, ["api-contract", "backend-change-summary"]);
  assert.deepEqual(runbook.steps[0].changedFiles.map((item) => item.relative_path), ["src/api.ts", "test/api.test.ts"]);
  assert.equal(runbook.steps[0].activities.at(-1).title, "Step result registered");
  assert.equal(runbook.steps[0].activities.at(-1).summary, "2 deliverables / 2 changed files / acceptance verified");
});

test("Task details remain hidden until the inline task surface opens them", () => {
  assert.deepEqual(taskWorkspaceRailTabs({ has_proposal: true }), ["task", "outputs"]);
  assert.equal(taskWorkspaceDefaultRailTab({ has_proposal: true }), "task");
});

test("every durable DAG assignment is inspectable before and during its Agent conversation", () => {
  assert.deepEqual(
    agentStepInspectionPresentation({ status: "queued" }, { status: "queued", messages: [] }),
    {
      available: true,
      label: "View assignment",
      detail: "This Agent is assigned but has not started yet.",
    },
  );
  assert.deepEqual(
    agentStepInspectionPresentation(
      { status: "working" },
      { status: "running", agent_run_id: "agent-run-1", messages: [] },
    ),
    {
      available: true,
      label: "View startup",
      detail: "The Agent run exists and its conversation is being attached.",
    },
  );
  assert.equal(agentStepInspectionPresentation(
    { status: "working" },
    { status: "running", agent_run_id: "agent-run-1", child_session_id: "child-1", messages: [] },
  ).label, "Open live work");
  assert.equal(agentStepInspectionPresentation({ status: "queued" }, null).available, false);
  assert.deepEqual(
    agentStepInspectionPresentation(
      { status: "queued", node: { kind: "human_gate" } },
      { status: "queued", agent_run_id: "system-run" },
    ),
    {
      available: false,
      label: "System step",
      detail: "This Workflow control step has no Agent conversation.",
    },
  );
});

test("task detail rail width stays within desktop and center-surface bounds", () => {
  assert.equal(clampTaskRailWidth(200), 320);
  assert.equal(clampTaskRailWidth(900), 420);
  assert.equal(clampTaskRailWidth(520, 1000), 350);
  assert.equal(clampTaskRailWidth(420, 1400), 420);
});

test("active task phases keep Conversation in the center and expose Preview only when registered", () => {
  assert.equal(taskWorkspaceCenterMode({ phase: "running", hasPreviewableResult: true }), "conversation");
  assert.equal(taskWorkspaceCenterMode({ phase: "waiting_human" }), "decision");
  assert.equal(taskWorkspaceCenterMode({ phase: "completed", hasPreviewableResult: true }), "conversation");
  assert.equal(taskWorkspaceCenterMode({ phase: "review", hasPreviewableResult: true }), "conversation");
  assert.equal(taskWorkspaceCenterMode({ phase: "completed", explicitMode: "preview" }), "preview");
  assert.deepEqual(taskWorkspaceRailTabs({ browser_sessions: [{ status: "ready" }] }), ["outputs", "preview"]);
  assert.deepEqual(taskWorkspaceRailTabs({ browser_sessions: [{ status: "closed" }] }), ["outputs"]);
  assert.deepEqual(taskWorkspaceRailTabs({
    task_guide: [{ step_id: "direct-objective", title: "Create spreadsheet", status: "waiting_human" }],
    workspace_change_set: { status: "pending", origin: "artifact" },
  }), ["outputs"]);
  const planned = {
    task_guide: [
      { step_id: "plan", title: "Plan", status: "completed" },
      { step_id: "build", title: "Build", status: "working" },
    ],
    browser_sessions: [{ status: "ready" }],
  };
  assert.equal(hasTaskBreakdown(planned), true);
  assert.deepEqual(taskWorkspaceRailTabs(planned), ["task", "outputs", "preview"]);
});

test("task detail rail follows delivery phase without opening Preview automatically", () => {
  assert.equal(taskWorkspaceDefaultRailTab({
    workspace_change_set: { status: "pending" },
    task_guide: [
      { step_id: "plan", status: "completed" },
      { step_id: "build", status: "completed" },
    ],
  }), "outputs");
  assert.equal(taskWorkspaceDefaultRailTab({
    latest_run: { status: "running" },
    task_guide: [
      { step_id: "plan", status: "completed" },
      { step_id: "build", status: "working" },
    ],
  }), "task");
  assert.equal(taskWorkspaceDefaultRailTab({
    latest_run: { status: "completed" },
    task_guide: [
      { step_id: "plan", status: "completed" },
      { step_id: "build", status: "completed" },
    ],
    browser_sessions: [{ status: "ready" }],
  }), "outputs");
});

test("task guide uses real DAG nodes for the persistent Agent work surface", () => {
  const guide = normalizeGuideSteps({
    agent_dag: { nodes: [{ node_id: "frontend", name: "Build UI", status: "running" }] },
    agent_delegations: [{ node_id: "frontend", status: "running", latest_summary: "Editing shell", artifacts: [] }],
  });
  assert.deepEqual(guide[0], {
    step_id: "frontend",
    title: "Build UI",
    status: "working",
    summary: "Editing shell",
    agent_name: "",
    output_count: 0,
    changed_file_count: 0,
    acceptance_status: "pending",
    child_session_id: "",
    blocked_reason: "",
  });
  assert.equal(normalizeGuideSteps({
    agent_dag: { nodes: [{ node_id: "research", name: "Research", status: "queued" }] },
    agent_delegations: [{ node_id: "research", status: "accepted", artifacts: [] }],
  })[0]?.status, "queued");
  assert.equal(hasTaskBreakdown({ agent_dag: { nodes: [{ node_id: "research", name: "Competitor research" }] } }), true);
  assert.equal(hasTaskBreakdown({ task_guide: [{ step_id: "direct", name: "Direct task" }] }), false);
});

test("workflow graph preserves roots, parallel branches, joins, and edge fallbacks", () => {
  const graph = buildTaskWorkflowGraph({
    agent_dag: {
      nodes: [
        { node_id: "research", name: "Research", status: "completed", depends_on: [] },
        { node_id: "backend", name: "Backend", status: "running", depends_on: ["research"] },
        { node_id: "frontend", name: "Frontend", status: "running", depends_on: ["research"] },
        { node_id: "verify", name: "Verify", status: "queued", depends_on: ["backend", "frontend"] },
        { node_id: "finish", name: "Finish", status: "queued" },
      ],
      edges: [{ from: "verify", to: "finish" }],
    },
    agent_delegations: [],
  });

  assert.deepEqual(graph.levels.map((level) => level.map((step) => step.step_id)), [
    ["research"],
    ["backend", "frontend"],
    ["verify"],
    ["finish"],
  ]);
  assert.deepEqual(graph.steps.find((step) => step.step_id === "verify")?.dependencies, ["backend", "frontend"]);
  assert.deepEqual(graph.steps.find((step) => step.step_id === "finish")?.dependencies, ["verify"]);
  assert.equal(graph.edgeCount, 5);
});

test("R17 stale completed guide step fails closed to canonical blocked and rejected runtime state", () => {
  const guide = normalizeGuideSteps({
    task_guide: [{
      step_id: "node-architect",
      title: "Architect",
      status: "completed",
      summary: "Projected architecture summary",
      agent_name: "R16 Architect Sol",
      output_count: 1,
      changed_file_count: 1,
      acceptance_status: "verified",
      child_session_id: "child-architect",
      projected_metadata: { source: "task_guide", revision: 7 },
    }],
    agent_dag: {
      dag_id: "agent_dag_bd6b5510-c888-4e66-b7b2-5868fc5d0fa9",
      status: "waiting_human",
      nodes: [{
        node_id: "node-architect",
        name: "Architect",
        status: "blocked",
      }],
    },
    agent_delegations: [{
      node_id: "node-architect",
      status: "blocked",
      latest_summary: "Docker runtime is unavailable.",
      acceptance_result: {
        status: "rejected",
        error_code: "workspace_command_docker_unavailable",
      },
    }],
  });

  assert.equal(guide.length, 1);
  assert.equal(guide[0].status, "waiting_human");
  assert.equal(guide[0].acceptance_status, "rejected");
  assert.equal(guide[0].blocked_reason, "Docker runtime is unavailable.");
  assert.equal(guide[0].title, "Architect");
  assert.equal(guide[0].summary, "Projected architecture summary");
  assert.equal(guide[0].agent_name, "R16 Architect Sol");
  assert.equal(guide[0].output_count, 1);
  assert.equal(guide[0].changed_file_count, 1);
  assert.equal(guide[0].child_session_id, "child-architect");
  assert.deepEqual(guide[0].projected_metadata, { source: "task_guide", revision: 7 });
});

test("canonical DAG execution state is not overwritten by a separate acceptance result", () => {
  const guide = normalizeGuideSteps({
    task_guide: [
      { step_id: "failed-node", title: "Failed", status: "completed", acceptance_status: "verified" },
      { step_id: "rejected-node", title: "Rejected", status: "completed", acceptance_status: "verified" },
    ],
    agent_dag: {
      nodes: [
        { node_id: "failed-node", status: "failed" },
        { node_id: "rejected-node", status: "completed" },
      ],
    },
    agent_delegations: [
      { node_id: "failed-node", status: "completed", acceptance_result: { status: "rejected" } },
      { node_id: "rejected-node", status: "completed", acceptance_result: { status: "rejected" } },
    ],
  });

  assert.equal(guide[0].status, "failed");
  assert.equal(guide[0].acceptance_status, "rejected");
  assert.equal(guide[1].status, "completed");
  assert.equal(guide[1].acceptance_status, "rejected");
});

test("workflow progress counts five completed nodes when one reviewer is blocked and End is queued", () => {
  const detail = {
    agent_dag: {
      dag_id: "dag-long-research",
      status: "waiting_human",
      nodes: [
        ...Array.from({ length: 5 }, (_, index) => ({ node_id: `work-${index + 1}`, status: "completed" })),
        { node_id: "safety-review", status: "blocked", role: "reviewer" },
        { node_id: "end", status: "queued", kind: "end" },
      ],
    },
    agent_delegations: [
      ...Array.from({ length: 5 }, (_, index) => ({
        dag_id: "dag-long-research",
        node_id: `work-${index + 1}`,
        status: "completed",
        acceptance_result: { status: index === 0 ? "rejected" : "verified" },
      })),
      { dag_id: "dag-long-research", node_id: "safety-review", status: "blocked", acceptance_result: { status: "rejected" } },
    ],
  };
  const steps = normalizeGuideSteps(detail);
  assert.deepEqual(steps.map((step) => step.status), ["completed", "completed", "completed", "completed", "completed", "waiting_human", "queued"]);
  const progress = taskProgressPresentation({ dagStatus: detail.agent_dag.status, steps });
  assert.equal(progress.completed, 5);
  assert.equal(progress.waiting, 1);
});

test("R17 Agent drawer inspection cannot say Completed when canonical node is blocked and acceptance is rejected", () => {
  const rawReceipt = {
    session_id: "child-architect",
    deliverables: ["architect-architecture-decision"],
    evidence: [{ kind: "file", result: "ARCHITECTURE.md persisted" }],
  };
  const detail = {
    agent_dag: {
      dag_id: "agent_dag_bd6b5510-c888-4e66-b7b2-5868fc5d0fa9",
      status: "waiting_human",
      nodes: [{ node_id: "node-architect", name: "Architect", status: "blocked" }],
    },
    agent_delegations: [{
      node_id: "node-architect",
      status: "completed",
      child_session_id: "child-architect",
      latest_summary: "Docker runtime is unavailable.",
      result_output: rawReceipt,
      acceptance_result: {
        status: "rejected",
        error_code: "workspace_command_docker_unavailable",
      },
    }],
  };
  const delegation = detail.agent_delegations[0];
  const inspectionItem = effectiveAgentDelegationForInspection(delegation, detail);

  assert.equal(effectiveAgentDelegationStatus(delegation, detail), "waiting_human");
  assert.equal(inspectionItem.status, "waiting_human");
  assert.equal(inspectionItem.raw_status, "completed");
  assert.strictEqual(inspectionItem.result_output, rawReceipt, "the raw result receipt remains inspectable");
  assert.notEqual(inspectionItem.status, "completed");
  assert.equal(agentStepInspectionPresentation(inspectionItem, inspectionItem).label, "Inspect work");
});

test("compact Agent step exposes its pending DAG Gate and submits a continue decision", () => {
  const detail = {
    agent_dag: { dag_id: "dag-r17" },
    agent_dag_gates: [{
      gate_id: "gate-runtime",
      dag_id: "dag-r17",
      node_id: "node-architect",
      status: "pending",
      gate_type: "input",
      category: "workspace_runtime",
      prompt: "Start Docker, then continue.",
    }],
  };
  const gate = pendingAgentDagGateForStep(detail, "node-architect");
  assert.equal(gate?.gate_id, "gate-runtime");
  assert.equal(pendingAgentDagGateForStep(detail, "another-node"), null);
  assert.deepEqual(agentDagGateResolutionPayload(gate, "continue"), {
    approved: true,
    response: { source: "task_agent_drawer", approval: true, decision: "continue" },
  });
  assert.deepEqual(agentDagGateResolutionPayload(gate, "stop"), {
    approved: false,
    response: { source: "task_agent_drawer", approval: false, decision: "stop" },
  });
});

test("same-DAG snapshots preserve a visible Agent assignment and merge its live evidence", () => {
  const current = [{
    dag_id: "dag-1",
    node_id: "research",
    agent_run_id: "run-1",
    status: "running",
    child_session_id: "child-1",
    latest_summary: "Searching sources",
    messages: [{ message_id: "message-1", role: "user" }],
    actions: [{ action_id: "action-1", status: "running" }],
    artifacts: [],
    events: [{ event_id: "event-1", sequence: 1, type: "agent.started" }],
    latest_event_sequence: 1,
  }];
  assert.deepEqual(
    mergeAgentDelegationSnapshots([], current, { preserveMissing: true }),
    current,
  );

  const [merged] = mergeAgentDelegationSnapshots([{
    dag_id: "dag-1",
    node_id: "research",
    agent_run_id: "run-1",
    status: "completed",
    child_session_id: null,
    latest_summary: "Research complete",
    messages: [{ message_id: "message-2", role: "orchestrator" }],
    actions: [],
    artifacts: [{ artifact_id: "report-1" }],
    events: [{ event_id: "event-2", sequence: 2, type: "agent.completed" }],
    latest_event_sequence: 2,
  }], current, { preserveMissing: true });
  assert.equal(merged.status, "completed");
  assert.equal(merged.child_session_id, "child-1");
  assert.equal(merged.messages.length, 2);
  assert.equal(merged.actions.length, 1);
  assert.equal(merged.events.length, 2);
  assert.equal(merged.latest_event_sequence, 2);
});

test("task progress follows the durable DAG state instead of stale step projections", () => {
  const steps = [
    { status: "completed" },
    { status: "completed" },
    { status: "queued" },
  ];
  assert.deepEqual(
    taskProgressPresentation({
      dagStatus: "waiting_human",
      steps,
      guidance: { phase: "recovery", statusLabel: "Revision requested" },
    }),
    { label: "Revision requested", tone: "danger", completed: 2, running: 0, waiting: 0, failed: 0, skipped: 0 },
  );
  assert.equal(taskProgressPresentation({ dagStatus: "running", steps }).label, "Scheduling next step");
  assert.equal(taskProgressPresentation({
    dagStatus: "running",
    steps: [{ status: "completed" }, { status: "working" }],
  }).label, "1 working now");
  const completedWithSkipped = taskProgressPresentation({
    dagStatus: "completed",
    steps: [{ status: "completed" }, { status: "skipped" }],
  });
  assert.equal(completedWithSkipped.label, "1 succeeded, 1 skipped");
  assert.equal(completedWithSkipped.completed, 1);
  assert.equal(completedWithSkipped.skipped, 1);
  assert.equal(taskProgressPresentation({
    steps: [{ status: "completed" }],
    guidance: { phase: "result" },
  }).label, "All steps completed");
});

test("run book reports succeeded and skipped DAG steps separately", () => {
  const runbook = buildTaskRunbook({
    agent_dag: {
      dag_id: "dag-failed-branch",
      status: "failed",
      nodes: [
        { node_id: "failed", name: "Provider request", status: "failed" },
        ...Array.from({ length: 7 }, (_, index) => ({
          node_id: `skipped-${index + 1}`,
          name: `Skipped ${index + 1}`,
          status: "skipped",
        })),
      ],
    },
    agent_delegations: [],
  });
  assert.equal(runbook.completedCount, 0);
  assert.equal(runbook.skippedCount, 7);
});

test("conversation turn status cannot claim the DAG is complete or still working", () => {
  assert.deepEqual(conversationTurnStatusPresentation("completed"), { label: "Turn complete", tone: "success" });
  assert.deepEqual(conversationTurnStatusPresentation("satisfied"), { label: "Turn complete", tone: "success" });
  assert.deepEqual(conversationTurnStatusPresentation("resumable"), { label: "Turn paused", tone: "warn" });
  assert.deepEqual(conversationTurnStatusPresentation("waiting_human"), { label: "Waiting for you", tone: "warn" });
  assert.deepEqual(conversationTurnStatusPresentation("running"), { label: "Model working", tone: "neutral" });
  assert.deepEqual(conversationTurnStatusPresentation("unexpected"), { label: "Status unavailable", tone: "neutral" });
});

test("conversation replay cannot let a stale terminal event close the active Turn", () => {
  assert.equal(isCurrentConversationRequestEvent({
    requestId: "old-turn",
    activeRequestId: "new-turn",
    eventSessionId: "task-1",
    activeSessionId: "task-1",
  }), false);
  assert.equal(isCurrentConversationRequestEvent({
    requestId: "new-turn",
    activeRequestId: "new-turn",
    eventSessionId: "task-1",
    activeSessionId: "task-1",
  }), true);
  assert.equal(isCurrentConversationRequestEvent({
    requestId: "resumed-turn",
    hasPendingRequest: true,
  }), true);
});

test("a new review-ready Proposal takes precedence over an older active or confirmed Proposal", () => {
  const proposals = [
    { proposal_id: "proposal-new", status: "review_ready" },
    { proposal_id: "proposal-old", status: "confirmed" },
  ];
  assert.equal(preferredDagProposalId(proposals, {
    activeProposalId: "proposal-old",
    confirmedProposalId: "proposal-old",
  }), "proposal-new");
  assert.equal(preferredDagProposalId([
    { proposal_id: "proposal-old", status: "confirmed" },
  ], {
    activeProposalId: "proposal-old",
    confirmedProposalId: "proposal-old",
  }), "proposal-old");
});

test("identical replies from different Turns remain separately visible", () => {
  assert.notEqual(
    conversationMessageIdentity({ message_id: "reply-1", role: "orchestrator" }, "Provider unavailable", 1),
    conversationMessageIdentity({ message_id: "reply-2", role: "orchestrator" }, "Provider unavailable", 2),
  );
  assert.equal(
    conversationMessageIdentity({ message_id: "provider-copy", role: "orchestrator" }, "Legacy reply", 1),
    conversationMessageIdentity({ message_id: "projection-copy", role: "orchestrator" }, "Legacy reply", 1),
  );
});

test("outputs are split into final deliverables and supporting evidence", () => {
  const grouped = groupTaskOutputs([
    { id: "site", metadata: { output_role: "final" } },
    { id: "log", metadata: { output_role: "supporting" } },
  ]);
  assert.deepEqual(grouped.final.map((item) => item.id), ["site"]);
  assert.deepEqual(grouped.supporting.map((item) => item.id), ["log"]);

  const explicitlySupporting = groupTaskOutputs([
    { id: "trace", metadata: { output_role: "supporting" } },
  ]);
  assert.deepEqual(explicitlySupporting.final, []);
  assert.deepEqual(explicitlySupporting.supporting.map((item) => item.id), ["trace"]);

  const agentOutputs = groupAgentOutputs(
    [
      { artifact_id: "site", metadata: { output_role: "final" } },
      { artifact_id: "trace", metadata: { output_role: "supporting" } },
    ],
    [
      { node_id: "build", latest_summary: "Built site", artifacts: [{ artifact_id: "site" }, { artifact_id: "trace" }] },
      { node_id: "review", artifacts: [{ artifact_id: "trace" }] },
    ],
  );
  assert.deepEqual(agentOutputs.finalArtifacts.map((item) => item.artifact_id), ["site"]);
  assert.deepEqual(agentOutputs.supportingDelegations.map((item) => [
    item.node_id,
    item.artifacts.map((artifact) => artifact.artifact_id),
  ]), [["build", ["trace"]]]);
});

test("applied current-workspace HTML outputs are Previewable, while deleted and stale outputs are not", () => {
  const base = {
    changeSetStatus: "applied",
    changeKind: "modified",
    sourceRoot: "C:/project/site",
    currentWorkspaceRoot: "c:/project/site",
  };
  assert.equal(canPreviewAppliedWorkspaceHtml({ ...base, relativePath: "dist/landing.html" }), true);
  assert.equal(canPreviewAppliedWorkspaceHtml({ ...base, relativePath: "dist/legacy.HTM" }), true);
  assert.equal(canPreviewAppliedWorkspaceHtml({ ...base, relativePath: "dist/readme.md" }), false);
  assert.equal(canPreviewAppliedWorkspaceHtml({ ...base, relativePath: "dist/removed.html", changeKind: "deleted" }), false);
  assert.equal(canPreviewAppliedWorkspaceHtml({ ...base, relativePath: "dist/landing.html", changeSetStatus: "pending" }), false);
  assert.equal(canPreviewAppliedWorkspaceHtml({ ...base, relativePath: "dist/landing.html", currentWorkspaceRoot: "C:/project/other" }), false);
});

test("embedded Preview stays mounted while it reloads and only for the focused task without a blocking overlay", () => {
  const base = {
    previewSessionId: "preview-1",
    previewTaskId: "task-1",
    focusedTaskId: "task-1",
    hasSlot: true,
  };
  assert.equal(shouldMountTaskPreview(base), true);
  assert.equal(shouldMountTaskPreview({ ...base, previewStatus: "stale" }), false);
  assert.equal(shouldMountTaskPreview({ ...base, previewStatus: "crashed" }), false);
  assert.equal(shouldMountTaskPreview({ ...base, previewStatus: "closed" }), false);
  // Reload emits loading before did-finish-load. Keeping the native View mounted
  // prevents the loading event from racing the subsequent remount.
  assert.equal(shouldMountTaskPreview({ ...base, previewStatus: "loading" }), true);
  assert.equal(shouldMountTaskPreview({ ...base, focusedTaskId: "task-2" }), false);
  assert.equal(shouldMountTaskPreview({ ...base, overlayOpen: true }), false);
  assert.equal(shouldMountTaskPreview({ ...base, hasSlot: false }), false);
});

test("canonical runtime facts drive Agent model and token presentation without counting End", () => {
  const detail = {
    messages: [{
      role: "orchestrator",
      content: {
        orchestration_summary: true,
        runtime_facts: {
          dag: { budget_usage: { total_tokens: 345 } },
          nodes: [
            { node_id: "work", kind: "agent_task", model: "gpt-5.6-luna", status: "completed", usage: { total_tokens: 345 } },
            { node_id: "end", kind: "end", model: "gpt-5.6-luna", status: "completed" },
          ],
        },
      },
    }],
    agent_dag: {
      status: "completed",
      nodes: [
        { node_id: "work", name: "Implement", kind: "agent_task", status: "completed", binding_snapshot: { model: "fallback-model" } },
        { node_id: "end", name: "Finish", kind: "end", status: "completed" },
      ],
    },
    agent_delegations: [{ node_id: "work", agent_name: "Builder", status: "completed", acceptance_result: { status: "verified" } }],
  };
  const summary = runtimeFactsSummary(detail);
  assert.equal(summary?.agentNodeCount, 1);
  assert.deepEqual(summary?.models, ["gpt-5.6-luna"]);
  assert.equal(summary?.totalTokens, 345);
  const runbook = buildTaskRunbook(detail);
  assert.equal(runbook.steps.find((step) => step.step_id === "work")?.model, "gpt-5.6-luna");
  assert.equal(runbook.steps.find((step) => step.step_id === "work")?.usage?.total_tokens, 345);
});

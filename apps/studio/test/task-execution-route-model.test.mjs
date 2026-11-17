import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDurableProposalCreateRequest,
  buildTaskExecutionRouteModel,
  currentPlannerTemplateId,
  parseWorkflowCommand,
  taskExecutionRouteHasOverride,
  taskExecutionRouteLabel,
  taskExecutionRoutePreferenceLabel,
} from "../src/task-execution-route-model.js";

const workflows = [
  { template_id: "software-delivery", name: "Software Delivery", version: 3, status: "published" },
  { template_id: "content-research", name: "Content Research", version: 1, status: "published" },
];

test("Task route defaults to Auto and remains changeable before execution", () => {
  const model = buildTaskExecutionRouteModel({ templates: workflows });
  assert.equal(model.actualMode, "pending");
  assert.equal(model.canChange, true);
  assert.equal(taskExecutionRouteHasOverride(model), false);
  assert.equal(taskExecutionRouteLabel(model), "Auto");
});

test("Task route exposes an uncreated durable Workflow as a suggestion", () => {
  const model = buildTaskExecutionRouteModel({
    detail: {
      execution_shape_decision: {
        recommended_shape: "durable_dag",
        selected_shape: null,
        proposal_source: null,
        selection_status: "recommended",
        reason: "Durable checkpoints may help this task.",
      },
    },
  });
  assert.equal(model.actualMode, "pending");
  assert.equal(model.workflowSuggested, true);
  assert.equal(model.recommendedShape, "durable_dag");
  assert.equal(taskExecutionRouteLabel(model), "Workflow suggested");
});

test("Task route projects a durable Workflow suggestion from persisted Session state", () => {
  const model = buildTaskExecutionRouteModel({
    detail: {
      session: {
        metadata: {
          execution_shape_recommended: "durable_dag",
          execution_shape_selected: null,
          execution_shape_status: "recommended",
          orchestration_decision: {
            mode: "direct",
            requires_dag: false,
            reason: "A durable Workflow may help, but it has not been authorized.",
          },
        },
      },
    },
  });
  assert.equal(model.workflowSuggested, true);
  assert.equal(taskExecutionRouteLabel(model), "Workflow suggested");
});

test("completed direct Tasks do not retain a stale Workflow suggestion", () => {
  const detail = {
    session: {
      status: "completed",
      confirmed_proposal_id: null,
      latest_run_id: null,
      metadata: {
        mission_route_state: { selected_template_id: "conversation-direct" },
        execution_shape_recommended: "durable_dag",
        execution_shape_selected: null,
        execution_shape_status: "recommended",
        orchestration_decision: {
          mode: "direct",
          turn_execution_shape: "direct",
          requires_dag: false,
          reason: "A specialist completed this Task directly.",
        },
      },
    },
    mission_spec: { route: { selectedTemplateId: "conversation-direct" } },
  };
  const model = buildTaskExecutionRouteModel({ detail, templates: workflows });
  assert.equal(model.selectedTemplateId, null);
  assert.equal(model.workflowSuggested, false);
  assert.equal(model.actualMode, "direct");
  assert.equal(taskExecutionRouteLabel(model), "Main Agent");
  assert.equal(currentPlannerTemplateId({ detail }), "");
  assert.deepEqual(buildDurableProposalCreateRequest({ sessionId: "completed-session", templateId: currentPlannerTemplateId({ detail }) }), {
    path: "/api/sessions/completed-session/dag-proposals",
    body: { inputs: {} },
  });
});

test("Task route does not label an explicitly authorized Proposal as a suggestion", () => {
  const model = buildTaskExecutionRouteModel({
    detail: {
      execution_shape_decision: {
        recommended_shape: "durable_dag",
        selected_shape: null,
        proposal_source: "dynamic",
        selection_status: "recommended",
      },
    },
  });
  assert.equal(model.workflowSuggested, false);
  assert.equal(taskExecutionRouteLabel(model), "Auto");
});

test("only explicit Single agent and Workflow preferences count as route overrides", () => {
  const single = buildTaskExecutionRouteModel({ planner: { executionRouteMode: "direct" } });
  assert.equal(taskExecutionRouteHasOverride(single), true);
  assert.equal(taskExecutionRouteLabel(single), "Main Agent");

  const workflow = buildTaskExecutionRouteModel({
    templates: workflows,
    planner: { templateLocked: true, templateId: "software-delivery" },
  });
  assert.equal(taskExecutionRouteHasOverride(workflow), true);
});

test("Auto remains the user control value when the current request runs directly", () => {
  const automatic = buildTaskExecutionRouteModel({
    detail: {
      session: {
        metadata: {
          task_execution_route: { mode: "auto", source: "user" },
          execution_shape_recommended: "direct",
          execution_shape_selected: "direct",
          execution_shape_status: "automatic",
          orchestration_decision: { mode: "direct", requires_dag: false },
        },
      },
    },
  });
  assert.equal(automatic.preference.mode, "auto");
  assert.equal(automatic.actualMode, "direct");
  assert.equal(taskExecutionRoutePreferenceLabel(automatic), "Auto");
  assert.equal(taskExecutionRouteLabel(automatic), "Main Agent");

  const explicit = buildTaskExecutionRouteModel({
    detail: {
      session: {
        metadata: {
          task_execution_route: { mode: "direct", source: "user" },
          execution_shape_selected: "direct",
          execution_shape_status: "confirmed",
        },
      },
    },
  });
  assert.equal(taskExecutionRoutePreferenceLabel(explicit), "Main Agent only");
});

test("delegated request surfaces its Agent count", () => {
  const model = buildTaskExecutionRouteModel({
    detail: {
      execution_shape_decision: { selected_shape: "delegated", selection_status: "confirmed" },
      agent_delegations: [{ node_id: "a" }, { node_id: "b" }, { node_id: "c" }],
    },
  });
  assert.equal(model.actualMode, "delegated");
  assert.equal(taskExecutionRouteLabel(model), "Delegated · 3 agents");

  const singular = buildTaskExecutionRouteModel({
    detail: {
      execution_shape_decision: { selected_shape: "delegated", selection_status: "confirmed" },
      agent_delegations: [{ node_id: "a" }],
    },
  });
  assert.equal(taskExecutionRouteLabel(singular), "Delegated · 1 agent");

  const uncounted = buildTaskExecutionRouteModel({
    detail: { execution_shape_decision: { selected_shape: "delegated", selection_status: "confirmed" } },
  });
  assert.equal(taskExecutionRouteLabel(uncounted), "Delegated");

  const filtered = buildTaskExecutionRouteModel({
    detail: {
      execution_shape_decision: { selected_shape: "delegated", selection_status: "confirmed" },
      agent_dag: {
        nodes: [
          { node_id: "a", kind: "agent" },
          { node_id: "b", kind: "agent" },
          { node_id: "gate", kind: "human_gate" },
          { node_id: "join", kind: "join" },
        ],
      },
      agent_delegations: [
        { node_id: "a" },
        { node_id: "b" },
        { node_id: "gate" },
        { node_id: "join" },
      ],
    },
  });
  assert.equal(taskExecutionRouteLabel(filtered), "Delegated · 2 agents");
});

test("Task route projects a pinned published Workflow and locks after confirmation", () => {
  const model = buildTaskExecutionRouteModel({
    templates: workflows,
    detail: {
      session: {
        confirmed_proposal_id: "proposal-1",
        metadata: { task_execution_route: { mode: "template", template_id: "software-delivery", source: "user" } },
      },
    },
  });
  assert.equal(model.actualMode, "template");
  assert.equal(model.selectedTemplateVersion, 3);
  assert.equal(model.locked, true);
  assert.equal(taskExecutionRouteLabel(model), "Workflow: Software Delivery v3");
});

test("completed Workflow history allows choosing the next turn without changing historical IDs", () => {
  const detail = {
    session: {
      status: "completed", active_run_ids: [],
      confirmed_proposal_id: "historical-proposal", latest_run_id: "historical-run",
      metadata: { task_execution_route: { mode: "workflow", source: "user" } },
    },
    agent_dag: { dag_id: "historical-dag", status: "completed" },
    task_checkpoint: { status: "completed" },
  };
  assert.equal(buildTaskExecutionRouteModel({ detail }).canChange, true);
  assert.equal(detail.session.confirmed_proposal_id, "historical-proposal");
  assert.equal(detail.session.latest_run_id, "historical-run");
  for (const status of ["running", "waiting_human", "failed", "cancelled"]) {
    assert.equal(buildTaskExecutionRouteModel({ detail: {
      ...detail, session: { ...detail.session, status },
    } }).locked, true, status);
  }
  for (const status of ["running", "waiting_human", "paused", "failed", "cancelled"]) {
    assert.equal(buildTaskExecutionRouteModel({ detail: {
      ...detail, agent_dag: { ...detail.agent_dag, status },
    } }).locked, true, status);
  }
  for (const status of ["in_progress", "resumable", "waiting_human", "failed"]) {
    assert.equal(buildTaskExecutionRouteModel({ detail: {
      ...detail, task_checkpoint: { status },
    } }).locked, true, status);
  }
  assert.equal(buildTaskExecutionRouteModel({ detail: {
    ...detail, session: { ...detail.session, active_run_ids: ["still-active-run"] },
  } }).locked, true);
});

test("workflow commands select auto, direct, and a published Workflow", () => {
  assert.deepEqual(parseWorkflowCommand("/single", workflows), { kind: "select", mode: "direct", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/auto", workflows), { kind: "select", mode: "auto", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/workflow", workflows), { kind: "open_picker" });
  assert.deepEqual(parseWorkflowCommand("/workflow auto", workflows), { kind: "select", mode: "auto", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/workflow none", workflows), { kind: "select", mode: "direct", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/workflow single", workflows), { kind: "select", mode: "direct", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/workflow Software Delivery", workflows), { kind: "select", mode: "template", templateId: "software-delivery" });
});

test("planner template selection is restored from durable Task state", () => {
  assert.equal(currentPlannerTemplateId({
    planner: {
      activeProposal: {
        metadata: { intent_conformance: { status: "failed" } },
      },
    },
    detail: {
      mission_spec: { route: { selectedTemplateId: "terra-parallel-delivery-e2e-v4" } },
    },
  }), "terra-parallel-delivery-e2e-v4");
});

test("internal direct-route marker never becomes a Workflow selection", () => {
  const detail = {
    mission_spec: { route: { selectedTemplateId: "conversation-direct" } },
    session: { metadata: { task_execution_route: { mode: "template", template_id: "conversation-direct" } } },
  };
  const model = buildTaskExecutionRouteModel({ detail, templates: workflows });
  assert.equal(model.selectedTemplateId, null);
  assert.equal(model.actualMode, "pending");
  assert.equal(currentPlannerTemplateId({ planner: { templateId: "conversation-direct" }, detail }), "");
  assert.deepEqual(buildDurableProposalCreateRequest({ sessionId: "session-1", templateId: "conversation-direct" }), {
    path: "/api/sessions/session-1/dag-proposals",
    body: { inputs: {} },
  });
});

test("a published Workflow wins after legacy direct-route markers", () => {
  assert.equal(currentPlannerTemplateId({
    planner: { templateId: "conversation-direct", dagDraft: { planner_context: { source_template_id: "software-delivery" } } },
    detail: { mission_spec: { route: { selectedTemplateId: "conversation-direct" } } },
  }), "software-delivery");
});

test("unknown external template IDs remain visible and are submitted for backend validation", () => {
  const model = buildTaskExecutionRouteModel({
    detail: { mission_spec: { route: { selectedTemplateId: "deleted-workflow" } } },
    templates: workflows,
  });
  assert.equal(model.selectedTemplateId, "deleted-workflow");
  assert.equal(model.actualMode, "pending");
  assert.deepEqual(buildDurableProposalCreateRequest({ sessionId: "session-1", templateId: "deleted-workflow" }), {
    path: "/api/sessions/session-1/dag-proposals",
    body: { inputs: {}, template_id: "deleted-workflow" },
  });
});

test("an earlier direct turn does not override a newly selected Workflow", () => {
  const model = buildTaskExecutionRouteModel({
    detail: {
      session: {
        status: "planning",
        metadata: {
          task_execution_route: { mode: "template", template_id: "software-delivery" },
          orchestration_decision: { turn_execution_shape: "direct" },
        },
      },
    },
    templates: workflows,
  });
  assert.equal(model.actualMode, "template");
  assert.equal(model.selectedTemplateId, "software-delivery");
});

test("failed conformance keeps a selected Workflow on the template proposal route", () => {
  assert.deepEqual(buildDurableProposalCreateRequest({
    sessionId: "session / one",
    inputs: { output_root: "C:\\project\\my-mate\\e2e-output" },
    templateId: "terra-parallel-delivery-e2e-v4",
    planRevision: { revision: 2, option: "primary" },
    conformanceStatus: "failed",
  }), {
    path: "/api/sessions/session%20%2F%20one/dag-proposals",
    body: {
      inputs: { output_root: "C:\\project\\my-mate\\e2e-output" },
      template_id: "terra-parallel-delivery-e2e-v4",
      source_revision: 2,
      source_option: "primary",
    },
  });
});

test("failed dynamic proposal without a selected Workflow still regenerates a draft", () => {
  assert.deepEqual(buildDurableProposalCreateRequest({
    sessionId: "session-1",
    inputs: { goal: "Investigate" },
    conformanceStatus: "failed",
  }), {
    path: "/api/sessions/session-1/dag-draft",
    body: { inputs: { goal: "Investigate" } },
  });
});

import test from "node:test";
import assert from "node:assert/strict";

import { buildMissionUiPlan } from "../src/mission-ui-planner.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runProactiveSupervisionScan } from "../src/proactive-supervisor.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { listSupervisionAlerts } from "../src/supervision-store.js";
import {
  createStubExecutionAdapter,
  postJson,
  putJson,
  resetTestRoot,
  seedAgentProfile,
  seedSkill,
  seedTemplate,
  startTestServer,
} from "./helpers.js";

test("SUP-01 supervision scans persist and deduplicate actionable configuration alerts", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a supervised task",
      created_by: "test",
    });
    assert.equal(created.status, 201);
    const first = runProactiveSupervisionScan({ now: "2026-07-13T10:00:00.000Z" });
    const second = runProactiveSupervisionScan({ now: "2026-07-13T10:01:00.000Z" });
    assert.equal(first.open_alerts.length, 1);
    assert.equal(second.open_alerts.length, 1);
    assert.equal(first.open_alerts[0].alert_id, second.open_alerts[0].alert_id);
    assert.equal(second.open_alerts[0].occurrence_count, 2);
    assert.equal(listSupervisionAlerts({ status: "open" })[0].recommended_action, "open-task-settings");

    const response = await fetch(`${server.baseUrl}/api/supervision/alerts?status=open`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.items.length, 1);

    const connection = upsertProviderConnection({
      connection_id: "resolved-supervisor-provider",
      name: "Resolved Supervisor Provider",
      agent_runtime: "codex",
      provider: "openai",
      protocol: "codex-appserver",
      base_url: "https://model.example",
      models: ["resolved-model"],
      default_model: "resolved-model",
      credential_source: "managed",
      credential_env: "OPENAI_API_KEY",
      status: "active",
      metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified",
      tested_at: "2026-07-13T10:01:30.000Z",
      detail: "verified for alert recovery",
      duration_ms: 1,
      model: "resolved-model",
    });
    const session = getSession(created.body.session.session_id)!;
    session.metadata = {
      ...(session.metadata || {}),
      conversation_provider_connection_id: connection.connection_id,
      conversation_model: "resolved-model",
      agent_binding_snapshot: null,
    };
    saveSession(session);
    const recovered = runProactiveSupervisionScan({ now: "2026-07-13T10:02:00.000Z" });
    assert.equal(recovered.open_alerts.filter((item) => item.category === "configuration").length, 0);
    assert.ok(recovered.resolved_alerts.includes(first.open_alerts[0].alert_id));
  } finally {
    await server.close();
  }
});

test("SUP-01 accepts the verified Provider Connection and model bound to the Session", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "session-supervisor-provider",
    name: "Session Supervisor Provider",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    base_url: "https://model.example",
    models: ["session-model"],
    default_model: "session-model",
    credential_source: "managed",
    credential_env: "OPENAI_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: "2026-07-13T10:00:00.000Z",
    detail: "verified for supervision",
    duration_ms: 1,
    model: "session-model",
  });
  createSession({
    initial_message: "Use this explicitly selected model",
    created_by: "test",
    provider_connection_id: connection.connection_id,
    model: "session-model",
  });

  const scan = runProactiveSupervisionScan({ now: "2026-07-13T10:01:00.000Z" });
  assert.equal(scan.open_alerts.filter((item) => item.category === "configuration").length, 0);
  assert.equal(listSupervisionAlerts({ status: "open" }).length, 0);
});

test("SUP-01 ignores stale conversational drafts without execution intent", () => {
  resetTestRoot();
  const session = createSession({
    initial_message: "An old task that never reached execution",
    created_by: "test",
  });
  session.updated_at = "2026-07-10T00:00:00.000Z";
  session.metadata = {
    ...(session.metadata || {}),
    latest_orchestrator_intent: "clarify",
    pending_decision: "What constraints matter?",
    workspace_state: {
      next_recommended_action: "clarify",
      pending_decision: "What constraints matter?",
    },
  };
  saveSession(session);

  const scan = runProactiveSupervisionScan({ now: "2026-07-13T10:00:00.000Z" });
  assert.equal(scan.open_alerts.filter((item) => item.category === "configuration").length, 0);
});

test("AI-01 Autopilot persists policy without authorizing or creating an Agent DAG", async () => {
  resetTestRoot();
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  const previousLegacyRunCreation = process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION;
  process.env.OPENAI_API_KEY = "test-autopilot-provider-key";
  process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = "0";
  seedSkill({ skill_id: "coding-agent", name: "Coding Agent" });
  seedSkill({ skill_id: "artifact-code", name: "Code Artifact" });
  seedSkill({ skill_id: "test-driven-development", name: "Test Driven Development" });
  const connection = upsertProviderConnection({
    connection_id: "autopilot-provider",
    name: "Autopilot Provider",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    base_url: null,
    models: ["gpt-test"],
    default_model: "gpt-test",
    credential_source: "environment",
    credential_env: "OPENAI_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: "2026-07-13T10:00:00.000Z",
    detail: "verified for test",
    duration_ms: 1,
    model: "gpt-test",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    runtime_agent_ref: "backend",
    agent_runtime: "codex",
    provider_connection_id: connection.connection_id,
    default_skills: ["coding-agent"],
  });
  seedAgentProfile({
    profile_id: "default-agent",
    name: "Default Agent",
    runtime_agent_ref: "default",
    agent_runtime: "codex",
    provider_connection_id: connection.connection_id,
    metadata: { product_autonomy_mode: "autopilot" },
  });
  seedTemplate();
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Build and verify a small change",
      created_by: "test",
    });
    const sessionId = created.body.session.session_id;
    const configured = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/autopilot`, {
      mode: "autopilot",
      max_iterations: 6,
      max_runtime_minutes: 30,
    });
    assert.equal(configured.status, 200);
    const resumed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/autopilot/resume`, {});
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.status, "waiting_human", JSON.stringify(resumed.body));
    assert.equal(resumed.body.phase, "proposal_review");
    assert.equal(resumed.body.last_action, "wait_for_proposal_confirmation");
    assert.equal(resumed.body.pending_gate, "start_confirmation");

    const workspaceResponse = await fetch(`${server.baseUrl}/api/sessions/${sessionId}`);
    const workspace = await workspaceResponse.json();
    assert.equal(workspace.agent_dag, null);
    assert.equal(workspace.dag_proposal ?? null, null);
    assert.equal(workspace.session.metadata.latest_agent_dag_id, undefined);
    assert.equal(workspace.latest_run, null);
    assert.equal(workspace.autopilot.mode, "autopilot");
    assert.equal(workspace.autopilot.status, "waiting_human");
    assert.equal(workspace.ui_plan.version, 1);
  } finally {
    await server.close();
    if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAiKey;
    if (previousLegacyRunCreation === undefined) delete process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION;
    else process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = previousLegacyRunCreation;
  }
});

test("GENUI-01 emits only registered components and keeps technical details advanced", () => {
  const plan = buildMissionUiPlan({
    session: {
      session_id: "session-ui",
      title: "Adaptive workspace",
      status: "running",
      created_by: "test",
      created_at: "2026-07-13T10:00:00.000Z",
      updated_at: "2026-07-13T10:00:00.000Z",
      current_goal: "Show the right workspace",
      current_plan_summary: null,
      latest_run_id: "run-ui",
      active_run_ids: ["run-ui"],
      last_orchestrator_message_id: null,
      confirmed_plan_revision: null,
      confirmed_plan_option: null,
      confirmed_proposal_id: null,
      archived: false,
      archived_at: null,
      archived_by: null,
      hidden: false,
      hidden_at: null,
      hidden_by: null,
      metadata: {},
    },
    run: {
      run_id: "run-ui",
      template_id: "template-ui",
      template_version: 1,
      workspace_id: "default",
      requested_by: "test",
      intent: "Show the right workspace",
      status: "running",
      current_summary: "Working",
      waiting_reason: null,
      blocked_reason: null,
      started_at: "2026-07-13T10:00:00.000Z",
      finished_at: null,
      last_event_id: null,
      created_at: "2026-07-13T10:00:00.000Z",
      updated_at: "2026-07-13T10:00:00.000Z",
      inputs: {},
      proposal_id: null,
    },
    pendingApprovals: 0,
    pendingHumanInputs: 0,
    resultCount: 0,
    qualityState: "unchecked",
    alerts: [],
    autopilot: null,
  });
  const allowed = new Set([
    "task_guidance",
    "decision_queue",
    "progress_summary",
    "result_gallery",
    "quality_summary",
    "repair_recommendation",
    "conversation",
    "technical_details",
  ]);
  assert.ok(plan.blocks.every((block) => allowed.has(block.component)));
  assert.equal(plan.blocks.find((block) => block.component === "technical_details")?.visibility, "advanced");
  assert.equal(plan.phase, "running");
});

test("GENUI-01 projects canonical Agent DAG progress without a legacy Run", () => {
  const plan = buildMissionUiPlan({
    session: {
      session_id: "session-dag-ui", title: "Canonical execution", status: "running", created_by: "test",
      created_at: "2026-07-13T10:00:00.000Z", updated_at: "2026-07-13T10:00:00.000Z",
      current_goal: "Execute the DAG", current_plan_summary: null, latest_run_id: null, active_run_ids: [],
      last_orchestrator_message_id: null, confirmed_plan_revision: null, confirmed_plan_option: null,
      confirmed_proposal_id: null, archived: false, archived_at: null, archived_by: null, hidden: false,
      hidden_at: null, hidden_by: null, metadata: { latest_agent_dag_id: "dag-ui" },
    },
    run: null,
    executionStatus: "running",
    pendingApprovals: 0, pendingHumanInputs: 0, resultCount: 0, qualityState: "unchecked", alerts: [], autopilot: null,
  });

  assert.equal(plan.phase, "running");
  assert.ok(plan.blocks.some((block) => block.component === "progress_summary"));
});

test("GENUI-01 keeps an unplanned task in conversation-first clarification", () => {
  const plan = buildMissionUiPlan({
    session: {
      session_id: "session-clarify",
      title: "Clarify before planning",
      status: "draft",
      created_by: "test",
      created_at: "2026-07-13T10:00:00.000Z",
      updated_at: "2026-07-13T10:00:00.000Z",
      current_goal: "Plan a short trip",
      current_plan_summary: null,
      latest_run_id: null,
      active_run_ids: [],
      last_orchestrator_message_id: null,
      confirmed_plan_revision: null,
      confirmed_plan_option: null,
      confirmed_proposal_id: null,
      archived: false,
      archived_at: null,
      archived_by: null,
      hidden: false,
      hidden_at: null,
      hidden_by: null,
      metadata: {
        workspace_state: {
          stage: "understand",
          next_recommended_action: "clarify",
        },
      },
    },
    run: null,
    pendingApprovals: 0,
    pendingHumanInputs: 0,
    resultCount: 0,
    qualityState: "unchecked",
    alerts: [],
    autopilot: null,
  });

  assert.equal(plan.phase, "clarify");
  assert.equal(plan.primary_action, "review-task-conversation");
  const conversation = plan.blocks.find((block) => block.component === "conversation");
  assert.equal(conversation?.visibility, "primary");
  assert.equal(conversation?.priority, 10);
});

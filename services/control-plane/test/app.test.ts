import test from "node:test";
import assert from "node:assert/strict";
import { listApprovals, saveApproval } from "../src/approval-store.js";
import { listArtifacts, saveArtifact } from "../src/artifact-store.js";
import { createDagPatch } from "../src/dag-patch-store.js";
import { appendRunEvent, listRunEvents } from "../src/event-store.js";
import { listHumanInputs } from "../src/human-input-store.js";
import { listNodeRuns } from "../src/node-run-store.js";
import { getRunPlan } from "../src/run-plan-store.js";
import { getRun, saveRun } from "../src/run-store.js";
import { addAgentDagTask, createAgentDag, createAgentDagGate, getAgentDag } from "../src/agent-orchestration-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createConversationAction, markConversationActionPendingApproval } from "../src/conversation-action-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createHumanInputRecord, saveHumanInput } from "../src/human-input-store.js";
import { saveEvaluation } from "../src/evaluation/evaluation-store.js";
import { saveScorecard } from "../src/evaluation/scorecard-store.js";
import { saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { saveWorkerEvidence } from "../src/runtime/worker-evidence-store.js";
import { beginTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { buildDispatchEnvelope } from "../src/adapter-contracts.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import { buildLocalRuntimeWorkerDispatcher } from "../src/local-runtime-worker-dispatcher.js";
import { InProcessRuntimeWorkerClient } from "../src/in-process-runtime-worker-client.js";
import type { RuntimeDispatcher } from "../src/runtime-dispatcher.js";
import type { RuntimeWorkerJob } from "../src/runtime-protocol.js";
import {
  cleanupTestArtifacts,
  createStubExecutionAdapter,
  getJson,
  postJson,
  putJson,
  resetTestRoot,
  seedAgentProfile,
  seedSkill,
  seedTemplate,
  startTestServer,
  buildPublishedTemplate,
} from "./helpers.js";

function configureEnv(overrides: Record<string, string> = {}) {
  process.env.MY_MATE_ENABLE_LOCAL_EXECUTION = "true";
  process.env.MY_MATE_EXECUTION_ADAPTER = "local";
  process.env.MY_MATE_AUTO_APPROVE_HUMAN_GATES = "false";
  process.env.MY_MATE_RUNTIME_REPORT_TOKEN = "test-callback-token";
  delete process.env.MY_MATE_OBSERVABILITY_RETENTION_HOURS;
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
}

function seedNativeTestAgent(agentId = "backend") {
  const connectionId = `connection-${agentId}`;
  const connection = upsertProviderConnection({
    connection_id: connectionId,
    name: `${agentId} Test Provider`,
    agent_runtime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    models: ["test-model"],
    default_model: "test-model",
    credential_source: "managed",
    api_key: "native-test-secret",
    credential_env: "OPENAI_API_KEY",
    status: "active",
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test fixture verified",
    duration_ms: 1,
    model: "test-model",
  });
  upsertAgentDefinition({
    agentId,
    name: agentId,
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connectionId,
        model: "test-model",
        allow_runtime_override: false,
      },
      skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: true },
    },
  });
}

async function createRunForTest(serverBaseUrl: string, input?: {
  intent?: string;
  templateId?: string;
  goal?: string;
}) {
  return await postJson(`${serverBaseUrl}/api/runs`, {
    intent: input?.intent || "Test run",
    template_id: input?.templateId || "mobile-test-template",
    inputs: {
      goal: input?.goal || "Verify control-plane behavior",
    },
    validation_mode: "warn",
  });
}

function seedCompareTemplates() {
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    default_skills: ["coding-agent"],
  });
  seedAgentProfile({
    profile_id: "review-agent",
    name: "Review Agent",
    default_skills: ["coding-agent"],
  });
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Review Gate Alternative",
      description: "Alternative workflow with an explicit review gate",
      agent_profile_bindings: {
        backend: "backend",
        "review-agent": "review-agent",
      },
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "review_gate",
          name: "Review Gate",
          type: "approval",
          agent_profile: "review-agent",
          allowed_skills: ["coding-agent"],
          config: {
            output_contract: {
              expected_artifacts: ["review-notes"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 600,
          parallelism: 1,
          approval_kind: "human_review",
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_backend",
          to: "review_gate",
          condition: null,
          label: "review",
        },
      ],
    }),
  );
}

function runtimeGraphNode(input: {
  id: string;
  name: string;
  type?: string;
  approvalKind?: string | null;
  humanInputSchema?: Record<string, unknown> | null;
  expectedArtifacts?: string[];
  workPackage?: { key: string; label: string; order: number };
}) {
  return {
    id: input.id,
    name: input.name,
    type: input.type || "agent_task",
    agent_profile: "backend",
    allowed_skills: ["coding-agent"],
    config: {
      allowed_tools: ["read", "write", "shell"],
      output_contract: {
        expected_artifacts: input.expectedArtifacts || ["agent-report"],
      },
    },
    retry_policy: {
      max_attempts: 1,
      backoff_seconds: 5,
    },
    timeout_seconds: 900,
    parallelism: 1,
    approval_kind: input.approvalKind ?? null,
    human_input_schema: input.humanInputSchema ?? null,
    work_package: input.workPackage,
  };
}

function seedRuntimeGraphTemplate(input?: {
  templateId?: string;
  nodes?: Array<Record<string, unknown>>;
  edges?: Array<Record<string, unknown>>;
}) {
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    default_skills: ["coding-agent"],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: input?.templateId || "runtime-graph-template",
      name: "Runtime Graph Template",
      nodes:
        input?.nodes || [
          runtimeGraphNode({
            id: "collect_context",
            name: "Collect Context",
            expectedArtifacts: ["research-notes"],
            workPackage: { key: "research", label: "Research", order: 10 },
          }),
          runtimeGraphNode({
            id: "deliver_summary",
            name: "Final Delivery",
            expectedArtifacts: ["final-report"],
            workPackage: { key: "deliver", label: "Delivery", order: 20 },
          }),
        ],
      edges:
        input?.edges || [
          {
            from: "collect_context",
            to: "deliver_summary",
            condition: null,
            label: "then",
          },
        ],
    }),
  );
}

test("health exposes runtime storage and execution adapter kinds", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const health = await getJson(`${server.baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.status, "ok");
    assert.equal(health.body.storage.backend_kind, "file-json");
    assert.equal(health.body.storage.selection_reason, "legacy_file_json");
    assert.equal(health.body.storage.auto_migration, "not_requested");
    assert.equal(health.body.storage.migration, null);
    assert.equal(health.body.relational.primary_domains.length, 0);
    assert.equal(health.body.relational.primary_compatible, true);
    assert.equal(health.body.execution.adapter_kind, "stub");
  } finally {
    await server.close();
  }
});

test("mobile workflow detail and inbox prefer canonical AgentDag gates", async () => {
  resetTestRoot();
  configureEnv();
  const connection = upsertProviderConnection({
    connection_id: "mobile-workflow-provider",
    name: "Mobile Workflow Provider",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    models: ["mobile-test-model"],
    default_model: "mobile-test-model",
    credential_source: "managed",
    api_key: "mobile-workflow-secret",
    credential_env: "OPENAI_API_KEY",
    status: "active",
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "mobile-test-model",
  });
  upsertAgentDefinition({
    agentId: "mobile-workflow-agent",
    name: "Mobile Workflow Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "mobile-test-model",
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const session = createSession({ initial_message: "Canonical mobile workflow", created_by: "test" });
  const binding = createAgentBindingSnapshot({ agentId: "mobile-workflow-agent" });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "mobile-workflow-canonical",
    title: "Canonical Mobile Workflow",
    objective: "Expose the canonical workflow to Mobile",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const added = addAgentDagTask({
    dag,
    name: "Wait for mobile approval",
    objective: "Wait for a mobile approval",
    binding,
    humanGate: {
      gate_type: "approval",
      prompt: "Approve from Mobile",
      input_schema: { type: "object", properties: {} },
      auto_resume: false,
    },
    idempotencyKey: "mobile-workflow-gate-node",
  });
  const gate = createAgentDagGate({ dag: added.dag, node: added.node, task: added.task });
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });

  try {
    const detail = await getJson(`${server.baseUrl}/api/mobile/workflows/${dag.dag_id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.workflow.workflow_run_id, dag.dag_id);
    assert.equal(detail.body.workflow.objective, "Expose the canonical workflow to Mobile");
    assert.deepEqual(detail.body.workflow.available_actions, ["run", "cancel"]);
    assert.equal(detail.body.gates[0].gate_id, gate.gate_id);

    const home = await getJson(`${server.baseUrl}/api/mobile/home`);
    assert.equal(home.body.focus_workflow.workflow_run_id, dag.dag_id);
    assert.equal(home.body.focus_run, null);
    assert.equal(home.body.overview.total_runs, 1);
    assert.equal(home.body.overview.active_runs, 0);
    assert.equal(home.body.overview.waiting_runs, 1);
    assert.equal(home.body.overview.pending_approval_count, 1);
    assert.equal(home.body.inbox.pending_count, 1);

    const workflows = await getJson(`${server.baseUrl}/api/mobile/workflows`);
    assert.equal(workflows.status, 200);
    assert.equal(workflows.body.items[0].workflow_run_id, dag.dag_id);

    const inbox = await getJson(`${server.baseUrl}/api/mobile/inbox`);
    const item = inbox.body.items.find((candidate: { gate_id?: string }) => candidate.gate_id === gate.gate_id);
    assert.ok(item);
    assert.equal(item.run_id, null);
    assert.equal(item.workflow_run_id, dag.dag_id);
    assert.equal(item.request_id, gate.gate_id);
    assert.equal(item.node_run_id, null);
    assert.equal(item.source, "workflow_gate");
    assert.equal(item.actionable, true);
  } finally {
    await server.close();
  }
});

test("mobile inbox exposes Desktop-attested conversation approvals as read-only items", async () => {
  resetTestRoot();
  configureEnv();
  const session = createSession({ initial_message: "Create a governed document", created_by: "test" });
  const action = markConversationActionPendingApproval(createConversationAction({
    workspaceId: "default",
    sessionId: session.session_id,
    toolCallId: "mobile-conversation-approval-call",
    toolName: "document_create",
    arguments: { output_name: "report.docx" },
    riskLevel: "T2",
    executor: "runtime-worker",
  }), {
    type: "capability.approve",
    capability_id: "document_create",
    executor: "worker",
    risk_level: "T2",
    arguments: { output_name: "report.docx" },
  });
  const otherWorkspaceSession = createSession({ initial_message: "Other workspace approval", created_by: "test" });
  otherWorkspaceSession.workspace_id = "other-workspace";
  saveSession(otherWorkspaceSession);
  const otherWorkspaceAction = markConversationActionPendingApproval(createConversationAction({
    workspaceId: "other-workspace",
    sessionId: otherWorkspaceSession.session_id,
    toolCallId: "mobile-conversation-approval-other-workspace",
    toolName: "workspace_run_command",
    arguments: { command: "echo hidden" },
    riskLevel: "T2",
    executor: "runtime-worker",
  }), {
    type: "capability.approve",
    capability_id: "workspace_run_command",
    executor: "worker",
    risk_level: "T2",
    arguments: { command: "echo hidden" },
  });
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });

  try {
    const inbox = await getJson(`${server.baseUrl}/api/mobile/inbox`);
    assert.equal(inbox.status, 200);
    const item = inbox.body.items.find((candidate: { request_id?: string }) => candidate.request_id === action.approval_id);
    assert.ok(item);
    assert.equal(item.source, "conversation_action");
    assert.equal(item.desktop_required, true);
    assert.equal(item.actionable, false);
    assert.equal(item.run_id, null);
    assert.equal(item.workflow_run_id, null);
    assert.equal(item.gate_id, null);
    assert.equal(item.session_id, session.session_id);
    assert.equal(item.action_id, action.action_id);
    assert.deepEqual(item.next_actions, ["open_desktop"]);
    assert.match(item.blocked_reason, /Desktop/u);
    assert.equal(
      inbox.body.items.some((candidate: { request_id?: string }) => candidate.request_id === otherWorkspaceAction.approval_id),
      false,
    );
    const home = await getJson(`${server.baseUrl}/api/mobile/home`);
    assert.equal(
      home.body.recent_sessions.some((candidate: { session_id?: string }) => candidate.session_id === otherWorkspaceSession.session_id),
      false,
    );

    const bypass = await postJson(
      `${server.baseUrl}/api/approvals/${encodeURIComponent(action.approval_id!)}/approve`,
      {},
    );
    assert.equal(bypass.status, 409);
    assert.equal(bypass.body.code, "desktop_attestation_required");
  } finally {
    await server.close();
  }
});

test("dashboard summary exposes workload health and intervention backlogs", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";
  let sessionId = "";

  try {
    const createdSession = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare dashboard summary regression",
    });
    assert.equal(createdSession.status, 201);
    sessionId = createdSession.body.session.session_id;

    const createdRun = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Exercise dashboard summary",
      },
      validation_mode: "warn",
    });
    assert.equal(createdRun.status, 201);
    runId = createdRun.body.run_id;

    const run = getRun(runId);
    assert.ok(run);
    run.status = "failed";
    run.current_summary = "Runtime callback reported failure";
    run.updated_at = "2026-07-07T09:30:00.000Z";
    run.waiting_reason = null;
    run.blocked_reason = null;
    run.finished_at = "2026-07-07T09:30:00.000Z";
    saveRun(run);

    appendRunEvent({
      run_id: runId,
      type: "run.failed",
      actor_type: "system",
      actor_id: "scheduler",
      payload: {
        reason: "synthetic failure",
      },
      created_at: "2026-07-07T09:30:00.000Z",
    });

    saveApproval({
      approval_id: "apr_dashboard_001",
      run_id: runId,
      node_run_id: "node-dashboard-001",
      kind: "review",
      status: "pending",
      summary: "Review the failed step",
      requested_at: "2026-07-07T09:31:00.000Z",
      resolved_at: null,
    });

    saveHumanInput(
      createHumanInputRecord({
        runId,
        nodeRunId: "node-dashboard-002",
        summary: "Provide corrected input",
        inputSchema: {
          type: "object",
          properties: {
            answer: { type: "string" },
          },
        },
        requestedAt: "2026-07-07T09:32:00.000Z",
      }),
    );

    createDagPatch({
      sessionId,
      runId,
      interventionId: null,
      requestedBy: "demo-user",
      status: "needs_confirmation",
      reason: "Pause and retry after review",
      summary: "Pause the run and retry after inspection",
      operations: [
        {
          op: "pause_for_replan",
          reason: "Pause before retry",
          supported: true,
        },
      ],
      requiresConfirmation: true,
      applySupported: true,
      unsupportedReason: null,
      createdAt: "2026-07-07T09:33:00.000Z",
    });

    const summary = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.observability.query.index_schema_version, 2);
    assert.equal(summary.body.observability.query.indexed_runs, 1);
    assert.equal(summary.body.observability.query.rebuilt_runs, 1);
    assert.equal(summary.body.runtime_health.storage_backend_kind, "file-json");
    assert.equal(summary.body.runtime_health.execution_adapter_kind, "stub");
    assert.equal(summary.body.runtime_health.attention_tone, "danger");
    assert.equal(summary.body.workload.runs.total, 1);
    assert.equal(summary.body.workload.runs.recently_failed, 1);
    assert.equal(summary.body.backlog.pending_approvals, 1);
    assert.equal(summary.body.backlog.pending_human_inputs, 1);
    assert.equal(summary.body.backlog.pending_patch_confirmations, 1);
    assert.equal(summary.body.hotspots.recently_failed_runs[0].run_id, runId);
    assert.equal(summary.body.hotspots.recently_failed_runs[0].session_id, sessionId);
    assert.equal(summary.body.hotspots.recently_failed_runs[0].latest_failure_event_type, "run.failed");
    assert.equal(summary.body.hotspots.approval_backlog[0].approval_id, "apr_dashboard_001");
    assert.equal(summary.body.hotspots.approval_backlog[0].session_id, sessionId);
    assert.equal(summary.body.hotspots.human_input_backlog[0].session_id, sessionId);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
      sessionId,
    });
  }
});

test("dashboard summary sorts hotspots and uses warn tone without failures", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runIdA = "";
  let runIdB = "";
  let sessionId = "";
  let sessionIdB = "";

  try {
    const createdSession = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare dashboard hotspot ordering regression",
    });
    assert.equal(createdSession.status, 201);
    sessionId = createdSession.body.session.session_id;

    const createdRunA = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Exercise waiting summary A",
      },
      validation_mode: "warn",
    });
    assert.equal(createdRunA.status, 201);
    runIdA = createdRunA.body.run_id;

    const createdSessionB = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare dashboard hotspot ordering regression B",
    });
    assert.equal(createdSessionB.status, 201);
    sessionIdB = createdSessionB.body.session.session_id;

    const createdRunB = await postJson(`${server.baseUrl}/api/sessions/${sessionIdB}/runs`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Exercise waiting summary B",
      },
      validation_mode: "warn",
    });
    assert.equal(createdRunB.status, 201);
    runIdB = createdRunB.body.run_id;

    const runA = getRun(runIdA);
    const runB = getRun(runIdB);
    assert.ok(runA);
    assert.ok(runB);

    runA.status = "waiting_human";
    runA.current_summary = "Awaiting user input";
    runA.waiting_reason = "Need clarification";
    runA.blocked_reason = null;
    runA.updated_at = "2026-07-07T09:30:00.000Z";
    saveRun(runA);

    runB.status = "blocked";
    runB.current_summary = "Blocked on review";
    runB.waiting_reason = null;
    runB.blocked_reason = "Awaiting approval";
    runB.updated_at = "2026-07-07T09:35:00.000Z";
    saveRun(runB);

    saveApproval({
      approval_id: "apr_dashboard_002",
      run_id: runIdB,
      node_run_id: "node-dashboard-010",
      kind: "review",
      status: "pending",
      summary: "Review the blocked step",
      requested_at: "2026-07-07T09:36:00.000Z",
      resolved_at: null,
    });

    const summary = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.runtime_health.attention_tone, "warn");
    assert.equal(summary.body.workload.runs.stuck, 2);
    assert.equal(summary.body.workload.runs.recently_failed, 0);
    assert.equal(summary.body.hotspots.waiting_runs.length, 2);
    assert.equal(summary.body.hotspots.waiting_runs[0].run_id, runIdB);
    assert.equal(summary.body.hotspots.waiting_runs[0].session_id, sessionIdB);
    assert.equal(summary.body.hotspots.waiting_runs[0].summary, "Awaiting approval");
    assert.equal(summary.body.hotspots.waiting_runs[1].run_id, runIdA);
    assert.equal(summary.body.hotspots.waiting_runs[1].session_id, sessionId);
    assert.equal(summary.body.hotspots.waiting_runs[1].summary, "Need clarification");
    assert.equal(summary.body.hotspots.approval_backlog[0].session_id, sessionIdB);
    assert.equal(summary.body.hotspots.recently_failed_runs.length, 0);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId: runIdA,
      sessionId,
    });
    cleanupTestArtifacts({
      runId: runIdB,
      sessionId: sessionIdB,
    });
  }
});

test("dashboard observability correlates latency retries usage trace and evaluation", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  const runId = "run-dashboard-observability";
  const now = Date.now();
  const startedAt = new Date(now - 60_000).toISOString();
  const firstFinishedAt = new Date(now - 30_000).toISOString();
  const finishedAt = new Date(now).toISOString();

  try {
    saveRun({
      run_id: runId,
      template_id: "observability-template",
      template_version: 1,
      workspace_id: "default",
      requested_by: "test-user",
      intent: "Correlate runtime observability",
      status: "completed",
      current_summary: "Observability fixture completed",
      waiting_reason: null,
      blocked_reason: null,
      started_at: startedAt,
      finished_at: finishedAt,
      last_event_id: null,
      created_at: startedAt,
      updated_at: finishedAt,
      inputs: {},
      proposal_id: null,
      source_run_id: null,
      rerun_reason: null,
      rerun_idempotency_key: null,
    });
    saveRuntimeJobRecord({
      job_id: "job-observability-1",
      run_id: runId,
      node_run_id: "node-observability",
      attempt: 1,
      dispatch_sequence: 1,
      status: "failed",
      worker_id: "worker-observability",
      lease_id: "lease-observability-1",
      target_kind: "docker-worker",
      agent_runtime: "codex",
      runtime_agent_ref: "codex:test",
      created_at: startedAt,
      accepted_at: startedAt,
      finished_at: firstFinishedAt,
      last_event_id: null,
      last_error: "Synthetic first-attempt failure",
      compatibility: { adapter_kind: null, dispatch_id: null, provider_refs: {} },
      job: {
        node_id: "node-observability",
        node_name: "Observed Agent Task",
        envelope: { agent_id: "observed-agent" },
      } as never,
    });
    saveRuntimeJobRecord({
      job_id: "job-observability-2",
      run_id: runId,
      node_run_id: "node-observability",
      attempt: 2,
      dispatch_sequence: 2,
      status: "completed",
      worker_id: "worker-observability",
      lease_id: "lease-observability-2",
      target_kind: "docker-worker",
      agent_runtime: "codex",
      runtime_agent_ref: "codex:test",
      created_at: firstFinishedAt,
      accepted_at: firstFinishedAt,
      finished_at: finishedAt,
      last_event_id: null,
      last_error: null,
      compatibility: { adapter_kind: null, dispatch_id: null, provider_refs: {} },
      job: {
        node_id: "node-observability",
        node_name: "Observed Agent Task",
        envelope: { agent_id: "observed-agent" },
      } as never,
    });
    saveWorkerEvidence({
      evidence_schema_version: 2,
      evidence_id: "usage-observability",
      run_id: runId,
      node_run_id: "node-observability",
      job_id: "job-observability-2",
      worker_id: "worker-observability",
      sequence: 1,
      kind: "usage",
      source: { provider: "openai", model: "fixture-model", native_event_id: "usage-native", synthetic: false },
      trace: { trace_id: `trace:${runId}`, span_id: "span-observability", parent_span_id: null, tool_call_id: null },
      summary: "Provider usage",
      input_ref: null,
      output_ref: null,
      storage_uri: null,
      inline_payload: null,
      usage: {
        availability: "available",
        input_tokens: 100,
        output_tokens: 40,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 10,
        total_tokens: 150,
        duration_ms: 30_000,
        turn_count: 1,
        provider_reported_cost: { currency: "USD", amount_decimal: "0.12" },
        estimated_cost: { currency: "USD", amount_decimal: "0.10", catalog_id: "test", catalog_version: "1" },
      },
      redaction_status: "not_required",
      created_at: finishedAt,
    });
    appendRunEvent({
      run_id: runId,
      type: "evaluation.completed",
      actor_type: "system",
      actor_id: "evaluation-engine",
      payload: { evaluation_id: "evaluation-observability" },
      created_at: finishedAt,
    });
    saveScorecard({
      schema_version: 1,
      scorecard_id: "scorecard-observability",
      run_id: runId,
      snapshot_id: "snapshot-observability",
      evidence_digest: `sha256:${"a".repeat(64)}`,
      profile: "pipeline-v1",
      policy_version: 1,
      enforcement: "advisory",
      pipeline_verdict: "pass",
      contract_verdict: "pass",
      gate_verdict: "pass",
      passed_checks: 1,
      total_checks: 1,
      hard_error_count: 0,
      warning_count: 0,
      blind_spot_count: 0,
      findings: [],
      created_at: finishedAt,
    });
    saveEvaluation({
      schema_version: 1,
      evaluation_id: "evaluation-observability",
      run_id: runId,
      snapshot_id: "snapshot-observability",
      evidence_digest: `sha256:${"a".repeat(64)}`,
      scorecard_id: "scorecard-observability",
      evaluator: { id: "deterministic-v1", kind: "deterministic", version: "1", provider: null, model: null, prompt_version: null },
      pipeline_verdict: "pass",
      contract_verdict: "pass",
      evidence_verdict: "complete",
      usage_verdict: "partial",
      quality_verdict: "pass",
      gate_verdict: "pass",
      findings: [],
      evaluator_usage: null,
      status: "completed",
      attempt: 1,
      created_at: finishedAt,
      started_at: finishedAt,
      completed_at: finishedAt,
      error: null,
    });

    const summary = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.observability.reliability.runs_observed, 1);
    assert.equal(summary.body.observability.reliability.run_success_rate, 1);
    assert.equal(summary.body.observability.reliability.jobs_observed, 2);
    assert.equal(summary.body.observability.reliability.retry_attempts, 1);
    assert.equal(summary.body.observability.reliability.retry_rate, 0.5);
    assert.equal(summary.body.observability.latency.run_duration.p95_ms, 60_000);
    assert.equal(summary.body.observability.latency.job_duration.p95_ms, 30_000);
    assert.equal(summary.body.observability.usage.model_jobs, 2);
    assert.equal(summary.body.observability.usage.token_completeness, "partial");
    assert.equal(summary.body.observability.usage.total_tokens, 150);
    assert.equal(summary.body.observability.usage.provider_reported_costs.USD, "0.12");
    assert.equal(summary.body.observability.cost_report.basis, "provider_reported_preferred");
    assert.equal(summary.body.observability.cost_report.coverage.model_jobs, 2);
    assert.equal(summary.body.observability.cost_report.coverage.costed_jobs, 1);
    assert.equal(summary.body.observability.cost_report.coverage.unavailable_jobs, 1);
    assert.equal(summary.body.observability.cost_report.coverage.cost_completeness, "partial");
    assert.equal(summary.body.observability.cost_report.totals.effective_costs.USD, "0.12");
    assert.equal(summary.body.observability.cost_report.totals.estimated_costs.USD, "0.1");
    assert.equal(summary.body.observability.cost_report.by_agent[0].key, "observed-agent");
    assert.equal(summary.body.observability.cost_report.by_agent[0].model_jobs, 2);
    assert.equal(summary.body.observability.cost_report.by_agent[0].failed_jobs, 1);
    assert.equal(summary.body.observability.cost_report.by_agent[0].retry_attempts, 1);
    assert.equal(summary.body.observability.cost_report.by_agent[0].effective_costs.USD, "0.12");
    assert.equal(
      summary.body.observability.cost_report.by_provider_model[0].key,
      "openai/fixture-model",
    );
    assert.equal(summary.body.observability.cost_report.by_work_package[0].key, "unpackaged");
    assert.equal(summary.body.observability.activity.at(-1).total_tokens, 150);
    assert.equal(summary.body.observability.correlations[0].trace_id, `trace:${runId}`);
    assert.equal(summary.body.observability.correlations[0].retry_count, 1);
    assert.equal(summary.body.observability.correlations[0].evaluation_id, "evaluation-observability");
    assert.equal(summary.body.observability.correlations[0].quality_verdict, "pass");

    const cached = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(cached.status, 200);
    assert.equal(cached.body.observability.query.rebuilt_runs, 0);

    appendRunEvent({
      run_id: runId,
      type: "run.completed",
      actor_type: "system",
      actor_id: "runtime-engine",
      created_at: finishedAt,
    });
    const refreshed = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.observability.query.rebuilt_runs, 1);
    assert.equal(refreshed.body.observability.correlations[0].event_count, 2);
  } finally {
    await server.close();
  }
});

test("dashboard observability filters indexed runs by window and status", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  const now = Date.now();
  const recentStarted = new Date(now - 60_000).toISOString();
  const recentFinished = new Date(now - 30_000).toISOString();
  const oldStarted = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
  const oldFinished = new Date(now - 10 * 24 * 60 * 60 * 1000 + 30_000).toISOString();
  const saveFixtureRun = (input: {
    runId: string;
    status: "completed" | "failed";
    startedAt: string;
    finishedAt: string;
  }) => saveRun({
    run_id: input.runId,
    template_id: "observability-filter-template",
    template_version: 1,
    workspace_id: "default",
    requested_by: "test-user",
    intent: `Filter ${input.status} ${input.runId}`,
    status: input.status,
    current_summary: `Filter fixture ${input.status}`,
    waiting_reason: null,
    blocked_reason: null,
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    last_event_id: null,
    created_at: input.startedAt,
    updated_at: input.finishedAt,
    inputs: {},
    proposal_id: null,
    source_run_id: null,
    rerun_reason: null,
    rerun_idempotency_key: null,
  });

  try {
    saveFixtureRun({ runId: "run-filter-completed", status: "completed", startedAt: recentStarted, finishedAt: recentFinished });
    saveFixtureRun({ runId: "run-filter-failed", status: "failed", startedAt: recentStarted, finishedAt: recentFinished });
    saveFixtureRun({ runId: "run-filter-old", status: "completed", startedAt: oldStarted, finishedAt: oldFinished });

    const failed = await getJson(
      `${server.baseUrl}/api/dashboard/summary?window_hours=24&status=failed&correlation_limit=1`,
    );
    assert.equal(failed.status, 200);
    assert.equal(failed.body.observability.query.window_hours, 24);
    assert.equal(failed.body.observability.query.status, "failed");
    assert.equal(failed.body.observability.query.correlation_limit, 1);
    assert.equal(failed.body.observability.query.indexed_runs, 3);
    assert.equal(failed.body.observability.reliability.runs_observed, 1);
    assert.equal(failed.body.observability.reliability.failed_runs, 1);
    assert.equal(failed.body.observability.correlations.length, 1);
    assert.equal(failed.body.observability.correlations[0].run_id, "run-filter-failed");

    const completed = await getJson(
      `${server.baseUrl}/api/dashboard/summary?window_hours=168&status=completed`,
    );
    assert.equal(completed.status, 200);
    assert.equal(completed.body.observability.window.bucket_minutes, 360);
    assert.equal(completed.body.observability.reliability.runs_observed, 1);
    assert.equal(completed.body.observability.correlations[0].run_id, "run-filter-completed");

    for (const query of [
      "window_hours=0",
      "window_hours=721",
      "status=unknown",
      "correlation_limit=101",
      "compare=unknown",
      "compare=previous",
    ]) {
      const invalid = await getJson(`${server.baseUrl}/api/dashboard/summary?${query}`);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, "invalid_request");
    }
  } finally {
    await server.close();
  }
});

test("dashboard observability compares the current window with the previous period", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  const now = Date.now();
  const saveComparisonRun = (input: {
    runId: string;
    status: "completed" | "failed";
    startedOffsetHours: number;
    durationMinutes: number;
  }) => {
    const startedAt = new Date(now - input.startedOffsetHours * 60 * 60 * 1000).toISOString();
    const finishedAt = new Date(
      Date.parse(startedAt) + input.durationMinutes * 60 * 1000,
    ).toISOString();
    saveRun({
      run_id: input.runId,
      template_id: "observability-comparison-template",
      template_version: 1,
      workspace_id: "default",
      requested_by: "test-user",
      intent: `Comparison ${input.status}`,
      status: input.status,
      current_summary: `Comparison fixture ${input.status}`,
      waiting_reason: null,
      blocked_reason: null,
      started_at: startedAt,
      finished_at: finishedAt,
      last_event_id: null,
      created_at: startedAt,
      updated_at: finishedAt,
      inputs: {},
      proposal_id: null,
      source_run_id: null,
      rerun_reason: null,
      rerun_idempotency_key: null,
    });
  };

  try {
    saveComparisonRun({
      runId: "run-comparison-current",
      status: "failed",
      startedOffsetHours: 2,
      durationMinutes: 20,
    });
    saveComparisonRun({
      runId: "run-comparison-previous",
      status: "completed",
      startedOffsetHours: 26,
      durationMinutes: 10,
    });

    const response = await getJson(
      `${server.baseUrl}/api/dashboard/summary?window_hours=24&compare=previous`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.observability.query.compare, "previous");
    assert.equal(response.body.observability.comparison.mode, "previous_period");
    assert.equal(response.body.observability.comparison.coverage, "complete");
    assert.equal(response.body.observability.reliability.runs_observed, 1);
    assert.equal(response.body.observability.reliability.run_success_rate, 0);
    assert.equal(
      response.body.observability.comparison.metrics.run_success_rate.previous,
      1,
    );
    assert.equal(response.body.observability.comparison.metrics.run_success_rate.delta, -1);
    assert.equal(response.body.observability.comparison.metrics.run_success_rate.direction, "down");
    assert.equal(response.body.observability.comparison.metrics.run_success_rate.outcome, "regressed");
    assert.equal(response.body.observability.comparison.metrics.runs_observed.current, 1);
    assert.equal(response.body.observability.comparison.metrics.runs_observed.previous, 1);
  } finally {
    await server.close();
  }
});

test("dashboard retention prunes derived indexes without deleting canonical runs", async () => {
  resetTestRoot();
  configureEnv({ MY_MATE_OBSERVABILITY_RETENTION_HOURS: "24" });
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  const now = Date.now();
  const saveRetentionRun = (runId: string, offsetHours: number) => {
    const startedAt = new Date(now - offsetHours * 60 * 60 * 1000).toISOString();
    const finishedAt = new Date(Date.parse(startedAt) + 60_000).toISOString();
    saveRun({
      run_id: runId,
      template_id: "observability-retention-template",
      template_version: 1,
      workspace_id: "default",
      requested_by: "test-user",
      intent: `Retention ${runId}`,
      status: "completed",
      current_summary: "Retention fixture",
      waiting_reason: null,
      blocked_reason: null,
      started_at: startedAt,
      finished_at: finishedAt,
      last_event_id: null,
      created_at: startedAt,
      updated_at: finishedAt,
      inputs: {},
      proposal_id: null,
      source_run_id: null,
      rerun_reason: null,
      rerun_idempotency_key: null,
    });
  };

  try {
    saveRetentionRun("run-retention-recent", 2);
    saveRetentionRun("run-retention-old", 72);

    const legacy = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.observability.retention.applied, false);
    assert.equal(legacy.body.observability.query.indexed_runs, 2);
    assert.equal(legacy.body.observability.query.rebuilt_runs, 2);

    const bounded = await getJson(
      `${server.baseUrl}/api/dashboard/summary?window_hours=24&compare=previous`,
    );
    assert.equal(bounded.status, 200);
    assert.equal(bounded.body.observability.retention.enabled, true);
    assert.equal(bounded.body.observability.retention.applied, true);
    assert.equal(bounded.body.observability.retention.retention_hours, 24);
    assert.equal(bounded.body.observability.retention.retained_runs, 1);
    assert.equal(bounded.body.observability.retention.excluded_runs, 1);
    assert.equal(bounded.body.observability.retention.pruned_indexes, 1);
    assert.equal(bounded.body.observability.retention.canonical_data_retained, true);
    assert.equal(bounded.body.observability.comparison.coverage, "partial");
    assert.equal(getRun("run-retention-old")?.run_id, "run-retention-old");

    const rebuiltLegacy = await getJson(`${server.baseUrl}/api/dashboard/summary`);
    assert.equal(rebuiltLegacy.status, 200);
    assert.equal(rebuiltLegacy.body.observability.query.indexed_runs, 2);
    assert.equal(rebuiltLegacy.body.observability.query.rebuilt_runs, 1);
    assert.equal(rebuiltLegacy.body.observability.reliability.runs_observed, 2);
  } finally {
    delete process.env.MY_MATE_OBSERVABILITY_RETENTION_HOURS;
    await server.close();
  }
});

test("create run seeds scheduler state and mobile summary endpoint", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Mobile summary run",
      template_id: "mobile-test-template",
      inputs: {
        goal: "Verify mobile run summary",
      },
      validation_mode: "warn",
    });

    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;
    assert.equal(createRun.body.status, "queued");

    const run = getRun(runId);
    assert.ok(run);
    assert.equal(run?.status, "queued");
    assert.match(run?.current_summary || "", /ready for dispatch/i);

    const plan = getRunPlan(runId);
    assert.ok(plan);
    assert.equal(plan?.compiled_nodes.length, 1);
    assert.equal(plan?.compiled_nodes[0]?.status, "ready");

    const mobileRuns = await getJson(`${server.baseUrl}/api/mobile/runs`);
    assert.equal(mobileRuns.status, 200);
    const createdSummary = mobileRuns.body.items.find((item: { run_id: string }) => item.run_id === runId);
    assert.ok(createdSummary);
    assert.equal(createdSummary.active_task.status, "ready");
    assert.deepEqual(createdSummary.next_actions, []);

    const mobileDetail = await getJson(`${server.baseUrl}/api/mobile/runs/${runId}`);
    assert.equal(mobileDetail.status, 200);
    assert.equal(mobileDetail.body.run.run_id, runId);
    assert.equal(mobileDetail.body.tasks.length, 1);
    assert.equal(mobileDetail.body.tasks[0].status, "ready");
    assert.equal(mobileDetail.body.timeline[0].type, "run.created");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("run graph projects initial topology frontier and work package mapping", async () => {
  resetTestRoot();
  configureEnv();
  seedRuntimeGraphTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Runtime graph projection",
      template_id: "runtime-graph-template",
      inputs: {
        goal: "Runtime graph projection",
      },
      validation_mode: "warn",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const graph = await getJson(`${server.baseUrl}/api/runs/${runId}/graph`);
    assert.equal(graph.status, 200);
    assert.equal(graph.body.runId, runId);
    assert.equal(graph.body.nodes.length, 2);
    assert.equal(graph.body.edges.length, 1);
    assert.equal(graph.body.statusCounts.ready, 1);
    assert.equal(graph.body.statusCounts.pending, 1);
    assert.equal(graph.body.frontier.length, 1);
    assert.equal(graph.body.nodes[0].markers.includes("active_frontier"), true);
    assert.equal(graph.body.nodes[0].workPackageKey, "research");
    assert.equal(graph.body.nodes[1].workPackageKey, "deliver");
    assert.equal(graph.body.edges[0].status, "pending");
    assert.equal(graph.body.runtimeMonitoring.progress.totalNodes, 2);
    assert.equal(graph.body.runtimeMonitoring.progress.readyNodes, 1);
    assert.equal(graph.body.runtimeMonitoring.progress.frontierCount, 1);
    assert.equal(graph.body.runtimeMonitoring.checkpoints.nextActionLabel, "Monitor run");
    assert.equal(graph.body.runtimeMonitoring.cost.maxParallelNodes, 1);
    assert.equal(graph.body.runtimeMonitoring.cost.timeoutBudgetSeconds, 1800);
    assert.ok(
      graph.body.summaryLines.some((line: string) => /2 node\(s\), 1 edge\(s\)/.test(line)),
    );
    assert.ok(
      graph.body.summaryLines.some((line: string) => /Runtime progress is/i.test(line)),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "runtime-graph-template",
      runId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("run graph marks skipped nodes and the unlocked frontier", async () => {
  resetTestRoot();
  configureEnv();
  seedRuntimeGraphTemplate({
    templateId: "runtime-graph-skip-template",
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Runtime graph skip",
      template_id: "runtime-graph-skip-template",
      inputs: {
        goal: "Runtime graph skip",
      },
      validation_mode: "warn",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const firstNodeRunId = plan?.compiled_nodes.find((node) => node.node_id === "collect_context")?.node_run_id;
    const secondNodeRunId = plan?.compiled_nodes.find((node) => node.node_id === "deliver_summary")?.node_run_id;
    assert.ok(firstNodeRunId);
    assert.ok(secondNodeRunId);

    const skipped = await postJson(`${server.baseUrl}/api/runs/${runId}/nodes/${firstNodeRunId}/actions/skip`, {});
    assert.equal(skipped.status, 200);

    const graph = await getJson(`${server.baseUrl}/api/runs/${runId}/graph`);
    assert.equal(graph.status, 200);
    const skippedNode = graph.body.nodes.find((node: { nodeRunId: string }) => node.nodeRunId === firstNodeRunId);
    assert.ok(skippedNode);
    assert.equal(skippedNode.status, "skipped");
    assert.equal(skippedNode.markers.includes("skipped"), true);
    assert.equal(graph.body.frontier.includes(secondNodeRunId), true);
    assert.equal(graph.body.markers.skipped.includes(firstNodeRunId), true);
    assert.equal(graph.body.edges[0].status, "satisfied");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "runtime-graph-skip-template",
      runId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("run graph marks approval and human-input waiting gates", async () => {
  resetTestRoot();
  configureEnv();
  seedRuntimeGraphTemplate({
    templateId: "runtime-graph-gates-template",
    nodes: [
      runtimeGraphNode({
        id: "approval_gate",
        name: "Approval Gate",
        approvalKind: "human_review",
        workPackage: { key: "review", label: "Review and approval", order: 10 },
      }),
      runtimeGraphNode({
        id: "human_input_gate",
        name: "Human Input Gate",
        type: "human_input",
        humanInputSchema: {
          type: "object",
          properties: {
            note: { type: "string" },
          },
          required: ["note"],
        },
        workPackage: { key: "human-input", label: "Human input", order: 20 },
      }),
    ],
    edges: [],
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Runtime graph gates",
      template_id: "runtime-graph-gates-template",
      inputs: {
        goal: "Runtime graph gates",
      },
      validation_mode: "warn",
    });
    assert.equal(createRun.status, 201, JSON.stringify(createRun.body));
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const approvalNodeRunId = plan?.compiled_nodes.find((node) => node.node_id === "approval_gate")?.node_run_id;
    const inputNodeRunId = plan?.compiled_nodes.find((node) => node.node_id === "human_input_gate")?.node_run_id;
    assert.ok(approvalNodeRunId);
    assert.ok(inputNodeRunId);

    const headers = { authorization: "Bearer test-callback-token" };
    const approvalWait = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: approvalNodeRunId,
        status: "waiting_human",
        progress: {
          percent: 50,
          message: "Need approval",
        },
      },
      headers,
    );
    assert.equal(approvalWait.status, 202);

    const inputWait = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: inputNodeRunId,
        status: "waiting_human",
        progress: {
          percent: 50,
          message: "Need structured input",
        },
      },
      headers,
    );
    assert.equal(inputWait.status, 202);

    const graph = await getJson(`${server.baseUrl}/api/runs/${runId}/graph`);
    assert.equal(graph.status, 200);
    assert.equal(graph.body.statusCounts.waiting_human, 2);
    assert.equal(graph.body.markers.waitingHuman.length, 2);
    const approvalNode = graph.body.nodes.find((node: { nodeRunId: string }) => node.nodeRunId === approvalNodeRunId);
    const inputNode = graph.body.nodes.find((node: { nodeRunId: string }) => node.nodeRunId === inputNodeRunId);
    assert.ok(approvalNode);
    assert.ok(inputNode);
    assert.equal(approvalNode.markers.includes("approval_gate"), true);
    assert.equal(approvalNode.markers.includes("waiting_human"), true);
    assert.equal(inputNode.markers.includes("human_input_gate"), true);
    assert.equal(inputNode.humanInputRequired, true);
    assert.ok(
      graph.body.workPackages.some(
        (pkg: { key: string; status: string }) => pkg.key === "review" && pkg.status === "blocked",
      ),
    );
    assert.ok(
      graph.body.workPackages.some(
        (pkg: { key: string; status: string }) => pkg.key === "human-input" && pkg.status === "blocked",
      ),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "runtime-graph-gates-template",
      runId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("session APIs create thread append messages plan and create linked run", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare today's account follow-up",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;
    assert.ok(created.body.messages.length >= 5);
    assert.equal(created.body.messages[0].role, "user");
    assert.equal(created.body.messages[0].content.text, "Prepare today's account follow-up");
    assert.equal(created.body.messages[1].role, "orchestrator");
    assert.match(
      created.body.messages[1].content.text,
      /active mission|captured the mission brief|updated the active mission|anchored the mission/i,
    );
    assert.ok(
      created.body.messages.some((message: { kind: string }) => message.kind === "orchestrator_turn"),
    );
    assert.ok(
      created.body.messages.some((message: { kind: string }) => message.kind === "workspace_snapshot_card"),
    );

    const list = await getJson(`${server.baseUrl}/api/sessions`);
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 1);
    assert.equal(list.body.items[0].session_id, sessionId);
    assert.ok(list.body.items[0].message_count >= 5);
    assert.equal(list.body.items[0].working_goal, "Prepare today's account follow-up");
    assert.equal(list.body.items[0].mission_snapshot.missionTitle, "Prepare today's account follow-up");
    assert.equal(list.body.items[0].mission_spec.objective, "Prepare today's account follow-up");

    const followUp = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Use a practical tone and include next actions",
    });
    assert.equal(followUp.status, 201);
    assert.equal(followUp.body.user_message.role, "user");
    assert.equal(followUp.body.user_message.content.text, "Use a practical tone and include next actions");
    assert.ok(Array.isArray(followUp.body.messages));
    assert.ok(
      followUp.body.messages.some(
        (message: { role: string; kind: string }) =>
          message.role === "orchestrator" && message.kind === "text",
      ),
    );
    assert.ok(
      followUp.body.messages.some((message: { kind: string }) => message.kind === "workspace_snapshot_card"),
    );

    const detailAfterMessage = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detailAfterMessage.status, 200);
    assert.equal(detailAfterMessage.body.session.current_goal, "Prepare today's account follow-up");
    assert.equal(detailAfterMessage.body.session.constraints_summary, "Use a practical tone and include next actions");
    assert.match(detailAfterMessage.body.session.pending_decision, /tightened|ready|constraint/i);
    assert.equal(detailAfterMessage.body.mission_spec.objective, "Prepare today's account follow-up");
    assert.equal(detailAfterMessage.body.mission_spec_contract.objective, "Prepare today's account follow-up");
    assert.equal(detailAfterMessage.body.mission_projection.view.title, "Prepare today's account follow-up");
    assert.equal(detailAfterMessage.body.mission_projection.spec.objective, "Prepare today's account follow-up");
    assert.equal(detailAfterMessage.body.mission_spec_contract.schemaVersion, 1);
    assert.equal(detailAfterMessage.body.session.metadata.mission_spec_contract.objective, "Prepare today's account follow-up");
    assert.ok(Array.isArray(detailAfterMessage.body.mission_snapshot.stages));
    assert.ok(detailAfterMessage.body.mission_snapshot.stages.some((stage: { key: string }) => stage.key === "briefing"));
    assert.equal(detailAfterMessage.body.mission_snapshot.spec.constraints[0], "Use a practical tone and include next actions");
    assert.ok(
      detailAfterMessage.body.messages.some(
        (message: { kind: string; content: { working_goal?: string } }) =>
          message.kind === "goal_update_card" &&
          message.content.working_goal === "Prepare today's account follow-up",
      ),
    );
    assert.ok(
      detailAfterMessage.body.messages.some(
        (message: { kind: string; content: { constraints_summary?: string } }) =>
          message.kind === "goal_update_card" &&
          message.content.constraints_summary === "Use a practical tone and include next actions",
      ),
    );

    const attachmentPayload = {
      name: "account-notes.md",
      storage_uri: "file:///workspace/account-notes.md",
      mime_type: "text/markdown",
      size_bytes: 2048,
      kind: "brief",
      summary: "Account history and prior commitments.",
      created_by: "tester",
      metadata: {
        source: "unit-test",
      },
    };
    const attachment = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/attachments`,
      attachmentPayload,
    );
    assert.equal(attachment.status, 201);
    assert.equal(attachment.body.attachment.session_id, sessionId);
    assert.equal(attachment.body.attachment.name, "account-notes.md");
    assert.equal(attachment.body.attachment.storage_uri, "file:///workspace/account-notes.md");
    assert.equal(attachment.body.attachment.kind, "brief");
    assert.equal(attachment.body.attachment.created_by, "tester");
    assert.equal(attachment.body.items.length, 1);

    const attachments = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`);
    assert.equal(attachments.status, 200);
    assert.equal(attachments.body.items[0].attachment_id, attachment.body.attachment.attachment_id);

    const detailAfterAttachment = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detailAfterAttachment.status, 200);
    assert.equal(detailAfterAttachment.body.attachments.length, 1);
    assert.equal(detailAfterAttachment.body.attachments[0].storage_uri, "file:///workspace/account-notes.md");
    assert.equal(detailAfterAttachment.body.session.metadata.attachment_count, 1);

    const missionAfterAttachment = await getJson(`${server.baseUrl}/api/missions/${sessionId}`);
    assert.equal(missionAfterAttachment.status, 200);
    assert.equal(missionAfterAttachment.body.attachments.length, 1);
    assert.equal(missionAfterAttachment.body.attachments[0].name, "account-notes.md");

    const removedAttachmentResponse = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/attachments/${attachment.body.attachment.attachment_id}`,
      { method: "DELETE" },
    );
    assert.equal(removedAttachmentResponse.status, 200);
    const removedAttachment = await removedAttachmentResponse.json();
    assert.equal(removedAttachment.attachment.name, "account-notes.md");
    assert.equal(removedAttachment.items.length, 0);

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      inputs: {
        audience: "key accounts",
      },
    });
    assert.equal(planned.status, 200);
    assert.equal(planned.body.session.session_id, sessionId);
    assert.ok(["planning", "ready_to_run"].includes(planned.body.session.status));
    assert.ok(planned.body.messages.some((message: { kind: string }) => message.kind === "plan_card"));
    assert.ok(planned.body.messages.some((message: { kind: string }) => message.kind === "plan_options_card"));
    assert.equal(planned.body.candidate_plan.template_id, "mobile-test-template");
    assert.ok(Array.isArray(planned.body.messages[1].content.recommendation?.candidates) || planned.body.messages[1].content.recommendation === null);
    assert.equal(planned.body.session.confirmed_plan_revision, null);
    assert.equal(planned.body.session.confirmed_plan_option, null);

    const detailAfterPlan = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detailAfterPlan.status, 200);
    assert.ok(detailAfterPlan.body.messages.length >= 4);
    assert.equal(detailAfterPlan.body.mission_spec.route.activeRevision, 1);
    assert.equal(detailAfterPlan.body.mission_spec.route.activeOption, "primary");
    assert.equal(detailAfterPlan.body.mission_spec.route.latestRevision, 1);
    assert.equal(detailAfterPlan.body.mission_spec.route.selectedTemplateId, "mobile-test-template");
    assert.equal(detailAfterPlan.body.mission_spec_contract.route.activeRevision, 1);
    assert.equal(detailAfterPlan.body.mission_spec_contract.route.selectedTemplateId, "mobile-test-template");
    assert.equal(typeof detailAfterPlan.body.mission_spec.route.alternativeAvailable, "boolean");
    assert.ok(detailAfterPlan.body.mission_spec.pipelineSummary.total >= 1);
    assert.ok(
      detailAfterPlan.body.mission_spec.checkpointSummary.labels.includes("Route comparison"),
    );
    assert.equal(detailAfterPlan.body.mission_spec.revisionLineage.latestRevision, 1);
    assert.ok(detailAfterPlan.body.mission_spec.requestedOutputs.includes("agent-report"));
    assert.equal(detailAfterPlan.body.session.metadata.mission_route_state.active_revision, 1);
    assert.equal(detailAfterPlan.body.session.metadata.mission_route_state.active_option, "primary");
    assert.ok(
      detailAfterPlan.body.session.metadata.mission_requested_outputs.includes("agent-report"),
    );
    assert.equal(detailAfterPlan.body.session.metadata.mission_revision_lineage.latest_revision, 1);
    assert.equal(detailAfterPlan.body.session.metadata.mission_spec_contract.route.activeRevision, 1);

    const storedAfterPlan = getSession(sessionId);
    assert.ok(storedAfterPlan);
    assert.equal(storedAfterPlan?.mission_spec?.route.activeRevision, 1);
    assert.equal(storedAfterPlan?.mission_spec_contract?.route.activeRevision, 1);
    assert.equal(
      (storedAfterPlan?.metadata.mission_spec_contract as { route?: { activeRevision?: number } })?.route?.activeRevision,
      1,
    );
    assert.equal(storedAfterPlan?.mission_snapshot?.spec.route.latestRevision, 1);
    assert.equal(
      (storedAfterPlan?.metadata.mission_route_state as { active_revision?: number })?.active_revision,
      1,
    );
    assert.ok(
      Array.isArray(storedAfterPlan?.metadata.mission_requested_outputs) &&
        storedAfterPlan.metadata.mission_requested_outputs.includes("agent-report"),
    );

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;
    assert.equal(runCreated.body.session.latest_run_id, runId);
    assert.equal(runCreated.body.session.confirmed_plan_revision, 1);
    assert.equal(runCreated.body.session.confirmed_plan_option, "primary");
    assert.ok(runCreated.body.messages.some((message: { kind: string }) => message.kind === "run_card"));
    assert.ok(
      runCreated.body.messages.some(
        (message: { kind: string; content: { plan_revision?: number; plan_option?: string } }) =>
          message.kind === "run_card" &&
          message.content.plan_revision === 1 &&
          message.content.plan_option === "primary",
      ),
    );
    assert.ok(getRun(runId));

    const sessionAfterRun = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(sessionAfterRun.status, 200);
    assert.equal(sessionAfterRun.body.session.latest_run_id, runId);
    assert.equal(sessionAfterRun.body.session.confirmed_plan_revision, 1);
    assert.equal(sessionAfterRun.body.session.confirmed_plan_option, "primary");
    assert.equal(sessionAfterRun.body.session.workspace_state.needs_confirmation, false);
    assert.equal(sessionAfterRun.body.mission_spec.route.confirmedRevision, 1);
    assert.equal(sessionAfterRun.body.mission_spec_contract.route.confirmedRevision, 1);
    assert.equal(sessionAfterRun.body.mission_spec_contract.activeRunId, runId);
    assert.equal(sessionAfterRun.body.mission_spec.route.confirmedOption, "primary");
    assert.equal(sessionAfterRun.body.mission_spec.revisionLineage.confirmedRevision, 1);
    assert.equal(sessionAfterRun.body.latest_run.run_id, runId);

    const storedAfterRun = getSession(sessionId);
    assert.ok(storedAfterRun);
    assert.equal(storedAfterRun?.mission_spec?.route.confirmedRevision, 1);
    assert.equal(storedAfterRun?.mission_snapshot?.spec.revisionLineage.confirmedRevision, 1);
    assert.equal(
      (storedAfterRun?.metadata.mission_route_state as { confirmed_revision?: number })?.confirmed_revision,
      1,
    );
    assert.equal(
      (storedAfterRun?.metadata.mission_revision_lineage as { confirmed_option?: string })?.confirmed_option,
      "primary",
    );

    const messageList = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`);
    assert.equal(messageList.status, 200);
    assert.ok(
      messageList.body.items.some(
        (message: { kind: string; linked_run_id: string | null }) =>
          message.kind === "run_card" && message.linked_run_id === runId,
      ),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      runId,
    });
  }
});

test("session summary derives completed status from linked run projection", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "session-status-template",
      name: "Session Status Template",
      description: "Template for session status projection",
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {},
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 1,
          },
          timeout_seconds: 300,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_end",
          name: "End",
          type: "end",
          agent_profile: null,
          allowed_skills: [],
          config: {},
          retry_policy: {
            max_attempts: 0,
            backoff_seconds: 0,
          },
          timeout_seconds: 60,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [{ from: "node_backend", to: "node_end", condition: null, label: null }],
    }),
  );
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    default_skills: ["coding-agent"],
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "status projection test",
    });
    sessionId = created.body.session.session_id;

    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      inputs: {
        goal: "status projection test",
      },
    });

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
    });
    runId = runCreated.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const firstNode = plan?.compiled_nodes[0];
    const secondNode = plan?.compiled_nodes[1];
    assert.ok(firstNode);
    assert.ok(secondNode);

    const acceptedAt = "2026-06-09T08:45:00.000Z";
    const completedAt = "2026-06-09T08:45:01.000Z";
    const endCompletedAt = "2026-06-09T08:45:02.000Z";

    const callbackHeaders = {
      authorization: "Bearer test-callback-token",
    };

    const accepted = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: firstNode?.node_run_id,
        status: "accepted",
        created_at: acceptedAt,
      },
      callbackHeaders,
    );
    assert.equal(accepted.status, 202);

    const completed = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: firstNode?.node_run_id,
        status: "completed",
        created_at: completedAt,
        progress: {
          percent: 100,
          message: "Node completed",
        },
      },
      callbackHeaders,
    );
    assert.equal(completed.status, 202);

    const endCompleted = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: secondNode?.node_run_id,
        status: "completed",
        created_at: endCompletedAt,
        progress: {
          percent: 100,
          message: "Node completed",
        },
      },
      callbackHeaders,
    );
    assert.equal(endCompleted.status, 202);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.latest_run.status, "completed");
    assert.equal(detail.body.session.status, "completed");
    assert.equal(detail.body.session.latest_run_id, runId);
    assert.deepEqual(detail.body.session.active_run_ids, []);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "session-status-template",
      sessionId,
      runId,
    });
  }
});

test("session plan stores alternative template candidates for thread-side replanning", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Account Follow-up Alternative",
      description: "Alternative follow-up workflow",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare account follow-up",
    });
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      inputs: {
        goal: "Prepare account follow-up",
      },
    });
    assert.equal(planned.status, 200);
    const planCard = planned.body.messages.find((message: { kind: string }) => message.kind === "plan_card");
    const optionsCard = planned.body.messages.find((message: { kind: string }) => message.kind === "plan_options_card");
    assert.ok(planCard);
    assert.ok(optionsCard);
    assert.ok(Array.isArray(planCard.content.recommendation?.candidates));
    assert.ok(planCard.content.recommendation.candidates.length >= 2);
    const optionTemplateIds = [
      optionsCard.content.primary.template_id,
      optionsCard.content.alternative.template_id,
    ].sort();
    assert.deepEqual(optionTemplateIds, [
      "mobile-test-template",
      "mobile-test-template-alt",
    ]);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
    });
  }
});

test("session can revise a plan with natural-language instructions and append a new revision", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Alternative Review Workflow",
      description: "Alternative workflow for revision requests",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare account follow-up plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare account follow-up plan",
      },
    });
    assert.equal(firstPlan.status, 200);
    assert.equal(firstPlan.body.messages[1].content.revision, 1);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Use a different approach and switch to an alternative template",
    });
    assert.equal(revised.status, 200);
    assert.equal(revised.body.messages[0].role, "user");
    assert.match(revised.body.messages[0].content.text, /Revise plan:/);
    assert.equal(revised.body.messages[2].kind, "plan_card");
    assert.equal(revised.body.messages[2].content.revision, 2);
    assert.equal(
      revised.body.messages[2].content.template_id,
      "mobile-test-template-alt",
    );
    assert.match(
      revised.body.messages[1].content.text,
      /switched to Alternative Review Workflow/i,
    );
    assert.match(
      revised.body.messages[1].content.text,
      /Alternative templates: Mobile Test Template\./i,
    );

    const thread = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`);
    assert.equal(thread.status, 200);
    const planCards = thread.body.items.filter((message: { kind: string }) => message.kind === "plan_card");
    assert.equal(planCards.length, 2);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.mission_spec.route.activeRevision, 2);
    assert.equal(detail.body.mission_spec.revisionLineage.sourceRevision, 1);
    assert.equal(detail.body.mission_spec.revisionLineage.sourceOption, "primary");
    assert.equal(detail.body.session.metadata.mission_revision_lineage.source_revision, 1);
    assert.equal(detail.body.session.metadata.mission_revision_lineage.source_option, "primary");

    const storedAfterRevise = getSession(sessionId);
    assert.ok(storedAfterRevise);
    assert.equal(storedAfterRevise?.mission_spec?.route.activeRevision, 2);
    assert.equal(storedAfterRevise?.mission_spec?.revisionLineage.sourceRevision, 1);
    assert.equal(
      (storedAfterRevise?.metadata.mission_revision_lineage as { source_revision?: number })?.source_revision,
      1,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
    });
  }
});

test("session compare summarizes primary versus alternative route options", async () => {
  resetTestRoot();
  configureEnv();
  seedCompareTemplates();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare route compare options",
    });
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare route compare options",
      },
    });
    assert.equal(planned.status, 200);

    const compare = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/compare`);
    assert.equal(compare.status, 200);
    assert.equal(compare.body.sessionId, sessionId);
    assert.equal(compare.body.comparisonKind, "option");
    assert.equal(compare.body.left.revision, 1);
    assert.equal(compare.body.left.option, "primary");
    assert.equal(compare.body.right.option, "alternative");
    assert.ok(
      compare.body.changedNodes.added.some((label: string) => /Review Gate/.test(label)),
    );
    assert.ok(
      compare.body.changedEdges.added.some((label: string) => /node_backend -> review_gate/.test(label)),
    );
    assert.ok(
      compare.body.changedApprovals.added.some((label: string) => /human_review/.test(label)),
    );
    assert.ok(compare.body.changedOutputs.added.includes("review-notes"));
    assert.match(compare.body.summaryLines.join(" "), /Approval and human gates/i);
    assert.equal(compare.body.recommendation.label, "Planner recommendation");
    assert.match(compare.body.recommendation.detail, /warning|approval|gate|review/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
      agentProfileId: "review-agent",
    });
  }
});

test("session compare supports explicit revision-to-revision diff after revise", async () => {
  resetTestRoot();
  configureEnv();
  seedCompareTemplates();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare route revision compare",
    });
    sessionId = created.body.session.session_id;

    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare route revision compare",
      },
    });
    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Use a different approach and switch to an alternative template",
    });
    assert.equal(revised.status, 200);

    const compare = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/compare?left_revision=1&left_option=primary&right_revision=2&right_option=primary`,
    );
    assert.equal(compare.status, 200);
    assert.equal(compare.body.comparisonKind, "revision");
    assert.equal(compare.body.left.revision, 1);
    assert.equal(compare.body.right.revision, 2);
    assert.notEqual(compare.body.left.templateId, compare.body.right.templateId);
    assert.ok(
      compare.body.changedNodes.added.some((label: string) => /Review Gate/.test(label)),
    );
    assert.match(compare.body.summaryLines.join(" "), /Template changed/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
      agentProfileId: "review-agent",
    });
  }
});

test("session compare defaults to confirmed route versus latest route when confirmed exists", async () => {
  resetTestRoot();
  configureEnv();
  seedCompareTemplates();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare confirmed route compare",
    });
    sessionId = created.body.session.session_id;

    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare confirmed route compare",
      },
    });
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/confirm`, {
      revision: 1,
      option: "primary",
    });
    assert.equal(confirmed.status, 200);

    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      option: "primary",
      instructions: "Use a different approach and switch to an alternative template",
    });

    const compare = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/compare`);
    assert.equal(compare.status, 200);
    assert.equal(compare.body.comparisonKind, "confirmed_vs_latest");
    assert.equal(compare.body.left.revision, 1);
    assert.equal(compare.body.left.option, "primary");
    assert.equal(compare.body.right.revision, 2);
    assert.equal(compare.body.changedOutputs.added.includes("review-notes"), true);
    assert.match(compare.body.recommendation.label, /review/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
      agentProfileId: "review-agent",
    });
  }
});

test("session note messages seed a conversational reply and do not overwrite the task goal after creation", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a launch retrospective",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const note = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Keep the tone candid and list the main risks.",
    });
    assert.equal(note.status, 201);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.current_goal, "Prepare a launch retrospective");
    assert.equal(detail.body.session.working_goal, "Prepare a launch retrospective");
    assert.equal(
      detail.body.session.constraints_summary,
      "Keep the tone candid and list the main risks.",
    );
    assert.match(detail.body.session.pending_decision, /tightened|constraint|ready/i);
    const latestOrchestratorTurn = [...detail.body.messages]
      .reverse()
      .find((message: { kind: string }) => message.kind === "orchestrator_turn");
    assert.ok(latestOrchestratorTurn);
    assert.match(
      latestOrchestratorTurn.content.summary,
      /constraint|brief|draft|absorbed/i,
    );
    assert.match(
      latestOrchestratorTurn.content.user_read,
      /You added a constraint set|You added a new constraint/i,
    );
    assert.match(
      latestOrchestratorTurn.content.workspace_impact,
      /mission brief changed|updated constraints|tightened/i,
    );
    assert.ok(Array.isArray(latestOrchestratorTurn.content.generated_outputs));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session creation treats the initial message as the task goal even when it includes constraints", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message:
        "Prepare a partner recovery plan for this week, keep it concise, and show me the safest execution route first.",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;
    assert.equal(
      created.body.session.current_goal,
      "Prepare a partner recovery plan for this week, keep it concise, and show me the safest execution route first.",
    );
    assert.equal(created.body.session.latest_orchestrator_intent, "capture_goal");
    assert.equal(created.body.session.workspace_state.stage, "understand");
    assert.equal(created.body.session.workspace_state.next_recommended_action, "clarify");
    assert.equal(
      created.body.messages.some((message: { kind: string }) => message.kind === "draft_card"),
      false,
    );

    const latestOrchestratorTurn = [...created.body.messages]
      .reverse()
      .find((message: { kind: string }) => message.kind === "orchestrator_turn");
    assert.ok(latestOrchestratorTurn);
    assert.match(latestOrchestratorTurn.content.summary, /anchored|active mission|captured/i);
    assert.match(latestOrchestratorTurn.content.user_read, /working goal|defined the task/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session creation keeps an actionable initial brief conversation-first", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message:
        "Prepare a concise partner recovery plan for this week, compare the safest route first, and keep the brief practical.",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;
    assert.equal(created.body.session.workspace_state.stage, "understand");
    assert.equal(created.body.session.latest_orchestrator_intent, "capture_goal");
    assert.equal(created.body.session.workspace_state.next_recommended_action, "clarify");
    assert.equal(
      created.body.messages.some((message: { kind: string }) => message.kind === "draft_card"),
      false,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session short constraint messages are treated as constraints and trigger orchestrator narrative replies", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a partner follow-up plan for today",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Keep it direct and practical, and surface the top 3 next actions.",
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.session.latest_orchestrator_intent, "add_constraint");
    assert.equal(
      response.body.session.constraints_summary,
      "Keep it direct and practical, and surface the top 3 next actions.",
    );

    const textReply = response.body.messages.find(
      (message: { role: string; kind: string; content: { text?: string } }) =>
        message.role === "orchestrator" &&
        message.kind === "text" &&
        typeof message.content.text === "string",
    );
    assert.ok(textReply);
    assert.match(
      textReply.content.text,
      /mission brief|draft the workflow|compare full route options|Next I recommend:/i,
    );

    const orchestratorTurn = response.body.messages.find(
      (message: { kind: string; content: { summary?: string } }) =>
        message.kind === "orchestrator_turn" && typeof message.content.summary === "string",
    );
    assert.ok(orchestratorTurn);
    assert.match(
      orchestratorTurn.content.summary,
      /constraint|brief|absorbed/i,
    );
    assert.match(
      orchestratorTurn.content.user_read,
      /You added a constraint set|You added a new constraint/i,
    );
    assert.match(
      orchestratorTurn.content.workspace_impact,
      /mission brief changed|updated constraints|tightened/i,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session progress questions return a status-style orchestrator reply without stale-route mutation", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a partner follow-up plan for today",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "what is the progress now",
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.session.latest_orchestrator_intent, "ask_status");
    assert.match(
      response.body.messages.find(
        (message: { role: string; kind: string; content: { text?: string } }) =>
          message.role === "orchestrator" &&
          message.kind === "text" &&
          typeof message.content.text === "string",
      )?.content.text || "",
      /Right now,|Next I recommend:|mission is anchored/i,
    );
    assert.equal(response.body.session.metadata?.route_stale, false);
    assert.equal(response.body.session.constraints_summary, null);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session follow-up questions after planning do not pollute constraints or stale the route", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a partner follow-up plan for today",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Create plan options for this mission",
    });
    assert.equal(planned.status, 201);

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "What changed and what is the next best move?",
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.session.latest_orchestrator_intent, "ask_status");
    assert.equal(response.body.session.metadata?.route_stale, false);
    assert.equal(response.body.session.constraints_summary, null);
    assert.match(
      response.body.messages.find(
        (message: { role: string; kind: string; content: { text?: string } }) =>
          message.role === "orchestrator" &&
          message.kind === "text" &&
          typeof message.content.text === "string",
      )?.content.text || "",
      /Right now,|Next I recommend:/i,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session DAG draft API generates a draft card and workspace state", async () => {
  resetTestRoot();
  configureEnv();
  seedNativeTestAgent();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a launch retrospective",
    });
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {});
    assert.equal(response.status, 200);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.workspace_state.stage, "waiting");
    assert.equal(detail.body.session.latest_orchestrator_intent, "dag_proposal_review_ready");
    const firstDraft = detail.body.messages.find((message: { kind: string }) => message.kind === "draft_card");
    assert.ok(firstDraft);
    assert.ok(String(firstDraft.content.proposal_id || "").startsWith("prop_"));
    const firstProposalId = String(firstDraft.content.proposal_id);
    const firstProposal = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${firstProposalId}`);
    assert.equal(firstProposal.status, 200);
    assert.equal(firstProposal.body.proposal.source_message_id, firstDraft.message_id);
    assert.equal(firstProposal.body.proposal.metadata.draft_message_id, firstDraft.message_id);
    assert.equal(firstProposal.body.proposal.metadata.compatibility_projection, "draft_card");

    const redrafted = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {
      inputs: { goal: "Prepare a launch retrospective with a reviewer" },
    });
    assert.equal(redrafted.status, 200);
    const secondDraft = redrafted.body.messages.find((message: { kind: string }) => message.kind === "draft_card");
    assert.ok(secondDraft);
    assert.notEqual(secondDraft.content.proposal_id, firstProposalId);
    const superseded = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${firstProposalId}`);
    assert.equal(superseded.body.proposal.status, "superseded");
    assert.equal(superseded.body.proposal.superseded_by_proposal_id, secondDraft.content.proposal_id);
    const replacement = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${secondDraft.content.proposal_id}`);
    assert.equal(replacement.body.proposal.supersedes_proposal_id, firstProposalId);
    assert.equal(replacement.body.proposal.source_message_id, secondDraft.message_id);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session DAG draft projection clears the draft-vs-plan meta question once a draft exists", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message:
        "Prepare a concise partner recovery plan for this week, compare the safest route first, and keep the brief practical.",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const drafted = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {});
    assert.equal(drafted.status, 200);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.workspace_state.stage, "waiting");
    assert.equal(
      Array.isArray(detail.body.session.workspace_state.open_questions)
        ? detail.body.session.workspace_state.open_questions.some((question: string) =>
            /draft a DAG first|go straight to full plan options/i.test(question),
          )
        : false,
      false,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session constraint follow-up selects a durable Auto route without bypassing Proposal creation", async () => {
  resetTestRoot();
  configureEnv();
  seedNativeTestAgent();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a partner recovery plan for this week",
    });
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Add a review checkpoint before final delivery and keep the output practical.",
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.session.latest_orchestrator_intent, "add_constraint");
    assert.equal(response.body.session.metadata.orchestration_decision.mode, "dynamic");
    assert.equal(response.body.session.metadata.orchestration_decision.requires_dag, true);
    assert.equal(
      response.body.messages.some((message: { kind: string }) => message.kind === "draft_card"),
      false,
    );

    const proposals = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals`);
    assert.equal(proposals.status, 200);
    assert.equal(proposals.body.items.length, 0);

    const orchestratorTurn = response.body.messages.find(
      (message: { kind: string; content: { summary?: string; workspace_impact?: string } }) =>
        message.kind === "orchestrator_turn" &&
        typeof message.content.summary === "string",
    );
    assert.ok(orchestratorTurn);
    assert.doesNotMatch(orchestratorTurn.content.summary, /draft the first workflow shape/i);
    assert.doesNotMatch(orchestratorTurn.content.workspace_impact, /move directly into DAG drafting/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session explicit plan message auto-generates plan options and compare workspace state", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a launch retrospective",
    });
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Create plan options for this task",
    });
    assert.equal(response.status, 201);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.ok(["planning", "ready_to_run"].includes(detail.body.session.status));
    assert.equal(detail.body.session.workspace_state.stage, "compare");
    assert.equal(detail.body.session.latest_orchestrator_intent, "plan_ready");
    assert.equal(detail.body.mission_snapshot.activeRouteRevision, 1);
    assert.ok(
      detail.body.mission_snapshot.checkpoints.some(
        (checkpoint: { label: string }) => checkpoint.label === "Route comparison",
      ),
    );
    assert.ok(
      detail.body.messages.some((message: { kind: string }) => message.kind === "plan_options_card"),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session explicit plan message keeps orchestrator state coherent when planning cannot proceed", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a launch retrospective",
    });
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Create plan options for this task",
    });
    assert.equal(response.status, 201);
    assert.ok(
      response.body.messages.some((message: { kind: string }) => message.kind === "workspace_snapshot_card"),
    );

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.latest_orchestrator_intent, "ask_plan");
    assert.match(
      String(detail.body.session.pending_decision || ""),
      /tighten the brief|draft the workflow|next plan options/i,
    );
    const latestReply = [...detail.body.messages]
      .reverse()
      .find(
        (message: { message_id: string; role: string; kind: string; content: { text?: string } }) =>
          message.role === "orchestrator" &&
          message.kind === "text" &&
          typeof message.content.text === "string" &&
          /could not compile a plan yet/i.test(message.content.text),
      );
    assert.ok(latestReply);
    assert.equal(detail.body.session.last_orchestrator_message_id, latestReply.message_id);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      sessionId,
    });
  }
});

test("session note after planning marks the current route stale and blocks confirmation", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a launch retrospective",
    });
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare a launch retrospective",
      },
    });
    assert.equal(planned.status, 200);

    const note = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Also make this suitable for VP review and keep the delivery tighter.",
    });
    assert.equal(note.status, 201);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.workspace_state.plan_stale, true);
    assert.equal(detail.body.session.workspace_state.needs_replan, true);
    assert.match(
      String(detail.body.session.workspace_state.next_recommended_action || ""),
      /revise|draft/i,
    );

    const confirmAttempt = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/confirm`, {
      revision: 1,
      option: "primary",
    });
    assert.equal(confirmAttempt.status, 409);
    assert.equal(confirmAttempt.body.code, "plan_stale");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session explicit confirm message locks the latest route when confirmation target is unambiguous", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a launch retrospective",
    });
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare a launch retrospective",
      },
    });
    assert.equal(planned.status, 200);

    const confirmMessage = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Confirm this plan",
    });
    assert.equal(confirmMessage.status, 201);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.confirmed_plan_revision, 1);
    assert.equal(detail.body.session.confirmed_plan_option, "primary");
    assert.equal(detail.body.session.workspace_state.needs_confirmation, false);
    const latestReply = [...detail.body.messages]
      .reverse()
      .find(
        (message: { role: string; kind: string; content: { text?: string } }) =>
          message.role === "orchestrator" &&
          message.kind === "text" &&
          typeof message.content.text === "string" &&
          /execution source is now locked|already confirmed/i.test(message.content.text),
      );
    assert.ok(latestReply);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session explicit run message reports strict validation block back into the conversation", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "session-run-block-template",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Run a risky task",
    });
    sessionId = created.body.session.session_id;

    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Run this now",
    });
    assert.equal(response.status, 201);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    const latestConversationReply = [...detail.body.messages]
      .reverse()
      .find(
        (message: { message_id: string; role: string; kind: string; content: { text?: string } }) =>
          message.role === "orchestrator" &&
          message.kind === "text" &&
          typeof message.content.text === "string" &&
          /did not open the run|could not open the run/i.test(message.content.text),
      );
    assert.ok(latestConversationReply);
    assert.match(
      String(detail.body.session.pending_decision || ""),
      /warnings|strict run|opening a strict run|execution/i,
    );
    assert.equal(detail.body.session.last_orchestrator_message_id, latestConversationReply.message_id);
    assert.equal(detail.body.session.latest_run_id, null);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "session-run-block-template",
      sessionId,
    });
  }
});

test("session auto revise keeps the original user turn without injecting a synthetic revise request", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare account follow-up plan",
    });
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare account follow-up plan",
      },
    });
    assert.equal(planned.status, 200);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Revise the plan to add a review step and keep the work parallel first.",
    });
    assert.equal(revised.status, 201);
    assert.equal(
      revised.body.user_message.content.text,
      "Revise the plan to add a review step and keep the work parallel first.",
    );
    assert.equal(
      revised.body.messages.filter(
        (message: { role: string; kind: string; content: { text?: string } }) =>
          message.role === "user" &&
          message.kind === "text" &&
          typeof message.content.text === "string" &&
          /^Revise plan:/i.test(message.content.text),
      ).length,
      0,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session planning narrative uses the visible draft-derived template name instead of an internal draft id", async () => {
  resetTestRoot();
  configureEnv();
  seedNativeTestAgent();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Final acceptance validation for conversation-first orchestrator flow",
    });
    sessionId = created.body.session.session_id;

    const drafted = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {});
    assert.equal(drafted.status, 200);
    const draftCard = drafted.body.messages.find((message: { kind: string }) => message.kind === "draft_card");
    assert.ok(draftCard);

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      draft_message_id: draftCard.message_id,
    });
    assert.equal(planned.status, 200);
    const primaryTemplateName = planned.body.messages[1].content.template_name;
    assert.equal(typeof primaryTemplateName, "string");
    assert.match(planned.body.messages[0].content.text, new RegExp(primaryTemplateName));
    assert.doesNotMatch(
      planned.body.messages[0].content.text,
      /planner-final-acceptance-validation-for-conversation-draft/,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session revise directives can mutate plan structure deterministically", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare account follow-up plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare account follow-up plan",
      },
    });
    assert.equal(firstPlan.status, 200);
    assert.equal(firstPlan.body.messages[1].content.candidate_plan.compiled_nodes.length, 1);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Add a final review summary step before finishing",
    });
    assert.equal(revised.status, 200);
    assert.equal(revised.body.messages[2].content.candidate_plan.compiled_nodes.length, 2);
    assert.match(revised.body.messages[1].content.text, /review or summary step/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session revise can target approval to a specific step", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_a",
          name: "Step A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["a-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Step B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["b-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_a",
          to: "node_b",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare multi-step plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare multi-step plan",
      },
    });
    assert.equal(firstPlan.status, 200);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Add approval to step 2 before it runs",
    });
    assert.equal(revised.status, 200);
    assert.match(revised.body.messages[1].content.text, /step 2/i);
    const planCard = revised.body.messages[2];
    assert.equal(planCard.kind, "plan_card");
    const compiledNodes = planCard.content.candidate_plan.compiled_nodes;
    assert.equal(compiledNodes.length, 2);
    assert.equal(compiledNodes[1].approval_kind, "human_review");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session revise can build a parallel then review shape", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_a",
          name: "Step A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["a-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Step B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["b-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare parallel collection plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare parallel collection plan",
      },
    });
    assert.equal(firstPlan.status, 200);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Run the work in parallel and then add a final review summary step",
    });
    assert.equal(revised.status, 200);
    const compiledNodes = revised.body.messages[2].content.candidate_plan.compiled_nodes;
    assert.equal(compiledNodes.length, 3);
    assert.match(revised.body.messages[1].content.text, /fan-out stage/i);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session revise can prepend a preparation step before execution", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare implementation plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare implementation plan",
      },
    });
    assert.equal(firstPlan.status, 200);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Add a research step before step 1",
    });
    assert.equal(revised.status, 200);
    assert.match(revised.body.messages[1].content.text, /preparation step before step 1/i);
    const planCard = revised.body.messages[2];
    const candidatePlan = planCard.content.candidate_plan;
    assert.equal(candidatePlan.compiled_nodes.length, 2);
    assert.equal(candidatePlan.compiled_nodes[0].node_id, "node_revision_preparation");
    assert.equal(candidatePlan.compiled_nodes[0].status, "ready");
    assert.equal(candidatePlan.compiled_nodes[1].node_id, "node_backend");
    assert.equal(candidatePlan.compiled_nodes[1].status, "pending");
    assert.ok(
      candidatePlan.edges.some(
        (edge: { from: string; to: string }) =>
          edge.from === "node_revision_preparation" && edge.to === "node_backend",
      ),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session revise can set explicit parallelism on a target step", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_a",
          name: "Step A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["a-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Step B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["b-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_a",
          to: "node_b",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare explicit parallelism plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare explicit parallelism plan",
      },
    });
    assert.equal(firstPlan.status, 200);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      instructions: "Use three workers for step 2",
    });
    assert.equal(revised.status, 200);
    assert.match(revised.body.messages[1].content.text, /3 parallel worker\(s\) on step 2/i);
    const candidatePlan = revised.body.messages[2].content.candidate_plan;
    const stepA = candidatePlan.compiled_nodes.find((node: { node_id: string }) => node.node_id === "node_a");
    const stepB = candidatePlan.compiled_nodes.find((node: { node_id: string }) => node.node_id === "node_b");
    assert.equal(stepA.parallelism_budget, 1);
    assert.equal(stepB.parallelism_budget, 3);
    assert.equal(candidatePlan.policy_snapshot.max_parallel_nodes, 3);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session replan increments plan revision and preserves history", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Mobile Test Template Alt",
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_review",
          name: "Review Plan",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["review-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_backend",
          to: "node_review",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a second opinion plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare a second opinion plan",
      },
    });
    assert.equal(firstPlan.status, 200);
    assert.equal(firstPlan.body.messages[1].content.revision, 1);

    const secondPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template-alt",
      inputs: {
        goal: "Prepare a second opinion plan",
      },
    });
    assert.equal(secondPlan.status, 200);
    assert.equal(secondPlan.body.messages[1].content.revision, 2);
    assert.deepEqual(secondPlan.body.messages[1].content.diff?.summary_lines, [
      "Template changed from mobile-test-template to mobile-test-template-alt.",
      "Node count increased by 1.",
      "Added: Review Plan (node_review).",
      "Validation warnings increased by 2.",
    ]);
    assert.equal(secondPlan.body.messages[1].content.diff?.previous_revision, 1);
    assert.equal(secondPlan.body.messages[1].content.diff?.template_changed, true);
    assert.equal(secondPlan.body.messages[1].content.diff?.node_count_delta, 1);
    assert.equal(secondPlan.body.messages[1].content.diff?.frontier_count_delta, 0);
    assert.equal(secondPlan.body.messages[1].content.diff?.warning_count_delta, 2);
    assert.deepEqual(secondPlan.body.messages[1].content.diff?.added_nodes, [
      "Review Plan (node_review)",
    ]);
    assert.deepEqual(secondPlan.body.messages[1].content.diff?.removed_nodes, []);

    const thread = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`);
    assert.equal(thread.status, 200);
    const planCards = thread.body.items.filter((message: { kind: string }) => message.kind === "plan_card");
    assert.equal(planCards.length, 2);
    assert.deepEqual(
      planCards.map((message: { content: { revision?: number } }) => message.content.revision),
      [1, 2],
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
    });
  }
});

test("session can confirm a plan revision and create a run from that confirmed revision", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Mobile Test Template Alt",
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_review",
          name: "Review Plan",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["review-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_backend",
          to: "node_review",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a confirmed plan run",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare a confirmed plan run",
      },
    });
    assert.equal(firstPlan.status, 200);

    const secondPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template-alt",
      inputs: {
        goal: "Prepare a confirmed plan run",
      },
    });
    assert.equal(secondPlan.status, 200);

    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/confirm`, {
      revision: 1,
      option: "primary",
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.revision, 1);
    assert.equal(confirmed.body.session.confirmed_plan_revision, 1);
    assert.equal(confirmed.body.session.confirmed_plan_option, "primary");

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;
    assert.equal(runCreated.body.session.confirmed_plan_revision, 1);
    assert.equal(runCreated.body.messages[1].content.plan_revision, 1);
    assert.equal(runCreated.body.messages[1].content.plan_option, "primary");

    const run = getRun(runId);
    assert.ok(run);
    assert.equal(runCreated.body.messages[1].content.template_id, run?.template_id);
    assert.ok(["mobile-test-template", "mobile-test-template-alt"].includes(run?.template_id || ""));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
      sessionId,
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
    });
  }
});

test("session DAG proposal can be confirmed and used as run source", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedSkill({ skill_id: "coding-agent", name: "Coding Agent" });
  const proposalConnection = upsertProviderConnection({ connection_id: "proposal-provider", name: "Proposal Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["proposal-model"], default_model: "proposal-model", api_key: "proposal-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(proposalConnection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "proposal-model" });
  upsertAgentDefinition({ agentId: "default-agent", name: "Proposal Orchestrator", createdBy: "test", version: { role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: proposalConnection.connection_id, model: "proposal-model", allow_runtime_override: false } } });
  upsertAgentDefinition({
    agentId: "backend",
    name: "Proposal Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: proposalConnection.connection_id, model: "proposal-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_apply_operations", "workspace_run_command"], denied_tools: [], max_tool_rounds: 8 },
      skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: true },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
    },
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    conversation: {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        if (body.stream === true) {
          return new Response([
            'data: {"model":"proposal-model","choices":[{"delta":{"content":"Proposal task completed."},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(JSON.stringify({
          model: "proposal-model",
          choices: [{ message: { role: "assistant", content: "Proposal task completed." }, finish_reason: "stop" }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  });

  try {
    const createdSession = await postJson(`${server.baseUrl}/api/sessions`, {
      title: "Proposal Session",
      initial_message: "Build and review a proposal-backed workflow",
    });
    assert.equal(createdSession.status, 201);
    const sessionId = createdSession.body.session.session_id;

    const createdProposal = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Build and review a proposal-backed workflow",
      },
    });
    assert.equal(createdProposal.status, 201);
    assert.equal(createdProposal.body.proposal.status, "review_ready");
    assert.equal(createdProposal.body.proposal.metadata.execution_template_id, "mobile-test-template");
    assert.equal(createdProposal.body.proposal.assignments.length > 0, true);
    assert.equal(createdProposal.body.proposal.dag_definition.initial_state.goal, "Build and review a proposal-backed workflow");

    const proposalId = createdProposal.body.proposal.proposal_id;
    const updatedAssignments = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposalId}/assignments`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          assignments: [
            {
              ...createdProposal.body.proposal.assignments[0],
              model: "proposal-model",
              output_contract: "Return a reviewed implementation summary.",
            },
          ],
        }),
      },
    );
    assert.equal(updatedAssignments.status, 200);
    const updatedAssignmentBody = await updatedAssignments.json();
    assert.equal(updatedAssignmentBody.proposal.assignments[0].model, "proposal-model");

    const confirmed = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposalId}/confirm`,
      {
        confirmed_by: "tester",
      },
    );
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.proposal.status, "confirmed");
    assert.equal(confirmed.body.proposal.confirmed_by, "dev-user");
    assert.equal(confirmed.body.session.confirmed_proposal_id, proposalId);
    assert.equal(confirmed.body.agent_dag.state.goal, "Build and review a proposal-backed workflow");

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      proposal_id: proposalId,
      validation_mode: "warn",
    });
    assert.equal(runCreated.status, 202);
    assert.equal(runCreated.body.execution_kind, "agent_dag");
    assert.equal(runCreated.body.status, "queued");
    assert.equal(runCreated.body.session.confirmed_proposal_id, proposalId);
    assert.equal(runCreated.body.session.latest_run_id, null);
    assert.deepEqual(runCreated.body.session.active_run_ids, []);
    assert.equal(runCreated.body.agent_dag_id, confirmed.body.proposal.compiled_agent_dag_id);
    assert.equal(getAgentDag("default", runCreated.body.agent_dag_id)?.idempotency_key, `proposal:${proposalId}`);
    assert.equal(getRun(runCreated.body.agent_dag_id), null);

    const proposals = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals`);
    assert.equal(proposals.status, 200);
    assert.equal(proposals.body.confirmed_proposal_id, proposalId);
    assert.equal(proposals.body.items[0].proposal_id, proposalId);
  } finally {
    await server.close();
  }
});

test("session draft API returns draft_card and can be used to create a planned revision", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    tags: ["market", "research"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    default_skills: ["research-skill"],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "session-draft-template",
      name: "Market Research Workflow",
      description: "Research market signals and summarize findings",
      agent_profile_bindings: {
        "research-agent": "legacy-research-agent",
      },
      nodes: [
        {
          id: "node_research",
          name: "Research Market",
          type: "agent_task",
          agent_profile: "research-agent",
          allowed_skills: ["research-skill"],
          config: {
            allowed_tools: ["read", "write"],
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_end",
          name: "End",
          type: "end",
          agent_profile: null,
          allowed_skills: [],
          config: {},
          retry_policy: {
            max_attempts: 0,
            backoff_seconds: 0,
          },
          timeout_seconds: 60,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_research",
          to: "node_end",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Research market expansion opportunities",
    });
    sessionId = created.body.session.session_id;

    const drafted = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {
      inputs: {
        goal: "Assess the market",
      },
    });
    assert.equal(drafted.status, 200);
    const draftCard = drafted.body.messages.find((message: { kind: string }) => message.kind === "draft_card");
    assert.ok(draftCard);
    assert.equal(draftCard.content.planner_context.draft_strategy, "template_variant");

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      draft_message_id: draftCard.message_id,
      inputs: {
        goal: "Assess the market",
      },
    });
    assert.equal(planned.status, 200);
    const planOptionsCard = planned.body.messages.find(
      (message: { kind: string }) => message.kind === "plan_options_card",
    );
    assert.ok(planOptionsCard);
    assert.equal(planOptionsCard.content.primary.template_id, draftCard.content.draft_template.template_id);
    assert.equal(
      planOptionsCard.content.primary.candidate_plan.compiled_nodes.length,
      draftCard.content.draft_template.nodes.length,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "session-draft-template",
      agentProfileId: "research-agent",
      skillId: "research-skill",
      sessionId,
    });
  }
});

test("session draft-backed route can confirm and launch using published execution template", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    tags: ["market", "research"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    default_skills: ["research-skill"],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "session-draft-template",
      name: "Market Research Workflow",
      description: "Research market signals and summarize findings",
      agent_profile_bindings: {
        "research-agent": "legacy-research-agent",
      },
      nodes: [
        {
          id: "node_research",
          name: "Research Market",
          type: "agent_task",
          agent_profile: "research-agent",
          allowed_skills: ["research-skill"],
          config: {
            allowed_tools: ["read", "write", "web"],
            output_contract: {
              expected_artifacts: ["research-notes"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_report",
          name: "Write Report",
          type: "agent_task",
          agent_profile: "research-agent",
          allowed_skills: ["research-skill"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["research-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_research",
          to: "node_report",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Research market expansion opportunities",
    });
    sessionId = created.body.session.session_id;

    const drafted = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {
      inputs: {
        goal: "Assess the market",
      },
    });
    assert.equal(drafted.status, 200);
    const draftCard = drafted.body.messages.find((message: { kind: string }) => message.kind === "draft_card");
    assert.ok(draftCard);

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      draft_message_id: draftCard.message_id,
      inputs: {
        goal: "Assess the market",
      },
    });
    assert.equal(planned.status, 200);
    const planOptionsCard = planned.body.messages.find(
      (message: { kind: string }) => message.kind === "plan_options_card",
    );
    assert.ok(planOptionsCard);
    assert.equal(planOptionsCard.content.primary.template_id, draftCard.content.draft_template.template_id);
    assert.equal(planOptionsCard.content.primary.execution_template_id, "session-draft-template");

    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/confirm`, {
      revision: 1,
      option: "primary",
    });
    assert.equal(confirmed.status, 200);

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;
    assert.equal(runCreated.body.messages[1].content.plan_revision, 1);
    assert.equal(runCreated.body.messages[1].content.plan_option, "primary");
    assert.equal(runCreated.body.messages[1].content.template_id, "session-draft-template");

    const run = getRun(runId);
    assert.ok(run);
    assert.equal(run?.template_id, "session-draft-template");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "session-draft-template",
      agentProfileId: "research-agent",
      skillId: "research-skill",
      runId,
      sessionId,
    });
  }
});

test("session confirm and run can target alternative plan option", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Mobile Test Template Alt",
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_review",
          name: "Review Plan",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["review-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_backend",
          to: "node_review",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare an alternative confirmed plan run",
    });
    sessionId = created.body.session.session_id;

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      inputs: {
        goal: "Prepare an alternative confirmed plan run",
      },
    });
    assert.equal(planned.status, 200);

    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/confirm`, {
      revision: 1,
      option: "alternative",
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.session.confirmed_plan_revision, 1);
    assert.equal(confirmed.body.session.confirmed_plan_option, "alternative");

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;
    assert.equal(runCreated.body.messages[1].content.plan_revision, 1);
    assert.equal(runCreated.body.messages[1].content.plan_option, "alternative");
    const selectedPlanTemplateId =
      runCreated.body.messages[1].content.template_id;
    const plannedOptionsCard = planned.body.messages.find(
      (message: { kind: string }) => message.kind === "plan_options_card",
    );
    assert.ok(plannedOptionsCard);
    assert.equal(
      selectedPlanTemplateId,
      plannedOptionsCard.content.alternative.template_id,
    );

    const run = getRun(runId);
    assert.ok(run);
    assert.equal(run?.template_id, selectedPlanTemplateId);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
      sessionId,
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
    });
  }
});

test("session revise can target alternative option and records revision source", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "mobile-test-template-alt",
      name: "Alternative Review Workflow",
      description: "Alternative workflow for revision requests",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare account follow-up plan",
    });
    sessionId = created.body.session.session_id;

    const firstPlan = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "mobile-test-template",
      inputs: {
        goal: "Prepare account follow-up plan",
      },
    });
    assert.equal(firstPlan.status, 200);

    const revised = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan/revise`, {
      revision: 1,
      option: "alternative",
      instructions: "Add a final review summary step before finishing",
    });
    assert.equal(revised.status, 200);
    assert.equal(revised.body.messages[0].content.source_revision, 1);
    assert.equal(revised.body.messages[0].content.source_option, "alternative");
    const optionsCard = revised.body.messages.find((message: { kind: string }) => message.kind === "plan_options_card");
    assert.ok(optionsCard);
    assert.equal(optionsCard.content.source_revision, 1);
    assert.equal(optionsCard.content.source_option, "alternative");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
    cleanupTestArtifacts({
      templateId: "mobile-test-template-alt",
    });
  }
});

test("session thread projects waiting approval execution state from linked run", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_gate",
          name: "Approval Gate",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: "human_review",
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Review a risky outbound message",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: {
        goal: "Review a risky outbound message",
      },
      template_id: "mobile-test-template",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const callback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 55,
          message: "Need manager approval before sending",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(callback.status, 202);

    const sessionDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(sessionDetail.status, 200);
    assert.ok(
      sessionDetail.body.messages.some(
        (message: { kind: string; content: { status?: string } }) =>
          message.kind === "summary_card" && message.content.status === "waiting_human",
      ),
    );
    assert.ok(
      sessionDetail.body.messages.some(
        (message: { kind: string; content: { node_name?: string } }) =>
          message.kind === "subtask_card" && message.content.node_name === "Approval Gate",
      ),
    );
    assert.ok(
      sessionDetail.body.messages.some(
        (message: { kind: string; content: { summary?: string } }) =>
          message.kind === "approval_card" &&
          message.content.summary === "Need manager approval before sending",
      ),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      runId,
    });
  }
});

test("session intervention API records runtime intent and projects intervention card", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a runtime steering demo",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: {
        goal: "Prepare a runtime steering demo",
      },
      template_id: "mobile-test-template",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;

    const intervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Pause before final delivery and add one review step",
      target_run_id: runId,
    });
    assert.equal(intervention.status, 201);
    assert.equal(intervention.body.intervention.run_id, runId);
    assert.equal(intervention.body.intervention.kind, "pause_request");
    assert.equal(intervention.body.intervention.status, "needs_review");
    assert.equal(intervention.body.intervention.patch_preview.supported, true);
    assert.deepEqual(
      intervention.body.intervention.patch_preview.operations.map(
        (operation: { op: string }) => operation.op,
      ),
      ["pause_for_replan", "add_node", "resume_with_patch"],
    );
    assert.equal(
      intervention.body.intervention.patch_preview.operations.find(
        (operation: { op: string; value?: { requested_step?: string } }) => operation.op === "add_node",
      )?.value?.requested_step,
      "review step",
    );
    assert.ok(
      intervention.body.messages.some(
        (message: { kind: string; content: { intervention_id?: string } }) =>
          message.kind === "intervention_card" &&
          message.content.intervention_id === intervention.body.intervention.intervention_id,
      ),
    );
    assert.ok(
      intervention.body.messages.some(
        (message: {
          kind: string;
          content: {
            intervention_id?: string;
            status?: string;
            apply_supported?: boolean;
            operations?: Array<{ op?: string }>;
            metadata?: { runtime_steering_parse?: { operation_kinds?: string[] } };
          };
        }) =>
          message.kind === "dag_patch_card" &&
          message.content.intervention_id === intervention.body.intervention.intervention_id &&
          message.content.status === "needs_confirmation" &&
          message.content.apply_supported === true &&
          message.content.operations?.[0]?.op === "pause_for_replan" &&
          message.content.operations?.some((operation) => operation.op === "add_node") === true &&
          message.content.operations?.some((operation) => operation.op === "resume_with_patch") === true &&
          message.content.metadata?.runtime_steering_parse?.operation_kinds?.includes("add_node_request") === true,
      ),
    );
    assert.ok(
      intervention.body.messages.some(
        (message: { role: string; kind: string; content: { text?: string } }) =>
          message.role === "orchestrator" &&
          message.kind === "text" &&
          /runtime intervention intent/i.test(message.content.text || ""),
      ),
    );

    const sessionDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(sessionDetail.status, 200);
    assert.equal(sessionDetail.body.session.latest_orchestrator_intent, "runtime_intervention");
    assert.equal(sessionDetail.body.session.workspace_state.pending_intervention_count, 1);
    assert.equal(sessionDetail.body.session.workspace_state.pending_dag_patch_count, 1);
    assert.equal(sessionDetail.body.session.workspace_state.latest_dag_patch_status, "needs_confirmation");
    assert.equal(
      sessionDetail.body.session.workspace_state.latest_intervention_summary,
      "Pause before final delivery and add one review step",
    );
    assert.ok(
      sessionDetail.body.messages.some(
        (message: { kind: string; content: { kind?: string; status?: string } }) =>
          message.kind === "intervention_card" &&
          message.content.kind === "pause_request" &&
          message.content.status === "needs_review",
      ),
    );
    assert.ok(
      sessionDetail.body.messages.some(
        (message: { kind: string; content: { status?: string; operations?: Array<{ op?: string }> } }) =>
          message.kind === "dag_patch_card" &&
          message.content.status === "needs_confirmation" &&
          message.content.operations?.[0]?.op === "pause_for_replan" &&
          message.content.operations?.some((operation) => operation.op === "add_node") === true,
      ),
    );

    const chineseIntervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "\u5148\u6682\u505c\u6700\u7ec8\u4ea4\u4ed8\uff0c\u518d\u52a0\u4e00\u4e2a\u7ade\u54c1\u5bf9\u7167\u6b65\u9aa4",
      target_run_id: runId,
    });
    assert.equal(chineseIntervention.status, 201);
    assert.equal(chineseIntervention.body.intervention.kind, "pause_request");
    assert.deepEqual(
      chineseIntervention.body.intervention.patch_preview.operations.map(
        (operation: { op: string }) => operation.op,
      ),
      ["pause_for_replan", "add_node", "resume_with_patch"],
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      runId,
    });
  }
});

test("session thread projects artifact cards after run completion", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_AUTO_APPROVE_HUMAN_GATES: "true",
  });
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Generate a final artifact",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      template_id: "mobile-test-template",
    });
    assert.equal(runCreated.status, 201);
    runId = runCreated.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const callback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "completed",
        progress: {
          percent: 100,
          message: "Draft package ready",
        },
        artifacts: [
          {
            artifact_id: "artifact_session_test",
            type: "report",
            name: "draft.md",
            storage_uri: "file:///tmp/draft.md",
            mime_type: "text/markdown",
            size_bytes: 256,
          },
        ],
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(callback.status, 202);

    const sessionMessages = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`);
    assert.equal(sessionMessages.status, 200);
    assert.ok(
      sessionMessages.body.items.some(
        (message: { kind: string; content: { name?: string } }) =>
          message.kind === "artifact_card" && message.content.name === "draft.md",
      ),
    );
    assert.ok(
      sessionMessages.body.items.some(
        (message: { kind: string; content: { status?: string } }) =>
          message.kind === "summary_card" && message.content.status === "completed",
      ),
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      runId,
    });
  }
});

test("create run defaults to strict validation when mode is omitted", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "run-validation-default-template",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Default strict validation run",
      template_id: "run-validation-default-template",
      inputs: {
        goal: "Block invalid registry config by default",
      },
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.code, "run_validation_failed");
    assert.equal(response.body.validation.passed, false);
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_backend (Backend Task) uses unknown Agent: backend",
      ),
    );
    assert.ok(
      response.body.validation.details.some(
        (detail: { code: string; category: string; node_id: string | null }) =>
          detail.code === "unknown_agent" &&
          detail.category === "registry" &&
          detail.node_id === "node_backend",
      ),
    );

    const runs = await getJson(`${server.baseUrl}/api/runs`);
    assert.equal(runs.status, 200);
    assert.equal(runs.body.items.length, 0);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "run-validation-default-template",
    });
  }
});

test("create run strict validation blocks invalid registry bindings before persistence", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "run-validation-strict-template",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Strict validation run",
      template_id: "run-validation-strict-template",
      inputs: {
        goal: "Block invalid registry config",
      },
      validation_mode: "strict",
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.code, "run_validation_failed");
    assert.equal(response.body.validation.passed, false);
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_backend (Backend Task) uses unknown Agent: backend",
      ),
    );

    const runs = await getJson(`${server.baseUrl}/api/runs`);
    assert.equal(runs.status, 200);
    assert.equal(runs.body.items.length, 0);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "run-validation-strict-template",
    });
  }
});

test("create run warn validation returns warnings but allows execution", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "run-validation-warn-template",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const response = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Warn validation run",
      template_id: "run-validation-warn-template",
      inputs: {
        goal: "Allow invalid registry config with warnings",
      },
      validation_mode: "warn",
    });

    assert.equal(response.status, 201);
    runId = response.body.run_id;
    assert.equal(response.body.status, "queued");
    assert.equal(response.body.validation.passed, false);
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_backend (Backend Task) uses unknown Agent: backend",
      ),
    );
    assert.ok(getRun(runId));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "run-validation-warn-template",
      runId,
    });
  }
});

test("create run bypass validation skips gate warnings", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "run-validation-bypass-template",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const response = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Bypass validation run",
      template_id: "run-validation-bypass-template",
      inputs: {
        goal: "Skip validation gate",
      },
      validation_mode: "bypass",
    });

    assert.equal(response.status, 201);
    runId = response.body.run_id;
    assert.equal(response.body.validation.passed, true);
    assert.deepEqual(response.body.validation.warnings, []);
    assert.ok(getRun(runId));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "run-validation-bypass-template",
      runId,
    });
  }
});

test("list templates exposes mobile create-run metadata", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "template-mobile-create",
      name: "Mobile Create Template",
      description: "Template for mobile create form",
      input_schema: {
        type: "object",
        properties: {
          goal: { type: "string" },
          priority: { type: "string" },
        },
        required: ["goal"],
      },
      metadata: {
        domain: "mobile",
      },
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const templates = await getJson(`${server.baseUrl}/api/templates`);
    assert.equal(templates.status, 200);
    const target = templates.body.items.find(
      (item: { template_id: string }) => item.template_id === "template-mobile-create",
    );
    assert.ok(target);
    assert.equal(target.name, "Mobile Create Template");
    assert.equal(target.description, "Template for mobile create form");
    assert.equal(target.input_schema.required[0], "goal");
    assert.equal(target.metadata.domain, "mobile");
    assert.equal(target.node_count, 1);
    assert.equal(target.edge_count, 0);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "template-mobile-create",
    });
  }
});

test("template derivation new version archive and lineage APIs", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "version-source-template",
      name: "Version Source Template",
      description: "Published template for versioning",
      metadata: {
        domain: "versioning",
      },
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const derived = await postJson(
      `${server.baseUrl}/api/templates/version-source-template/derive`,
      {
        template_id: "version-derived-template",
        name: "Derived Template",
        metadata: {
          purpose: "variant",
        },
      },
    );
    assert.equal(derived.status, 201);
    assert.equal(derived.body.template_id, "version-derived-template");
    assert.equal(derived.body.status, "draft");
    assert.equal(derived.body.version, 1);
    assert.equal(
      derived.body.metadata.versioning.source_template_id,
      "version-source-template",
    );
    assert.equal(derived.body.metadata.versioning.derivation_kind, "derive");
    assert.equal(derived.body.metadata.versioning.family_id, "version-derived-template");

    const nextVersion = await postJson(
      `${server.baseUrl}/api/templates/version-source-template/new-version`,
      {
        template_id: "version-source-template-v2",
      },
    );
    assert.equal(nextVersion.status, 201);
    assert.equal(nextVersion.body.version, 2);
    assert.equal(nextVersion.body.status, "draft");
    assert.equal(nextVersion.body.metadata.versioning.derivation_kind, "version");
    assert.equal(
      nextVersion.body.metadata.versioning.family_id,
      "version-source-template",
    );

    const reusedDraft = await postJson(
      `${server.baseUrl}/api/templates/version-source-template/new-version`,
      {},
    );
    assert.equal(reusedDraft.status, 201);
    assert.equal(reusedDraft.body.template_id, "version-source-template-v2");
    assert.equal(reusedDraft.body.version, 2);

    const lineage = await getJson(
      `${server.baseUrl}/api/templates/version-source-template-v2/lineage`,
    );
    assert.equal(lineage.status, 200);
    assert.equal(lineage.body.family_id, "version-source-template");
    assert.deepEqual(
      lineage.body.items.map((item: { template_id: string }) => item.template_id),
      ["version-source-template", "version-source-template-v2"],
    );

    const archive = await postJson(
      `${server.baseUrl}/api/templates/version-source-template-v2/archive`,
      {},
    );
    assert.equal(archive.status, 200);
    assert.equal(archive.body.status, "archived");

    const archived = await getJson(
      `${server.baseUrl}/api/templates/version-source-template-v2`,
    );
    assert.equal(archived.body.status, "archived");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "version-source-template",
    });
    cleanupTestArtifacts({
      templateId: "version-derived-template",
    });
    cleanupTestArtifacts({
      templateId: "version-source-template-v2",
    });
  }
});

test("Agent V2 and Skill registry APIs upsert list get and disable records", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const skill = await postJson(`${server.baseUrl}/api/registry/skills`, {
      skill_id: "registry-test-skill",
      name: "Registry Test Skill",
      description: "Skill for registry API testing",
      category: "test",
      allowed_tools: ["read", "write"],
      input_schema: {
        type: "object",
      },
      output_contract: {
        expected_artifacts: ["summary"],
      },
      tags: ["test"],
    });
    assert.equal(skill.status, 201);
    assert.equal(skill.body.skill_id, "registry-test-skill");
    assert.equal(skill.body.status, "active");

    const agent = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "registry-test-agent",
      name: "Registry Test Agent",
      description: "Agent for registry API testing",
      version: {
        role: "worker",
        responsibility: "Run registry API tests.",
        skill_policy: {
          locked_skills: [],
          dynamic_activation: false,
        },
        tool_policy: {
          allowed_tools: ["read", "write", "shell"],
          denied_tools: [],
          max_tool_rounds: 8,
        },
      },
    });
    assert.equal(agent.status, 201);
    assert.equal(agent.body.definition.agent_id, "registry-test-agent");
    assert.deepEqual(
      agent.body.version.skill_policy.locked_skills,
      [],
    );

    const agents = await getJson(`${server.baseUrl}/api/agents`);
    assert.equal(agents.status, 200);
    assert.ok(
      agents.body.items.some(
        (item: { agent_id: string }) => item.agent_id === "registry-test-agent",
      ),
    );

    const loadedSkill = await getJson(
      `${server.baseUrl}/api/registry/skills/registry-test-skill`,
    );
    assert.equal(loadedSkill.status, 200);
    assert.equal(loadedSkill.body.name, "Registry Test Skill");

    const disabledAgent = await postJson(
      `${server.baseUrl}/api/agents/registry-test-agent/disable`,
      {},
    );
    assert.equal(disabledAgent.status, 200);
    assert.equal(disabledAgent.body.status, "disabled");

    const disabledSkill = await postJson(
      `${server.baseUrl}/api/registry/skills/registry-test-skill/disable`,
      {},
    );
    assert.equal(disabledSkill.status, 200);
    assert.equal(disabledSkill.body.status, "disabled");

    const refreshedAgents = await getJson(`${server.baseUrl}/api/agents`);
    assert.equal(refreshedAgents.status, 200);
    assert.equal(
      refreshedAgents.body.items.find(
        (item: { agent_id: string }) => item.agent_id === "registry-test-agent",
      )?.status,
      "disabled",
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      agentId: "registry-test-agent",
      skillId: "registry-test-skill",
    });
  }
});

test("legacy Agent Hosting and OrchestratorProfile APIs are removed from the Native Runtime surface", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const hosting = await getJson(`${server.baseUrl}/api/agents/hosting`);
    assert.equal(hosting.status, 404);

    const profiles = await getJson(`${server.baseUrl}/api/orchestrator-profiles`);
    assert.equal(profiles.status, 410);
    assert.equal(profiles.body.code, "orchestrator_profile_retired");

    const profileWrite = await postJson(`${server.baseUrl}/api/orchestrator-profiles`, {
      orchestrator_id: "retired-orchestrator",
      name: "Retired Orchestrator",
    });
    assert.equal(profileWrite.status, 410);
    assert.equal(profileWrite.body.code, "orchestrator_profile_retired");
  } finally {
    await server.close();
  }
});

test("orchestrator Agents persist and drive planner invocation context", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_PLANNER_PROVIDER: "rule_based_v1",
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "Fix backend services and run tests",
    category: "coding",
    allowed_tools: ["read", "write", "shell"],
    tags: ["coding", "test"],
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend Agent",
    description: "Backend coding and validation",
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
    policy_tags: ["coding"],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "orchestrator-profile-planner-template",
      name: "Backend Repair Template",
      description: "Fix backend bugs and validate TypeScript services",
      metadata: {
        domain: "coding",
      },
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const saved = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "studio-coding-orchestrator",
      name: "Studio Coding Orchestrator",
      version: {
        role: "orchestrator",
        system_prompt: "Prefer coding-domain templates and review assignments before execution.",
        model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null, allow_runtime_override: true },
        tool_policy: { allowed_tools: ["read", "write"], denied_tools: [], max_tool_rounds: null },
        metadata: {
          planner_provider_id: "local_semantic_v1",
          preferred_agent_ids: ["backend"],
          planning_policy: { prefer_domain_match: true },
          handoff_policy: { require_review: true },
        },
      },
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.definition.agent_id, "studio-coding-orchestrator");

    const agents = await getJson(`${server.baseUrl}/api/agents`);
    assert.equal(agents.status, 200);
    assert.ok(agents.body.items.some((item: { agent_id: string }) => item.agent_id === "studio-coding-orchestrator"));

    const draft = await postJson(`${server.baseUrl}/api/planner/dag-draft`, {
      intent: "Fix backend bug and run tests",
      inputs: {
        goal: "Fix backend bug and run tests",
      },
      orchestrator_agent_id: "studio-coding-orchestrator",
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.planner_context.provider_id, "local_semantic_v1");
    assert.equal(draft.body.planner_context.requested_provider_id, "local_semantic_v1");
    assert.equal(draft.body.planner_context.requested_model, undefined);
    assert.equal(draft.body.planner_context.orchestrator_agent_id, "studio-coding-orchestrator");
    assert.deepEqual(draft.body.planner_context.preferred_agent_ids, ["backend"]);
    assert.equal(draft.body.planner_context.prefer_domain_match, true);
    assert.equal(draft.body.planner_context.require_review, true);
    assert.equal(
      draft.body.planner_context.orchestrator_system_prompt,
      "Prefer coding-domain templates and review assignments before execution.",
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "orchestrator-profile-planner-template",
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("Provider Connections close the Studio-to-RunPlan path without persisting secrets", async () => {
  resetTestRoot();
  configureEnv();
  const previousGlmKey = process.env.GLM_API_KEY;
  const secret = "provider-connection-secret-value";
  const managedSecret = "managed-provider-secret-value";
  let providerProbeStatus = 200;
  let providerProbeUrl = "";
  let providerProbeBody = "";
  process.env.GLM_API_KEY = secret;
  seedTemplate(
    buildPublishedTemplate({
      template_id: "provider-connection-template",
      agent_profile_bindings: {},
      nodes: [
        {
          id: "node_provider",
          name: "Provider Bound Node",
          type: "agent_task",
          agent_profile: "provider-agent",
          allowed_skills: [],
          config: { allowed_tools: ["read"] },
          retry_policy: { max_attempts: 1, backoff_seconds: 1 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    synthesizeProviderToolProbe: false,
    doctor: {
      fetchImpl: async (input, init) => {
        providerProbeUrl = String(input);
        providerProbeBody = String(init?.body || "");
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("x-api-key"), managedSecret);
        if (providerProbeStatus !== 200) {
          return new Response("invalid key", {
            status: providerProbeStatus,
            headers: { "content-type": "application/json" },
          });
        }
        const body = JSON.parse(providerProbeBody) as { model?: string; messages?: Array<{ content?: unknown }> };
        const hasToolResult = body.messages?.some((message) =>
          Array.isArray(message.content) && message.content.some((item) =>
            item && typeof item === "object" && (item as { type?: unknown }).type === "tool_result"
          )
        );
        return Response.json(hasToolResult
          ? { model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }
          : { model: body.model, stop_reason: "tool_use", content: [{
              type: "tool_use",
              id: "probe_call",
              name: "my_mate_connection_probe",
              input: {},
            }] });
      },
    },
  });
  let runId = "";
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "glm-primary",
      name: "GLM Primary",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      base_url: "https://glm.example.test/anthropic",
      default_model: "glm-5.2",
      credential_env: "GLM_API_KEY",
      metadata: { region: "test" },
    });
    assert.equal(connection.status, 201);
    assert.equal(connection.body.credential_configured, true);
    assert.equal(connection.body.credential_status, "configured");
    assert.equal(connection.body.credential_env, "GLM_API_KEY");
    assert.equal(connection.body.max_input_tokens, 524_288);
    assert.equal(connection.body.max_output_tokens, 65_536);
    assert.deepEqual(connection.body.model_descriptors, [{
      model: "glm-5.2",
      context_window: 200_000,
      max_output_tokens: 65_536,
    }]);
    assert.equal(connection.body.context_compression_enabled, true);
    assert.equal(connection.body.context_compression_threshold_percent, 75);
    assert.equal(connection.body.max_continuation_rounds, 8);
    assert.equal(connection.body.max_tool_rounds, 32);
    assert.equal(JSON.stringify(connection.body).includes(secret), false);
    recordProviderConnectionVerification("glm-primary", {
      status: "verified",
      tested_at: new Date().toISOString(),
      detail: "test fixture verified",
      duration_ms: 1,
      model: "glm-5.2",
    });

    const managed = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "glm-managed",
      name: "GLM Managed",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://glm.example.test/anthropic",
      models: ["glm-5.2", "glm-5.2-air"],
      default_model: "glm-5.2",
      max_input_tokens: 262_144,
      max_output_tokens: 65_536,
      credential_source: "managed",
      api_key: managedSecret,
    });
    assert.equal(managed.status, 201);
    assert.equal(managed.body.credential_configured, true);
    assert.equal(managed.body.credential_status, "configured");
    assert.deepEqual(managed.body.models, ["glm-5.2", "glm-5.2-air"]);
    assert.equal(managed.body.protocol, "anthropic-messages");
    assert.equal(managed.body.max_input_tokens, 262_144);
    assert.equal(managed.body.max_output_tokens, 65_536);
    assert.equal("api_key" in managed.body, false);
    assert.equal(JSON.stringify(managed.body).includes(managedSecret), false);

    const disabledManaged = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "glm-managed-disabled",
      name: "GLM Managed Disabled",
      status: "disabled",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://glm.example.test/anthropic",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      api_key: managedSecret,
    });
    assert.equal(disabledManaged.status, 201);
    assert.equal(disabledManaged.body.status, "disabled");

    const disabledVerification = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-managed-disabled/test`,
      {},
    );
    assert.equal(disabledVerification.status, 200);
    assert.equal(disabledVerification.body.verification.status, "verified");
    assert.equal(disabledVerification.body.connection.status, "disabled");
    assert.equal(JSON.stringify(disabledVerification.body).includes(managedSecret), false);

    const invalidLimits = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "invalid-provider-limits",
      name: "Invalid Provider Limits",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      base_url: "https://glm.example.test/anthropic",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 4_095,
    });
    assert.equal(invalidLimits.status, 400);

    const verified = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-managed/test`,
      {},
    );
    assert.equal(verified.status, 200);
    assert.equal(verified.body.verification.status, "verified");
    assert.equal(verified.body.verification.model, null);
    assert.equal(verified.body.connection.verification.status, "verified");
    assert.equal(verified.body.connection.verification.model, null);
    assert.equal(verified.body.report.model_verified, true);
    assert.deepEqual(verified.body.verification.capabilities, {
      generation: true,
      tool_definitions: true,
      tool_continuation: true,
    });
    assert.equal(verified.body.verification.timings.model_catalog_ms, null);
    assert.equal(typeof verified.body.verification.timings.tool_call_ms, "number");
    assert.equal(typeof verified.body.verification.timings.tool_continuation_ms, "number");
    assert.equal(providerProbeUrl, "https://glm.example.test/anthropic/v1/messages");
    assert.equal(JSON.stringify(verified.body).includes(managedSecret), false);

    const alternateModel = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-managed/test`,
      { model: "glm-5.2-air" },
    );
    assert.equal(alternateModel.status, 200);
    assert.equal(alternateModel.body.verification.status, "verified");
    assert.equal(alternateModel.body.verification.model, "glm-5.2-air");
    assert.match(providerProbeBody, /"model":"glm-5.2-air"/u);

    const undeclaredModel = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-managed/test`,
      { model: "glm-unknown" },
    );
    assert.equal(undeclaredModel.status, 400);
    assert.equal(undeclaredModel.body.code, "provider_model_not_declared");

    const persistedVerification = await getJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-managed`,
    );
    assert.equal(persistedVerification.body.verification.status, "verified");
    assert.equal(persistedVerification.body.verification.model, "glm-5.2-air");
    assert.equal(persistedVerification.body.verification.capabilities.tool_continuation, true);
    assert.equal(typeof persistedVerification.body.verification.timings.tool_call_ms, "number");

    providerProbeStatus = 401;
    const failed = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-managed/test`,
      {},
    );
    assert.equal(failed.status, 200);
    assert.equal(failed.body.verification.status, "failed");
    assert.equal(failed.body.report.model_verified, false);
    assert.match(failed.body.verification.detail, /HTTP 401/);
    assert.equal(JSON.stringify(failed.body).includes(managedSecret), false);

    const unknownSecretField = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      name: "Unsafe",
      agent_runtime: "glm",
      base_url: "https://glm.example.test",
      credential_env: "GLM_API_KEY",
      token: secret,
    });
    assert.equal(unknownSecretField.status, 400);

    const secretMetadata = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      name: "Unsafe Metadata",
      agent_runtime: "glm",
      base_url: "https://glm.example.test",
      credential_env: "GLM_API_KEY",
      metadata: { api_key: secret },
    });
    assert.equal(secretMetadata.status, 400);

    const invalidEnv = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      name: "Invalid Env",
      agent_runtime: "glm",
      base_url: "https://glm.example.test",
      credential_env: "ARBITRARY_SECRET",
    });
    assert.equal(invalidEnv.status, 400);

    const missingEndpoint = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      name: "Missing Endpoint",
      agent_runtime: "glm",
      credential_env: "GLM_API_KEY",
    });
    assert.equal(missingEndpoint.status, 400);

    const mismatch = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "provider-agent-mismatch",
      name: "Provider Agent Mismatch",
      version: {
        model_policy: { provider_connection_id: "missing-connection" },
      },
    });
    assert.equal(mismatch.status, 400);

    const profile = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "provider-agent",
      name: "Provider Agent",
      version: {
        model_policy: { provider_connection_id: "glm-primary", model: "glm-5.2" },
        tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 32 },
      },
    });
    assert.equal(profile.status, 201);

    const created = await createRunForTest(server.baseUrl, {
      intent: "Freeze Provider Connection",
      templateId: "provider-connection-template",
    });
    assert.equal(created.status, 201);
    runId = created.body.run_id;
    const initialPlan = getRunPlan(runId);
    const initialNode = initialPlan?.compiled_nodes[0];
    assert.deepEqual(initialNode?.provider_connection, {
      connection_id: "glm-primary",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://glm.example.test/anthropic",
      model: "glm-5.2",
      credential_source: "environment",
      credential_env: "GLM_API_KEY",
    });

    const run = getRun(runId);
    assert.ok(run && initialPlan && initialNode);
    const envelope = buildDispatchEnvelope(run!, initialPlan!, initialNode!);
    const job = buildRuntimeWorkerJob(envelope);
    assert.equal(job.harness.provider_connection?.credential_env, "GLM_API_KEY");
    assert.equal(job.provision.env.MY_MATE_GLM_ANTHROPIC_BASE_URL, "https://glm.example.test/anthropic");
    assert.equal(job.provision.env.MY_MATE_GLM_MODEL, "glm-5.2");
    assert.equal(JSON.stringify(job).includes(secret), false);

    const updated = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "glm-primary",
      name: "GLM Primary",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      base_url: "https://glm-v2.example.test/anthropic",
      default_model: "glm-5.2-updated",
      credential_env: "GLM_API_KEY",
    });
    assert.equal(updated.status, 201);
    assert.deepEqual(getRunPlan(runId)?.compiled_nodes[0]?.provider_connection, initialNode?.provider_connection);

    const betaList = await getJson(`${server.baseUrl}/api/registry/provider-connections`, {
      "x-my-mate-workspace-id": "beta",
    });
    assert.equal(betaList.status, 200);
    assert.deepEqual(betaList.body.items, []);
    const betaConflict = await postJson(
      `${server.baseUrl}/api/registry/provider-connections`,
      {
        connection_id: "glm-primary",
        name: "Conflicting Connection",
        agent_runtime: "glm",
        base_url: "https://beta.example.test",
        credential_env: "GLM_API_KEY",
      },
      { "x-my-mate-workspace-id": "beta" },
    );
    assert.equal(betaConflict.status, 400);

    const listed = await getJson(`${server.baseUrl}/api/registry/provider-connections`);
    assert.equal(JSON.stringify(listed.body).includes(secret), false);
    const disabled = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/glm-primary/disable`,
      {},
    );
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.status, "disabled");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "provider-connection-template",
      runId,
      agentProfileId: "provider-agent",
    });
    if (previousGlmKey === undefined) delete process.env.GLM_API_KEY;
    else process.env.GLM_API_KEY = previousGlmKey;
  }
});

test("Provider Connection remains unavailable when tool-result continuation fails", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    synthesizeProviderToolProbe: false,
    doctor: {
      fetchImpl: async (_input, init = {}) => {
        const body = JSON.parse(String(init.body || "{}")) as { tools?: unknown[]; messages?: Array<{ content?: unknown }> };
        if (!Array.isArray(body.tools)) {
          return Response.json({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
        }
        const hasToolResult = body.messages?.some((message) =>
          Array.isArray(message.content) && message.content.some((item) =>
            item && typeof item === "object" && (item as { type?: unknown }).type === "tool_result"
          )
        );
        if (hasToolResult) {
          return Response.json({ error: "tool continuation rejected" }, { status: 400 });
        }
        return Response.json({
          model: "glm-5.2",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "probe_call", name: "my_mate_connection_probe", input: {} }],
        });
      },
    },
  });
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "continuation-failure-provider",
      name: "Continuation Failure Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://glm.example.test/anthropic",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      api_key: "continuation-failure-secret",
    });
    assert.equal(connection.status, 201);

    const tested = await postJson(
      `${server.baseUrl}/api/registry/provider-connections/continuation-failure-provider/test`,
      {},
    );
    assert.equal(tested.status, 200);
    assert.equal(tested.body.verification.status, "failed");
    assert.deepEqual(tested.body.verification.capabilities, {
      generation: true,
      tool_definitions: true,
      tool_continuation: false,
    });
    assert.equal(tested.body.verification.timings.model_catalog_ms, null);
    assert.equal(typeof tested.body.verification.timings.tool_call_ms, "number");
    assert.equal(typeof tested.body.verification.timings.tool_continuation_ms, "number");
    assert.match(tested.body.verification.detail, /HTTP 400.*tool continuation rejected/u);

    const persisted = await getJson(
      `${server.baseUrl}/api/registry/provider-connections/continuation-failure-provider`,
    );
    assert.equal(persisted.body.verification.status, "failed");
    assert.equal(persisted.body.verification.capabilities.tool_continuation, false);
  } finally {
    await server.close();
  }
});

test("DeepSeek thinking Connection test verifies basic chat and records missing continuation", async () => {
  resetTestRoot();
  configureEnv();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    synthesizeProviderToolProbe: false,
    doctor: {
      fetchImpl: async (input, init = {}) => {
        if (String(input).endsWith("/v1/models")) return Response.json({ data: [{ id: "deepseek-flash" }] });
        const body = JSON.parse(String(init.body || "{}")) as { tools?: unknown[] };
        return Response.json({
          model: "deepseek-flash",
          choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          tools_received: Array.isArray(body.tools),
        });
      },
    },
  });
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "deepseek-basic-connection",
      name: "DeepSeek Basic Connection",
      agent_runtime: "codex",
      provider: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.example/v1",
      models: ["deepseek-flash"],
      default_model: "deepseek-flash",
      credential_source: "managed",
      api_key: "deepseek-test-secret",
    });
    assert.equal(connection.status, 201);
    const tested = await postJson(`${server.baseUrl}/api/registry/provider-connections/deepseek-basic-connection/test`, {});
    assert.equal(tested.status, 200);
    assert.equal(tested.body.verification.status, "verified");
    assert.deepEqual(tested.body.verification.capabilities, {
      generation: true,
      tool_definitions: true,
      tool_continuation: false,
    });
    assert.match(tested.body.verification.detail, /Ordinary chat is available/u);
  } finally {
    await server.close();
  }
});

test("orchestrator Agent policy drives registry synthesis defaults", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_PLANNER_PROVIDER: "rule_based_v1",
  });
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    description: "Research and analyze topics",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research"],
  });
  seedSkill({
    skill_id: "writing-skill",
    name: "Writing Skill",
    description: "Draft and edit content",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Research investigations and analysis",
    default_skills: ["research-skill"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Drafts customer-facing content",
    default_skills: ["writing-skill"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const saved = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "registry-policy-orchestrator",
      name: "Registry Policy Orchestrator",
      version: {
        role: "orchestrator",
        system_prompt: "Use the default roster and require review.",
        model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null, allow_runtime_override: true },
        tool_policy: { allowed_tools: ["read", "write"], denied_tools: [], max_tool_rounds: null },
        metadata: {
          planner_provider_id: "rule_based_v1",
          preferred_agent_ids: ["writer-agent"],
          planning_policy: { max_agent_nodes: 2 },
          handoff_policy: { require_review: true },
        },
      },
    });
    assert.equal(saved.status, 201);

    const response = await postJson(`${server.baseUrl}/api/planner/dag-draft`, {
      intent: "Do something abstract without published templates",
      inputs: {
        goal: "Abstract goal",
      },
      orchestrator_agent_id: "registry-policy-orchestrator",
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.planner_context.provider_id, "rule_based_v1");
    assert.equal(response.body.planner_context.default_max_agent_nodes, 2);
    assert.equal(response.body.planner_context.require_review, true);
    assert.deepEqual(response.body.planner_context.preferred_agent_ids, ["writer-agent"]);
    assert.equal(response.body.planner_context.draft_strategy, "registry_synthesis");
    assert.equal(response.body.registry_recommendations.length, 2);
    assert.equal(response.body.registry_recommendations[0].agent_id, "writer-agent");
    assert.equal(response.body.draft_template.nodes.length, 3);
    assert.equal(response.body.draft_template.metadata.planner_require_review, true);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      agentProfileId: "writer-agent",
      skillId: "writing-skill",
    });
    cleanupTestArtifacts({
      agentProfileId: "research-agent",
      skillId: "research-skill",
    });
  }
});

test("session-native planning inherits orchestrator Agent planner context", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_PLANNER_PROVIDER: "rule_based_v1",
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "orchestrator-profile-session-template",
      name: "Session Planner Template",
      description: "Drive session-native DAG and plan generation",
      metadata: {
        domain: "coding",
      },
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const saved = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "studio-session-orchestrator",
      name: "Studio Session Orchestrator",
      version: {
        role: "orchestrator",
        system_prompt: "Bias session-native planning toward coding templates and explicit review.",
        model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null, allow_runtime_override: true },
        tool_policy: { allowed_tools: ["read", "write"], denied_tools: [], max_tool_rounds: null },
        metadata: { planner_provider_id: "local_semantic_v1", preferred_agent_ids: ["backend"] },
      },
    });
    assert.equal(saved.status, 201);

    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Fix backend bug and run tests",
      agent_id: "studio-session-orchestrator",
      created_by: "test-user",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;
    const stored = getSession(sessionId);
    assert.ok(stored);
    assert.equal(stored?.metadata.agent_id, "studio-session-orchestrator");

    const draft = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-draft`, {
      template_id: "orchestrator-profile-session-template",
      inputs: {
        goal: "Fix backend bug and run tests",
      },
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.planner_context.provider_id, "local_semantic_v1");
    assert.equal(draft.body.planner_context.requested_provider_id, "local_semantic_v1");
    assert.equal(draft.body.planner_context.requested_model, undefined);
    assert.equal(draft.body.planner_context.orchestrator_agent_id, "studio-session-orchestrator");
    assert.equal(
      draft.body.planner_context.orchestrator_system_prompt,
      "Bias session-native planning toward coding templates and explicit review.",
    );

    const planned = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/plan`, {
      template_id: "orchestrator-profile-session-template",
      inputs: {
        goal: "Fix backend bug and run tests",
      },
    });
    assert.equal(planned.status, 200);
    assert.equal(planned.body.recommendation?.planner_context?.provider_id, "local_semantic_v1");
    assert.equal(
      planned.body.recommendation?.planner_context?.requested_provider_id,
      "local_semantic_v1",
    );
    assert.equal(planned.body.recommendation?.planner_context?.requested_model, undefined);
    assert.equal(
      planned.body.recommendation?.planner_context?.orchestrator_agent_id,
      "studio-session-orchestrator",
    );
    assert.equal(
      planned.body.messages[1].content.recommendation?.planner_context?.orchestrator_system_prompt,
      "Bias session-native planning toward coding templates and explicit review.",
    );
    assert.equal(
      planned.body.candidate_plan.planner_context.requested_provider_id,
      "local_semantic_v1",
    );
    assert.equal(planned.body.candidate_plan.planner_context.requested_model, undefined);
    assert.equal(
      planned.body.candidate_plan.planner_context.orchestrator_agent_id,
      "studio-session-orchestrator",
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "orchestrator-profile-session-template",
      sessionId,
    });
  }
});

test("run plan compiler pins migrated Agent bindings without legacy runtime fields", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "registry-compile-template",
      nodes: [
        {
          id: "node_registry",
          name: "Registry Bound Node",
          type: "agent_task",
          agent_id: "registry-agent",
          allowed_skills: ["node-skill", "blocked-skill"],
          config: {
            allowed_tools: ["node-tool"],
            output_contract: {
              expected_artifacts: ["registry-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    seedSkill({
      skill_id: "default-skill",
      name: "Default Skill",
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "registry-compile-provider",
      name: "Registry Compile Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      base_url: "https://glm.example.test/anthropic",
      default_model: "glm-5.2",
      credential_source: "managed",
      api_key: "registry-compile-test-secret",
      credential_env: "GLM_API_KEY",
    });
    recordProviderConnectionVerification("registry-compile-provider", {
      status: "verified",
      tested_at: new Date().toISOString(),
      detail: "test fixture verified",
      duration_ms: 1,
      model: "glm-5.2",
    });
    const agent = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "registry-agent",
      name: "Registry Agent",
      version: {
        model_policy: { provider_connection_id: "registry-compile-provider", model: "glm-5.2" },
        skill_policy: { locked_skills: [], dynamic_activation: false },
        tool_policy: {
          allowed_tools: ["profile-tool", "node-tool"],
          denied_tools: [],
          max_tool_rounds: 8,
        },
      },
    });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Registry compile",
      templateId: "registry-compile-template",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const compiled = plan?.compiled_nodes[0];
    assert.equal("openclaw_agent_id" in (compiled || {}), false);
    assert.equal(compiled?.agent_runtime, "glm");
    assert.equal(compiled?.agent_id, "registry-agent");
    assert.equal(compiled?.agent_binding_snapshot?.agent_id, "registry-agent");
    assert.deepEqual(compiled?.allowed_skills, []);
    assert.deepEqual(compiled?.allowed_tools, ["node-tool"]);
    assert.equal(compiled?.registry_provenance.agent_id_requested, "registry-agent");
    assert.equal(compiled?.registry_provenance.agent_source, "registry");
    assert.equal(compiled?.registry_provenance.runtime_agent_ref_source, "registry");

    const run = getRun(runId);
    assert.ok(run);
    assert.ok(plan);
    assert.ok(compiled);
    const envelope = buildDispatchEnvelope(run!, plan!, compiled);
    assert.deepEqual(envelope.registry_provenance, compiled.registry_provenance);
    const enrichedEnvelope = buildDispatchEnvelope(run!, plan!, compiled, {
      extraInputPayload: {
        upstream_context: {
          nodes: [
            {
              node_id: "node_research",
              node_name: "Gather Research",
              summary: "Collected research context",
              artifacts: [
                {
                  name: "research-summary.txt",
                  storage_uri: "bridge://dispatches/disp_research/agent-report",
                },
              ],
            },
          ],
        },
      },
    });
    assert.equal(
      (
        enrichedEnvelope.input_payload.upstream_context as {
          nodes: Array<{ node_id: string; artifacts: Array<{ name: string }> }>;
        }
      ).nodes[0]?.node_id,
      "node_research",
    );
    assert.equal(
      (
        enrichedEnvelope.input_payload.upstream_context as {
          nodes: Array<{ node_id: string; artifacts: Array<{ name: string }> }>;
        }
      ).nodes[0]?.artifacts[0]?.name,
      "research-summary.txt",
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "registry-compile-template",
      runId,
      agentId: "registry-agent",
      skillId: "default-skill",
    });
  }
});

test("run plan compiler never falls back to legacy template runtime bindings", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "registry-disabled-compile-template",
      nodes: [
        {
          id: "node_disabled",
          name: "Disabled Registry Node",
          type: "agent_task",
          agent_id: "disabled-agent",
          allowed_skills: ["node-skill"],
          config: {
            allowed_tools: ["node-tool"],
            output_contract: {},
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "registry-disabled-provider",
      name: "Registry Disabled Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      base_url: "https://glm.example.test/anthropic",
      default_model: "glm-5.2",
      credential_source: "managed",
      api_key: "registry-disabled-test-secret",
      credential_env: "GLM_API_KEY",
    });
    recordProviderConnectionVerification("registry-disabled-provider", {
      status: "verified",
      tested_at: new Date().toISOString(),
      detail: "test fixture verified",
      duration_ms: 1,
      model: "glm-5.2",
    });
    const disabledAgent = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "disabled-agent",
      name: "Disabled Agent",
      version: {
        model_policy: { provider_connection_id: "registry-disabled-provider", model: "glm-5.2" },
      },
    });
    assert.equal(disabledAgent.status, 201, JSON.stringify(disabledAgent.body));
    await postJson(`${server.baseUrl}/api/agents/disabled-agent/disable`, {});

    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Disabled registry compile",
      templateId: "registry-disabled-compile-template",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.equal("openclaw_agent_id" in (plan?.compiled_nodes[0] || {}), false);
    assert.deepEqual(plan?.compiled_nodes[0]?.allowed_skills, ["node-skill"]);
    assert.deepEqual(plan?.compiled_nodes[0]?.allowed_tools, ["node-tool"]);
    assert.equal(plan?.compiled_nodes[0]?.registry_provenance.agent_id_requested, "disabled-agent");
    assert.equal(plan?.compiled_nodes[0]?.registry_provenance.agent_status, "disabled");
    assert.equal(plan?.compiled_nodes[0]?.registry_provenance.agent_source, "none");
    assert.equal(plan?.compiled_nodes[0]?.registry_provenance.runtime_agent_ref_source, "none");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "registry-disabled-compile-template",
      runId,
      agentId: "disabled-agent",
    });
  }
});

test("planner template selection recommends a published template by intent", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    default_skills: [],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "research-summary-template",
      name: "Research Summary Template",
      description: "Collect competitor research and write a summary",
      metadata: {
        domain: "research",
      },
    }),
  );
  seedTemplate(
    buildPublishedTemplate({
      template_id: "invoice-template",
      name: "Invoice Processing Template",
      description: "Parse invoices and extract payment fields",
      metadata: {
        domain: "finance",
      },
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/planner/template-selection`, {
      intent: "Please help me collect competitor research and produce a summary",
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.selected_template.template_id, "research-summary-template");
    assert.ok(response.body.selected_template.score > 0);
    assert.ok(response.body.selected_template.matched_terms.includes("research"));
    assert.equal(response.body.planner_context.planner_model, "rule_based_v1");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "research-summary-template",
    });
    cleanupTestArtifacts({
      templateId: "invoice-template",
    });
    cleanupTestArtifacts({
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("planner candidate plan compiles frontier without creating a run", async () => {
  resetTestRoot();
  configureEnv();
  for (const skillId of ["research", "coding-agent", "writing"]) {
    seedSkill({
      skill_id: skillId,
      name: skillId,
    });
  }
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    default_skills: [],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "planner-frontier-template",
      nodes: [
        {
          id: "node_collect",
          name: "Collect Research",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["research", "coding-agent"],
          config: {
            allowed_tools: ["read", "shell"],
            output_contract: {
              expected_artifacts: ["research-notes"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_write",
          name: "Write Summary",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["writing"],
          config: {
            allowed_tools: ["write"],
            output_contract: {
              expected_artifacts: ["summary"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_collect",
          to: "node_write",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/planner/candidate-plan`, {
      intent: "Research competitors and write a summary",
      template_id: "planner-frontier-template",
      inputs: {
        goal: "Research competitors",
      },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.validation.passed, true);
    assert.deepEqual(response.body.validation.warnings, []);
    assert.equal(response.body.candidate_plan.run_id, "candidate_run");
    assert.equal(response.body.candidate_plan.status, "draft");
    assert.equal(response.body.candidate_plan.compiled_nodes.length, 2);
    assert.equal(response.body.candidate_plan.frontier.length, 1);
    const firstNode = response.body.candidate_plan.compiled_nodes.find(
      (node: { node_id: string }) => node.node_id === "node_collect",
    );
    assert.equal(response.body.candidate_plan.frontier[0], firstNode.node_run_id);
    assert.equal(response.body.candidate_plan.planner_context.template_selected_by, "planner");
    assert.equal(getRun("candidate_run"), null);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "planner-frontier-template",
      agentProfileId: "backend",
    });
    for (const skillId of ["research", "coding-agent", "writing"]) {
      cleanupTestArtifacts({
        skillId,
      });
    }
  }
});

test("planner candidate plan validates registry-bound agents and skills", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "known-active",
    name: "Known Active",
  });
  seedSkill({
    skill_id: "disabled-skill",
    name: "Disabled Skill",
    status: "disabled",
  });
  seedSkill({
    skill_id: "blocked-skill",
    name: "Blocked Skill",
  });
  seedAgentProfile({
    profile_id: "active-agent",
    name: "Active Agent",
    default_skills: ["known-active"],
    disallowed_skills: ["blocked-skill"],
  });
  seedAgentProfile({
    profile_id: "disabled-agent",
    name: "Disabled Agent",
    status: "disabled",
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "planner-registry-validation-template",
      agent_profile_bindings: {
        "active-agent": "legacy-active",
        "disabled-agent": "legacy-disabled",
        missing_agent: "legacy-missing",
      },
      nodes: [
        {
          id: "node_active",
          name: "Active Node",
          type: "agent_task",
          agent_profile: "active-agent",
          allowed_skills: ["unknown-skill", "disabled-skill", "blocked-skill"],
          config: {},
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_disabled",
          name: "Disabled Node",
          type: "agent_task",
          agent_profile: "disabled-agent",
          allowed_skills: [],
          config: {},
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_missing",
          name: "Missing Node",
          type: "agent_task",
          agent_profile: "missing_agent",
          allowed_skills: [],
          config: {},
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/planner/candidate-plan`, {
      intent: "Validate registry warnings",
      template_id: "planner-registry-validation-template",
      inputs: {
        goal: "Check registry",
      },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.validation.passed, false);
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_missing (Missing Node) uses unknown Agent: missing_agent",
      ),
    );
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_disabled (Disabled Node) uses disabled Agent: disabled-agent",
      ),
    );
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_active (Active Node) uses unknown skill: unknown-skill",
      ),
    );
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_active (Active Node) uses disabled skill: disabled-skill",
      ),
    );
    assert.ok(
      response.body.validation.warnings.includes(
        "Node node_active (Active Node) Skill blocked-skill is denied by Agent active-agent.",
      ),
    );
    assert.equal(
      response.body.candidate_plan.planner_context.registry_validation.executable_node_count,
      3,
    );
    assert.equal(
      response.body.candidate_plan.planner_context.registry_validation.registry_bound_node_count,
      1,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "planner-registry-validation-template",
      agentProfileId: "active-agent",
      skillId: "known-active",
    });
    cleanupTestArtifacts({
      agentProfileId: "disabled-agent",
      skillId: "disabled-skill",
    });
    cleanupTestArtifacts({
      skillId: "blocked-skill",
    });
  }
});

test("planner candidate plan warns about missing required inputs", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    default_skills: [],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "planner-required-input-template",
      input_schema: {
        type: "object",
        properties: {
          goal: { type: "string" },
          audience: { type: "string" },
        },
        required: ["goal", "audience"],
      },
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/planner/candidate-plan`, {
      intent: "Build a plan",
      template_id: "planner-required-input-template",
      inputs: {
        goal: "Plan the task",
      },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.validation.passed, false);
    assert.ok(response.body.validation.warnings.includes("Missing required input: audience"));
    assert.ok(
      response.body.validation.details.some(
        (detail: { code: string; category: string; field: string | null }) =>
          detail.code === "missing_required_input" &&
          detail.category === "required_input" &&
          detail.field === "audience",
      ),
    );
    assert.equal(response.body.candidate_plan.planner_context.validation_passed, false);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "planner-required-input-template",
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("planner preview smoke covers strict block and explicit warn override run creation", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "planner-strict-override-smoke-template",
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const plannerPreview = await postJson(`${server.baseUrl}/api/planner/candidate-plan`, {
      intent: "Smoke preview before run creation",
      template_id: "planner-strict-override-smoke-template",
      inputs: {
        goal: "Preview validation before explicit override",
      },
    });

    assert.equal(plannerPreview.status, 200);
    assert.equal(plannerPreview.body.validation.passed, false);
    assert.ok(
      plannerPreview.body.validation.details.some(
        (detail: { code: string; category: string; node_id: string | null }) =>
          detail.code === "unknown_agent" &&
          detail.category === "registry" &&
          detail.node_id === "node_backend",
      ),
    );
    assert.equal(plannerPreview.body.candidate_plan.run_id, "candidate_run");
    assert.equal(getRun("candidate_run"), null);

    const strictCreate = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Smoke strict block",
      template_id: "planner-strict-override-smoke-template",
      inputs: {
        goal: "Preview validation before explicit override",
      },
    });

    assert.equal(strictCreate.status, 409);
    assert.equal(strictCreate.body.code, "run_validation_failed");
    assert.equal(strictCreate.body.validation.passed, false);
    assert.ok(
      strictCreate.body.validation.details.some(
        (detail: { code: string; category: string; node_id: string | null }) =>
          detail.code === "unknown_agent" &&
          detail.category === "registry" &&
          detail.node_id === "node_backend",
      ),
    );

    const runsAfterStrictBlock = await getJson(`${server.baseUrl}/api/runs`);
    assert.equal(runsAfterStrictBlock.status, 200);
    assert.equal(runsAfterStrictBlock.body.items.length, 0);

    const warnCreate = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Smoke warn override",
      template_id: "planner-strict-override-smoke-template",
      inputs: {
        goal: "Preview validation before explicit override",
      },
      validation_mode: "warn",
    });

    assert.equal(warnCreate.status, 201);
    runId = warnCreate.body.run_id;
    assert.equal(warnCreate.body.status, "queued");
    assert.equal(warnCreate.body.validation.passed, false);
    assert.ok(
      warnCreate.body.validation.details.some(
        (detail: { code: string; category: string; node_id: string | null }) =>
          detail.code === "unknown_agent" &&
          detail.category === "registry" &&
          detail.node_id === "node_backend",
      ),
    );

    const createdRun = getRun(runId);
    assert.ok(createdRun);
    assert.equal(createdRun?.template_id, "planner-strict-override-smoke-template");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "planner-strict-override-smoke-template",
      runId,
    });
  }
});

test("planner dag draft derives editable template draft from intent and registry-aware template selection", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    tags: ["market", "research"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Handles market research analysis",
    default_skills: ["research-skill"],
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "planner-dag-draft-template",
      name: "Market Research Workflow",
      description: "Research market signals and summarize findings",
      agent_profile_bindings: {
        "research-agent": "legacy-research-agent",
      },
      nodes: [
        {
          id: "node_research",
          name: "Research Market",
          type: "agent_task",
          agent_profile: "research-agent",
          allowed_skills: ["research-skill"],
          config: {
            allowed_tools: ["read", "write"],
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_end",
          name: "End",
          type: "end",
          agent_profile: null,
          allowed_skills: [],
          config: {},
          retry_policy: {
            max_attempts: 0,
            backoff_seconds: 0,
          },
          timeout_seconds: 60,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_research",
          to: "node_end",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/planner/dag-draft`, {
      intent: "Research market expansion opportunities",
      inputs: {
        goal: "Assess the market",
      },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.planner_context.draft_strategy, "template_variant");
    assert.equal(response.body.planner_context.human_confirmation_required, true);
    assert.equal(response.body.planner_context.source_template_id, "planner-dag-draft-template");
    assert.equal(response.body.draft_template.status, undefined);
    assert.equal(response.body.draft_template.nodes.length, 2);
    assert.equal(response.body.validation.passed, true);
    assert.equal(response.body.registry_recommendations[0].agent_id, "research-agent");
    assert.equal(response.body.registry_recommendations[0].runtime_agent_ref, "research-agent");

    const templates = await getJson(`${server.baseUrl}/api/templates`);
    assert.equal(templates.status, 200);
    assert.equal(
      templates.body.items.some(
        (item: { template_id: string }) => item.template_id === response.body.draft_template.template_id,
      ),
      false,
    );
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "planner-dag-draft-template",
      agentProfileId: "research-agent",
      skillId: "research-skill",
    });
  }
});

test("planner dag draft synthesizes a registry-backed DAG when no template is published", async () => {
  resetTestRoot();
  configureEnv();
  seedSkill({
    skill_id: "writing-skill",
    name: "Writing Skill",
    tags: ["write", "draft"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Drafts customer-facing content",
    default_skills: ["writing-skill"],
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const response = await postJson(`${server.baseUrl}/api/planner/dag-draft`, {
      intent: "Write a customer update",
      inputs: {
        goal: "Create the update",
      },
      max_agent_nodes: 1,
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.planner_context.draft_strategy, "registry_synthesis");
    assert.equal(response.body.template_recommendation, null);
    assert.equal(response.body.draft_template.nodes.length, 2);
    assert.equal(response.body.draft_template.nodes[0].agent_id, "writer-agent");
    assert.equal(response.body.draft_template.nodes[0].agent_profile, undefined);
    assert.deepEqual(response.body.draft_template.nodes[0].allowed_skills, ["writing-skill"]);
    assert.equal(response.body.draft_template.edges[0].from, "node_task_1");
    assert.equal(response.body.draft_template.edges[0].to, "node_end");
    assert.equal(response.body.validation.passed, true);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      agentProfileId: "writer-agent",
      skillId: "writing-skill",
    });
  }
});

test("callback waiting_human creates approval and mobile detail exposes next actions", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: "human_review",
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Approval required run",
      template_id: "mobile-test-template",
      inputs: {
        goal: "Verify approval gating",
      },
      validation_mode: "warn",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;
    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const callback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 60,
          message: "Need approval before continuing",
        },
        raw_ref: {
          dispatch_id: "disp_wait_001",
          provider_refs: { task_id: "task_wait_001", session_id: "sess_wait_001" },
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(callback.status, 202);

    const approvals = listApprovals("pending");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].run_id, runId);

    const mobileDetail = await getJson(`${server.baseUrl}/api/mobile/runs/${runId}`);
    assert.equal(mobileDetail.status, 200);
    assert.equal(mobileDetail.body.run.status, "waiting_human");
    assert.equal(mobileDetail.body.pending_approvals.length, 1);
    assert.equal(mobileDetail.body.pending_human_inputs.length, 0);
    assert.ok(mobileDetail.body.next_actions.includes("approve"));
    assert.ok(mobileDetail.body.next_actions.includes("reject"));

    const events = listRunEvents(runId);
    assert.ok(events.some((event) => event.type === "approval.requested"));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("callback waiting_human auto-approves when configured and completed callback persists artifact", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_AUTO_APPROVE_HUMAN_GATES: "true",
  });
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: {
            type: "object",
            properties: {
              answer: { type: "string" },
            },
          },
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Auto approve run",
      template_id: "mobile-test-template",
      inputs: {
        goal: "Verify auto approval",
      },
      validation_mode: "warn",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;
    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const waitingCallback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 80,
          message: "Need extra input before continuing",
        },
        raw_ref: {
          dispatch_id: "disp_auto_001",
          provider_refs: { task_id: "task_auto_001", session_id: "sess_auto_001" },
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(waitingCallback.status, 202);
    assert.equal(listApprovals("pending").length, 0);
    assert.equal(listHumanInputs("pending").length, 0);

    const detailAfterAutoApprove = await getJson(`${server.baseUrl}/api/mobile/runs/${runId}`);
    assert.equal(detailAfterAutoApprove.status, 200);
    assert.equal(detailAfterAutoApprove.body.run.status, "running");
    assert.equal(detailAfterAutoApprove.body.pending_approvals.length, 0);
    assert.equal(detailAfterAutoApprove.body.pending_human_inputs.length, 0);

    const completedCallback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "completed",
        progress: {
          percent: 100,
          message: "Backend task completed",
        },
        artifacts: [
          {
            artifact_id: "artifact_backend_001",
            type: "summary",
            name: "backend-report.txt",
            storage_uri: "bridge://dispatches/disp_auto_001/report",
            mime_type: "text/plain",
            size_bytes: 42,
          },
        ],
        raw_ref: {
          dispatch_id: "disp_auto_001",
          provider_refs: { task_id: "task_auto_001", session_id: "sess_auto_001" },
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(completedCallback.status, 202);

    const run = getRun(runId);
    assert.equal(run?.status, "completed");

    const artifacts = listArtifacts(runId);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].artifact_id, "artifact_backend_001");

    const mobileDetail = await getJson(`${server.baseUrl}/api/mobile/runs/${runId}`);
    assert.equal(mobileDetail.status, 200);
    assert.equal(mobileDetail.body.run.status, "completed");
    assert.equal(mobileDetail.body.artifacts.length, 1);
    assert.equal(mobileDetail.body.timeline.at(-1).type, "run.completed");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("mobile home inbox and follow-up aggregate pending work", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_gate",
          name: "Approval Gate",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: "human_review",
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Inbox approval run",
      goal: "Aggregate pending approval",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const callback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 55,
          message: "Need approval on phone",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(callback.status, 202);

    const home = await getJson(`${server.baseUrl}/api/mobile/home`);
    assert.equal(home.status, 200);
    assert.equal(home.body.overview.total_runs, 1);
    assert.equal(home.body.overview.waiting_runs, 1);
    assert.equal(home.body.overview.pending_approval_count, 1);
    assert.equal(home.body.overview.pending_human_input_count, 0);
    assert.equal(home.body.inbox.pending_count, 1);
    assert.equal(home.body.missions.total_missions, 0);
    assert.equal(home.body.missions.missions_needing_attention, 0);
    assert.equal(home.body.focus_session, null);
    assert.deepEqual(home.body.recent_sessions, []);
    assert.equal(home.body.focus_run.run_id, runId);
    assert.ok(home.body.recent_runs.some((item: { run_id: string }) => item.run_id === runId));

    const inbox = await getJson(`${server.baseUrl}/api/mobile/inbox`);
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.items.length, 1);
    assert.equal(inbox.body.items[0].kind, "approval");
    assert.equal(inbox.body.items[0].run_id, runId);
    assert.equal(inbox.body.items[0].task.node_run_id, nodeRunId);
    assert.deepEqual(inbox.body.items[0].next_actions, ["approve", "reject"]);
    assert.equal(inbox.body.items[0].source, "legacy_run");
    assert.equal(inbox.body.items[0].actionable, true);

    const followUp = await getJson(`${server.baseUrl}/api/mobile/runs/${runId}/follow-up`);
    assert.equal(followUp.status, 200);
    assert.equal(followUp.body.run.run_id, runId);
    assert.equal(followUp.body.blocker, "Need approval on phone");
    assert.equal(followUp.body.pending_approvals.length, 1);
    assert.equal(followUp.body.pending_human_inputs.length, 0);
    assert.equal(followUp.body.active_task.node_run_id, nodeRunId);
    assert.equal(followUp.body.latest_timeline[0].type, "approval.requested");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("mobile home projects focus mission and recent mission summaries", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare today's account follow-up",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const followUp = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Use a practical tone and include next actions",
    });
    assert.equal(followUp.status, 201);

    const home = await getJson(`${server.baseUrl}/api/mobile/home`);
    assert.equal(home.status, 200);
    assert.equal(home.body.missions.total_missions, 1);
    assert.equal(home.body.missions.active_missions, 0);
    assert.equal(home.body.missions.waiting_missions, 0);
    assert.equal(home.body.missions.missions_needing_attention, 1);
    assert.equal(home.body.focus_session.session_id, sessionId);
    assert.equal(home.body.focus_session.mission_snapshot.missionTitle, "Prepare today's account follow-up");
    assert.equal(home.body.focus_session.mission_view.title, "Prepare today's account follow-up");
    assert.equal(typeof home.body.focus_session.mission_view.routeLabel, "string");
    assert.equal(home.body.focus_session.mission_snapshot.spec.constraints[0], "Use a practical tone and include next actions");
    assert.equal(home.body.recent_sessions.length, 1);
    assert.equal(home.body.recent_sessions[0].session_id, sessionId);
    assert.equal(home.body.recent_sessions[0].mission_snapshot.nextActionLabel, "Continue the conversation");
    assert.equal(home.body.recent_sessions[0].mission_view.nextActionLabel, "Continue the conversation");
    assert.equal(home.body.focus_run, null);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
    });
  }
});

test("missions list returns mission-first items projected from sessions", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare today's account follow-up",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const list = await getJson(`${server.baseUrl}/api/missions`);
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 1);
    assert.equal(list.body.items[0].mission_id, sessionId);
    assert.equal(list.body.items[0].session_id, sessionId);
    assert.equal(list.body.items[0].mission_snapshot.missionTitle, "Prepare today's account follow-up");
    assert.equal(list.body.items[0].mission_spec.objective, "Prepare today's account follow-up");
    assert.equal(list.body.items[0].mission_projection.spec.objective, "Prepare today's account follow-up");
    assert.equal(list.body.items[0].mission_projection.view.title, "Prepare today's account follow-up");
    assert.equal(list.body.items[0].mission_view.title, "Prepare today's account follow-up");
    assert.equal(typeof list.body.items[0].mission_view.statusLabel, "string");
    assert.equal(typeof list.body.items[0].mission_view.routeLabel, "string");
    assert.equal(typeof list.body.items[0].mission_view.workLabel, "string");
    assert.equal(typeof list.body.items[0].mission_view.checkpointLabel, "string");
    assert.ok(Array.isArray(list.body.items[0].active_run_ids));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
    });
  }
});

test("compact and task tree lists project historical planning failures as recoverable", async () => {
  resetTestRoot();
  configureEnv();
  const session = createSession({ title: "Historical planning blocker" });
  session.status = "failed";
  saveSession(session);
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: "planning-blocker-user" });
  transitionTaskCheckpoint(checkpoint, {
    status: "failed",
    reason: "unrecoverable_error",
    errorCode: "conversation_dag_proposal_required",
    errorMessage: "The planning contract was not satisfied.",
    nextAction: "Review the planning blocker and retry.",
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const compact = await getJson(`${server.baseUrl}/api/sessions?projection=compact`);
    assert.equal(compact.status, 200);
    assert.equal(compact.body.items[0].status, "waiting_human");

    const taskTree = await getJson(`${server.baseUrl}/api/sessions?projection=task_tree`);
    assert.equal(taskTree.status, 200);
    assert.equal(taskTree.body.items[0].status, "waiting_human");

    const waiting = await getJson(`${server.baseUrl}/api/sessions?projection=compact&status=waiting_human`);
    assert.equal(waiting.status, 200);
    assert.equal(waiting.body.items.length, 1);

    const failed = await getJson(`${server.baseUrl}/api/sessions?projection=compact&status=failed`);
    assert.equal(failed.status, 200);
    assert.equal(failed.body.items.length, 0);

    const checkpointResponse = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/checkpoints/latest`);
    assert.equal(checkpointResponse.status, 200);
    assert.equal(checkpointResponse.body.status, "failed");
    assert.equal(checkpointResponse.body.last_error_code, "conversation_dag_proposal_required");
  } finally {
    await server.close();
    cleanupTestArtifacts({ sessionId: session.session_id });
  }
});

test("session and mission lists support search archive and direct open", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let alphaSessionId = "";
  let betaSessionId = "";

  try {
    const alpha = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare alpha account handoff",
    });
    const beta = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Build beta archive candidate",
    });
    assert.equal(alpha.status, 201);
    assert.equal(beta.status, 201);
    alphaSessionId = alpha.body.session.session_id;
    betaSessionId = beta.body.session.session_id;

    const search = await getJson(`${server.baseUrl}/api/missions?q=alpha`);
    assert.equal(search.status, 200);
    assert.equal(search.body.items.length, 1);
    assert.equal(search.body.items[0].session_id, alphaSessionId);

    const compact = await getJson(`${server.baseUrl}/api/sessions?projection=compact&q=alpha`);
    assert.equal(compact.status, 200);
    assert.equal(compact.body.items.length, 1);
    assert.equal(compact.body.items[0].session_id, alphaSessionId);

    const archive = await postJson(`${server.baseUrl}/api/sessions/${betaSessionId}/archive`, {
      requested_by: "tester",
      reason: "Covered by another mission.",
    });
    assert.equal(archive.status, 200);
    assert.equal(archive.body.session.archived, true);
    assert.equal(archive.body.session.archived_by, "tester");

    const defaultMissions = await getJson(`${server.baseUrl}/api/missions`);
    assert.equal(defaultMissions.status, 200);
    assert.ok(defaultMissions.body.items.some((item: { session_id: string }) => item.session_id === alphaSessionId));
    assert.ok(!defaultMissions.body.items.some((item: { session_id: string }) => item.session_id === betaSessionId));

    const archivedMissions = await getJson(`${server.baseUrl}/api/missions?visibility=archived`);
    assert.equal(archivedMissions.status, 200);
    assert.equal(archivedMissions.body.items.length, 1);
    assert.equal(archivedMissions.body.items[0].session_id, betaSessionId);
    assert.equal(archivedMissions.body.items[0].archived, true);

    const archivedSessions = await getJson(`${server.baseUrl}/api/sessions?visibility=archived&q=beta`);
    assert.equal(archivedSessions.status, 200);
    assert.equal(archivedSessions.body.items.length, 1);
    assert.equal(archivedSessions.body.items[0].session_id, betaSessionId);

    const direct = await getJson(`${server.baseUrl}/api/sessions/${betaSessionId}`);
    assert.equal(direct.status, 200);
    assert.equal(direct.body.session.session_id, betaSessionId);
    assert.equal(direct.body.session.archived, true);

    const unarchive = await postJson(`${server.baseUrl}/api/sessions/${betaSessionId}/unarchive`, {
      requested_by: "tester",
    });
    assert.equal(unarchive.status, 200);
    assert.equal(unarchive.body.session.archived, false);

    const restored = await getJson(`${server.baseUrl}/api/missions?q=beta`);
    assert.equal(restored.status, 200);
    assert.equal(restored.body.items.length, 1);
    assert.equal(restored.body.items[0].session_id, betaSessionId);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId: alphaSessionId,
    });
    if (betaSessionId) {
      cleanupTestArtifacts({
        sessionId: betaSessionId,
      });
    }
  }
});

test("bulk session archive deduplicates ids and reports partial failures", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });

  try {
    const emptyArchive = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: [],
    });
    assert.equal(emptyArchive.status, 400);
    assert.equal(emptyArchive.body.code, "invalid_request");

    const oversizedArchive = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: Array.from({ length: 101 }, (_, index) => `session-${index}`),
    });
    assert.equal(oversizedArchive.status, 400);
    assert.equal(oversizedArchive.body.code, "bulk_archive_limit_exceeded");

    const alpha = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare bulk archive alpha",
    });
    const beta = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare bulk archive beta",
    });
    assert.equal(alpha.status, 201);
    assert.equal(beta.status, 201);
    const alphaSessionId = alpha.body.session.session_id;
    const betaSessionId = beta.body.session.session_id;

    const missingIdempotencyKey = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: [alphaSessionId],
    });
    assert.equal(missingIdempotencyKey.status, 400);
    assert.equal(missingIdempotencyKey.body.code, "idempotency_key_required");

    const archive = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: [alphaSessionId, betaSessionId, alphaSessionId, "missing-session"],
      requested_by: "bulk-tester",
      reason: "Bulk archive regression test.",
    }, { "idempotency-key": "bulk-archive-regression" });
    assert.equal(archive.status, 200, JSON.stringify(archive.body));
    assert.equal(archive.body.archived_count, 2);
    assert.equal(archive.body.failed_count, 1);
    assert.equal(archive.body.results.length, 3);
    assert.equal(
      archive.body.results.find((item: { session_id: string }) => item.session_id === "missing-session")?.code,
      "not_found",
    );
    assert.ok(Array.isArray(archive.body.task_tree));
    assert.equal(
      archive.body.task_tree.find((item: { session_id: string }) => item.session_id === alphaSessionId)?.archived,
      true,
    );
    assert.equal(getSession(alphaSessionId)?.archived_by, "bulk-tester");
    assert.equal(getSession(betaSessionId)?.metadata.archived_reason, "Bulk archive regression test.");

    const alphaArchivedAt = getSession(alphaSessionId)?.archived_at;
    const replay = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: ["missing-session", betaSessionId, alphaSessionId],
      requested_by: "different-actor-is-ignored-on-replay",
    }, { "idempotency-key": "bulk-archive-regression" });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.archived_count, 2);
    assert.equal(getSession(alphaSessionId)?.archived_at, alphaArchivedAt);
    assert.equal(getSession(alphaSessionId)?.archived_by, "bulk-tester");

    const conflict = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: [alphaSessionId],
    }, { "idempotency-key": "bulk-archive-regression" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "idempotency_key_conflict");

    const missingOnly = await postJson(`${server.baseUrl}/api/sessions/bulk-archive`, {
      session_ids: ["another-missing-session"],
    }, { "idempotency-key": "bulk-archive-missing-only" });
    assert.equal(missingOnly.status, 200);
    assert.equal(missingOnly.body.archived_count, 0);
    assert.equal(missingOnly.body.failed_count, 1);

    const active = await getJson(`${server.baseUrl}/api/sessions?projection=task_tree`);
    assert.equal(active.status, 200);
    assert.ok(!active.body.items.some((item: { session_id: string }) => item.session_id === alphaSessionId));
    assert.ok(!active.body.items.some((item: { session_id: string }) => item.session_id === betaSessionId));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
    });
  }
});

test("mission detail returns mission-first top-level payload with session rail intact", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare today's account follow-up",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const detail = await getJson(`${server.baseUrl}/api/missions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.mission.mission_id, sessionId);
    assert.equal(detail.body.session.session_id, sessionId);
    assert.equal(detail.body.mission_snapshot.missionTitle, "Prepare today's account follow-up");
    assert.equal(detail.body.workspace_contract_version, 1);
    assert.equal(detail.body.mission_snapshot.workspace_contract_version, 1);
    assert.equal(detail.body.mission_spec.objective, "Prepare today's account follow-up");
    assert.equal(detail.body.mission.mission_view.title, "Prepare today's account follow-up");
    assert.equal(detail.body.mission_view.title, "Prepare today's account follow-up");
    assert.equal(detail.body.mission_view.summary, detail.body.mission_snapshot.missionSummary);
    assert.equal(detail.body.mission_view.routeLabel, "Unrouted");
    assert.ok(Array.isArray(detail.body.messages));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
    });
  }
});

test("mission materializer status, verify, and rebuild endpoints preserve projection consistency", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Materialize this mission from durable events",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const status = await getJson(`${server.baseUrl}/api/missions/${sessionId}/materializer`);
    assert.equal(status.status, 200);
    assert.equal(status.body.session_id, sessionId);
    assert.equal(status.body.materializer_version, 1);
    assert.ok(status.body.event_count >= 4);
    assert.equal(status.body.last_sequence, status.body.event_count);
    assert.match(status.body.source_digest, /^sha256:[a-f0-9]{64}$/);
    assert.match(status.body.projection_digest, /^sha256:[a-f0-9]{64}$/);

    const verification = await postJson(
      `${server.baseUrl}/api/missions/${sessionId}/materializer/verify`,
      {},
    );
    assert.equal(verification.status, 200);
    assert.equal(verification.body.status, "consistent");
    assert.deepEqual(verification.body.differing_sections, []);
    assert.equal(
      verification.body.direct_projection_digest,
      verification.body.materialized_projection_digest,
    );

    const rebuild = await postJson(
      `${server.baseUrl}/api/missions/${sessionId}/materializer/rebuild`,
      {},
    );
    assert.equal(rebuild.status, 200);
    assert.equal(rebuild.body.rebuilt, true);
    assert.equal(rebuild.body.materializer_version, 1);
    assert.equal(rebuild.body.session_id, sessionId);
    assert.equal(rebuild.body.projection_digest, status.body.projection_digest);
    assert.equal(rebuild.body.checkpoint_sequence, rebuild.body.last_sequence);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
    });
  }
});

test("session detail and runtime summary expose desktop workspace projections", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  seedAgentProfile({
    profile_id: "hosted-backend",
    name: "Hosted Backend",
    description: "Hosted Native backend agent",
    default_skills: ["coding-agent"],
    metadata: {
      provider_harness: {
        provider: "anthropic",
        model: "claude-opus",
        runtime_mode: "native-agent",
      },
    },
  });
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare today's account follow-up",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.workspace_state);
    assert.ok(Array.isArray(detail.body.next_actions));
    assert.equal(detail.body.workspace_contract_version, 1);
    assert.ok(detail.body.mission_snapshot);
    assert.equal(detail.body.mission_snapshot.workspace_contract_version, 1);

    const runtime = await getJson(`${server.baseUrl}/api/runtime/summary`);
    assert.equal(runtime.status, 200);
    assert.equal(runtime.body.execution_runtime.adapter_kind, "stub");
    assert.ok(runtime.body.execution_runtime.registered_adapter_kinds.includes("local"));
    assert.deepEqual(runtime.body.execution_runtime.registered_adapter_kinds, ["local"]);
    assert.ok(runtime.body.registry.agent_definition_count >= 1);
    assert.ok(runtime.body.registry.active_agent_definition_count >= 1);
    assert.equal(runtime.body.planner.fallback_provider_id, "rule_based_v1");
    assert.ok(typeof runtime.body.registry.template_count === "number");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      agentProfileId: "hosted-backend",
      sessionId,
    });
  }
});

test("session detail can target a linked run for workspace drilldown", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let olderRunId = "";
  let newerRunId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Open a specific linked run from dashboard drilldown",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const olderRun = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Older run for drilldown" },
      template_id: "mobile-test-template",
    });
    assert.equal(olderRun.status, 201);
    olderRunId = olderRun.body.run_id;

    const newerRun = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Newer run for drilldown" },
      template_id: "mobile-test-template",
    });
    assert.equal(newerRun.status, 201);
    newerRunId = newerRun.body.run_id;

    const olderRunRecord = getRun(olderRunId);
    const newerRunRecord = getRun(newerRunId);
    assert.ok(olderRunRecord);
    assert.ok(newerRunRecord);

    olderRunRecord.status = "waiting_human";
    olderRunRecord.current_summary = "Older run needs approval";
    olderRunRecord.waiting_reason = "Older run blocked for review";
    olderRunRecord.updated_at = "2026-07-07T10:01:00.000Z";
    saveRun(olderRunRecord);
    saveArtifact({
      artifact_id: "artifact-session-run-selector-001",
      run_id: olderRunId,
      node_run_id: null,
      type: "report",
      name: "older-run-report.md",
      storage_uri: "workspace://reports/older-run-report.md",
      mime_type: "text/markdown",
      size_bytes: 48,
      created_at: "2026-07-07T10:01:30.000Z",
    });

    newerRunRecord.status = "running";
    newerRunRecord.current_summary = "Newer run still active";
    newerRunRecord.updated_at = "2026-07-07T10:02:00.000Z";
    saveRun(newerRunRecord);

    saveApproval({
      approval_id: "apr_session_run_selector_001",
      run_id: olderRunId,
      node_run_id: "node-session-run-selector-001",
      kind: "review",
      status: "pending",
      summary: "Review the older run",
      requested_at: "2026-07-07T10:03:00.000Z",
      resolved_at: null,
    });

    const defaultDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(defaultDetail.status, 200);
    assert.equal(defaultDetail.body.latest_run.run_id, newerRunId);
    assert.equal(defaultDetail.body.selected_run_id, newerRunId);
    assert.equal(defaultDetail.body.pending_approvals.length, 0);
    assert.equal(defaultDetail.body.session.status, "running");
    assert.equal(defaultDetail.body.mission.status, "running");
    assert.equal(defaultDetail.body.mission_view.statusLabel, "Running");
    assert.deepEqual(defaultDetail.body.artifacts, []);

    const targetedDetail = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}?run_id=${encodeURIComponent(olderRunId)}`,
    );
    assert.equal(targetedDetail.status, 200);
    assert.equal(targetedDetail.body.latest_run.run_id, olderRunId);
    assert.equal(targetedDetail.body.selected_run_id, olderRunId);
    assert.equal(targetedDetail.body.pending_approvals[0].approval_id, "apr_session_run_selector_001");
    assert.equal(targetedDetail.body.mission_view.statusLabel, "Running");
    assert.equal(targetedDetail.body.artifacts.length, 1);
    assert.equal(targetedDetail.body.artifacts[0].name, "older-run-report.md");

    const missionList = await getJson(`${server.baseUrl}/api/missions?q=${encodeURIComponent("Open a specific linked run")}`);
    assert.equal(missionList.status, 200);
    assert.equal(missionList.body.items[0].status, defaultDetail.body.session.status);
    assert.equal(missionList.body.items[0].mission_view.statusLabel, defaultDetail.body.mission_view.statusLabel);

    const unrelatedRun = await getJson(`${server.baseUrl}/api/runs/${newerRunId}`);
    assert.equal(unrelatedRun.status, 200);

    const missingLinkedRun = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}?run_id=${encodeURIComponent("run_missing_link")}`,
    );
    assert.equal(missingLinkedRun.status, 404);
    assert.equal(missingLinkedRun.body.code, "run_not_found");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      runId: olderRunId,
    });
    cleanupTestArtifacts({
      runId: newerRunId,
    });
  }
});

test("session stream can target a linked run for workspace drilldown", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let sessionId = "";
  let olderRunId = "";
  let newerRunId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Stream a specific linked run from workspace drilldown",
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    const olderRun = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Older streamed run" },
      template_id: "mobile-test-template",
    });
    assert.equal(olderRun.status, 201);
    olderRunId = olderRun.body.run_id;

    const newerRun = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Newer streamed run" },
      template_id: "mobile-test-template",
    });
    assert.equal(newerRun.status, 201);
    newerRunId = newerRun.body.run_id;

    const olderRunRecord = getRun(olderRunId);
    const newerRunRecord = getRun(newerRunId);
    assert.ok(olderRunRecord);
    assert.ok(newerRunRecord);

    olderRunRecord.status = "failed";
    olderRunRecord.current_summary = "Older streamed run failed";
    olderRunRecord.updated_at = "2026-07-07T10:11:00.000Z";
    olderRunRecord.finished_at = "2026-07-07T10:11:00.000Z";
    saveRun(olderRunRecord);

    newerRunRecord.status = "running";
    newerRunRecord.current_summary = "Newer streamed run active";
    newerRunRecord.updated_at = "2026-07-07T10:12:00.000Z";
    saveRun(newerRunRecord);

    const streamResponse = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/stream?run_id=${encodeURIComponent(olderRunId)}`,
    );
    assert.equal(streamResponse.status, 200);
    assert.match(streamResponse.headers.get("content-type") || "", /text\/event-stream/);
    assert.ok(streamResponse.body);
    const reader = streamResponse.body.getReader();
    let text = "";
    for (let index = 0; index < 12; index += 1) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      text += new TextDecoder().decode(chunk.value || new Uint8Array());
      if (text.includes(`"selected_run_id":"${olderRunId}"`)) {
        break;
      }
    }
    await reader.cancel();
    assert.match(text, new RegExp(`"selected_run_id":"${olderRunId}"`));
    assert.match(text, new RegExp(`"run_id":"${olderRunId}"`));
    assert.ok(!text.includes(`"selected_run_id":"${newerRunId}"`));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      sessionId,
      runId: olderRunId,
    });
    cleanupTestArtifacts({
      runId: newerRunId,
    });
  }
});

test("Session workspace projection coalesces active bursts and caches legacy terminal Sessions", async () => {
  resetTestRoot();
  configureEnv();
  const activeSession = createSession({
    title: "Active projection burst",
    initial_message: "Keep this Session active while concurrent surfaces hydrate.",
  });
  const legacyTerminalSession = createSession({
    title: "Legacy terminal projection",
    initial_message: "This Session predates DAG aggregation metadata.",
  });
  legacyTerminalSession.status = "completed";
  delete (legacyTerminalSession.metadata as Record<string, unknown>).latest_agent_dag_aggregation_status;
  saveSession(legacyTerminalSession);

  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  try {
    const firstActive = await fetch(
      `${server.baseUrl}/api/sessions/${activeSession.session_id}?include=summary`,
    );
    assert.equal(firstActive.status, 200);
    assert.equal(firstActive.headers.get("x-my-mate-session-projection-cache"), "stored");
    await firstActive.arrayBuffer();

    const coalescedActive = await fetch(
      `${server.baseUrl}/api/sessions/${activeSession.session_id}?include=summary`,
    );
    assert.equal(coalescedActive.status, 200);
    assert.equal(coalescedActive.headers.get("x-my-mate-session-projection-cache"), "hit");
    await coalescedActive.arrayBuffer();

    const firstLegacyTerminal = await fetch(
      `${server.baseUrl}/api/sessions/${legacyTerminalSession.session_id}?include=summary`,
    );
    assert.equal(firstLegacyTerminal.status, 200);
    assert.equal(firstLegacyTerminal.headers.get("x-my-mate-session-projection-cache"), "stored");
    await firstLegacyTerminal.arrayBuffer();

    const cachedLegacyTerminal = await fetch(
      `${server.baseUrl}/api/sessions/${legacyTerminalSession.session_id}?include=summary`,
    );
    assert.equal(cachedLegacyTerminal.status, 200);
    assert.equal(cachedLegacyTerminal.headers.get("x-my-mate-session-projection-cache"), "hit");
    await cachedLegacyTerminal.arrayBuffer();
  } finally {
    await server.close();
  }
});

test("Session stream backstop refreshes active work but stays idle for terminal Sessions", async () => {
  resetTestRoot();
  configureEnv();
  const activeSession = createSession({ title: "Active stream backstop" });
  const terminalSession = createSession({ title: "Terminal stream without aggregation metadata" });
  terminalSession.status = "completed";
  saveSession(terminalSession);
  const projectionBuilds = new Map<string, number>();

  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    sessionWorkspaceProjectionTuning: {
      activeCacheTtlMs: 1,
      quiescentCacheTtlMs: 1,
      streamBackstopIntervalMs: 30,
      streamPollIntervalMs: 5,
      streamBackstopJitterMs: 0,
    },
    onSessionWorkspaceProjectionBuild: ({ sessionId }) => {
      projectionBuilds.set(sessionId, (projectionBuilds.get(sessionId) || 0) + 1);
    },
  });
  const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  try {
    for (const sessionId of [activeSession.session_id, terminalSession.session_id]) {
      const stream = await fetch(`${server.baseUrl}/api/sessions/${sessionId}/stream`);
      assert.equal(stream.status, 200);
      assert.ok(stream.body);
      const reader = stream.body.getReader();
      readers.push(reader);
      const initial = await reader.read();
      assert.match(new TextDecoder().decode(initial.value || new Uint8Array()), /event: snapshot/);
    }

    const activeBuildsAfterOpen = projectionBuilds.get(activeSession.session_id) || 0;
    assert.ok(activeBuildsAfterOpen >= 1);
    assert.equal(projectionBuilds.get(terminalSession.session_id), 1);

    // Wait for the active stream's first periodic safety-net build without a
    // narrow wall-clock assertion. The terminal stream must remain at its one
    // initial snapshot throughout the same interval.
    const deadline = Date.now() + 2_000;
    while (
      (projectionBuilds.get(activeSession.session_id) || 0) <= activeBuildsAfterOpen &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok((projectionBuilds.get(activeSession.session_id) || 0) > activeBuildsAfterOpen);
    assert.equal(projectionBuilds.get(terminalSession.session_id), 1);
  } finally {
    await Promise.all(readers.map((reader) => reader.cancel().catch(() => undefined)));
    await server.close();
  }
});

test("approve resumes waiting node and forwards retry action to adapter", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_gate",
          name: "Approval Gate",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: "human_review",
          human_input_schema: null,
        },
      ],
    }),
  );
  const adapter = {
    ...createStubExecutionAdapter(),
    kind: "local",
  };
  const server = await startTestServer({ executionAdapter: adapter });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Approve waiting node",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const gateReport = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 40,
          message: "Need manager approval",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(gateReport.status, 202, JSON.stringify(gateReport.body));

    const approval = listApprovals("pending")[0];
    assert.ok(approval);

    const approve = await postJson(
      `${server.baseUrl}/api/approvals/${approval.approval_id}/approve`,
      {
        comment: "Proceed",
      },
    );
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    assert.equal(approve.body.status, "approved");

    const run = getRun(runId);
    assert.equal(run?.status, "running");

    const refreshedPlan = getRunPlan(runId);
    assert.equal(refreshedPlan?.compiled_nodes[0]?.status, "ready");

    const nodeRuns = listNodeRuns(runId);
    assert.equal(nodeRuns[0]?.status, "ready");
    assert.equal(nodeRuns[0]?.progress.message, "Approval granted; ready for dispatch");

    assert.deepEqual(adapter.nodeActions, [
      { runId, nodeRunId, action: "retry" },
    ]);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("reject marks run failed and persists approval event", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_gate",
          name: "Approval Gate",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: "human_review",
          human_input_schema: null,
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Reject waiting node",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 30,
          message: "Need reviewer decision",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );

    const approval = listApprovals("pending")[0];
    assert.ok(approval);

    const reject = await postJson(
      `${server.baseUrl}/api/approvals/${approval.approval_id}/reject`,
      {
        comment: "Risk too high",
      },
    );
    assert.equal(reject.status, 200);
    assert.equal(reject.body.status, "rejected");

    const run = getRun(runId);
    assert.equal(run?.status, "failed");
    assert.equal(run?.blocked_reason, "Approval rejected");

    const events = listRunEvents(runId);
    assert.ok(events.some((event) => event.type === "approval.rejected"));
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("submit human input re-queues node and stores payload in compiled node input", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_input",
          name: "Human Input Gate",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: {
            type: "object",
            properties: {
              answer: { type: "string" },
            },
            required: ["answer"],
          },
        },
      ],
    }),
  );
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Submit human input",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 65,
          message: "Need a human answer",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );

    const inputRequest = listHumanInputs("pending")[0];
    assert.ok(inputRequest);

    const submit = await postJson(
      `${server.baseUrl}/api/human-inputs/${inputRequest.input_request_id}/submit`,
      {
        payload: {
          answer: "Option B",
        },
      },
    );
    assert.equal(submit.status, 200);
    assert.equal(submit.body.status, "submitted");

    const run = getRun(runId);
    assert.equal(run?.status, "running");

    const refreshedPlan = getRunPlan(runId);
    assert.deepEqual(
      refreshedPlan?.compiled_nodes[0]?.input_payload.run_inputs,
      {
        goal: "Verify control-plane behavior",
        human_input_submission: {
          answer: "Option B",
        },
      },
    );
    assert.equal(refreshedPlan?.compiled_nodes[0]?.status, "ready");

    assert.deepEqual(adapter.nodeActions, [
      { runId, nodeRunId, action: "retry" },
    ]);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("mobile inbox returns human input schema for schema-driven form rendering", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_input",
          name: "Structured Input Gate",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: {
            type: "object",
            properties: {
              answer: { type: "string", title: "Answer" },
              priority: { type: "string", enum: ["low", "medium", "high"] },
            },
            required: ["answer"],
          },
        },
      ],
    }),
  );
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
  });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Inbox schema run",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "waiting_human",
        progress: {
          percent: 50,
          message: "Need structured input",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );

    const inbox = await getJson(`${server.baseUrl}/api/mobile/inbox`);
    assert.equal(inbox.status, 200);
    const item = inbox.body.items.find(
      (entry: { run_id: string; kind: string }) =>
        entry.run_id === runId && entry.kind === "human_input",
    );
    assert.ok(item);
    assert.equal(item.input_schema.required[0], "answer");
    assert.equal(item.input_schema.properties.priority.enum[2], "high");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("end nodes complete in scheduler without dispatching to execution adapter", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_ENABLE_LOCAL_EXECUTION: "false",
    MY_MATE_EXECUTION_ADAPTER: "local",
  });
  const adapter = createStubExecutionAdapter();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "end-node-template",
      nodes: [
        {
          id: "node_backend",
          name: "Backend Task",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_end",
          name: "End",
          type: "end",
          agent_profile: null,
          allowed_skills: [],
          config: {},
          retry_policy: {
            max_attempts: 0,
            backoff_seconds: 0,
          },
          timeout_seconds: 60,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [{ from: "node_backend", to: "node_end", condition: null, label: null }],
    }),
  );
  const server = await startTestServer({
    executionAdapter: adapter,
  });
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Verify end node scheduler behavior",
      template_id: "end-node-template",
      inputs: {
        goal: "Verify end node scheduler behavior",
      },
      validation_mode: "warn",
    });
    assert.equal(created.status, 201);
    runId = created.body.run_id;

    const plan = getRunPlan(runId);
    const backendNodeRunId = plan?.compiled_nodes.find((item) => item.node_id === "node_backend")?.node_run_id;
    assert.ok(backendNodeRunId);

    const callback = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: backendNodeRunId,
        status: "completed",
        progress: {
          percent: 100,
          message: "Backend task finished",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(callback.status, 202);

    const refreshedRun = getRun(runId);
    assert.equal(refreshedRun?.status, "completed");
    assert.equal(refreshedRun?.current_summary, "Run completed");

    const refreshedPlan = getRunPlan(runId);
    const endNode = refreshedPlan?.compiled_nodes.find((item) => item.node_id === "node_end");
    assert.equal(endNode?.status, "completed");
    assert.equal(adapter.dispatchEnvelopes.length, 0);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "end-node-template",
      runId,
    });
  }
});

test("explicit runtime dispatcher owns new run dispatch even with a local compatibility adapter", async () => {
  resetTestRoot();
  configureEnv();
  const template = buildPublishedTemplate();
  (template.nodes[0]!.config as Record<string, unknown>).worker_target_kind =
    "docker-worker";
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    agent_runtime: "codex",
    runtime_agent_ref: "codex:test",
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
  });
  seedTemplate(template);
  const jobs: RuntimeWorkerJob[] = [];
  const dispatcher: RuntimeDispatcher = {
    kind: "test-docker-worker",
    getRuntimeStatus() {
      return {
        node_provisioner_kind: "docker",
        node_provisioner_status: "ready",
        worker_hub_kind: "test-worker-hub",
        connected_workers: 0,
        busy_workers: 0,
        stale_workers: 0,
        worker_capacity_limit: 4,
        worker_capacity_active: 1,
        worker_queue_depth: 2,
        worker_queue_limit: 100,
        worker_queue_timeout_ms: 120000,
        worker_cleanup_pending: 1,
        worker_cleanup_failed: 0,
        worker_reconciliation_at: "2026-07-10T00:00:00.000Z",
        worker_reconciliation_status: "healthy",
        worker_reconciliation_discovered: 2,
        worker_reconciliation_orphans: 1,
        worker_reconciliation_removed: 2,
        worker_reconciliation_failures: 0,
      };
    },
    enqueueRun() {},
    notifyRunAction() {},
    notifyNodeAction() {},
    async dispatchJob(job) {
      jobs.push(job);
      return {
        status: "accepted",
        dispatch_id: `dispatch-${job.job_id}`,
        job,
        target_kind: "docker-worker",
        worker_id: "worker-test",
        lease_id: "lease-test",
        accepted_at: "2026-07-10T00:00:00.000Z",
        worker_events: [],
        compatibility: {
          adapter_kind: "local",
          raw_ref: {
            dispatch_id: `dispatch-${job.job_id}`,
            provider_refs: {},
          },
        },
      };
    },
    async handleWorkerEvent() {},
    async handleReport() {},
  };
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    dispatcher,
  });
  let runId = "";

  try {
    const runtime = await getJson(`${server.baseUrl}/api/runtime/summary`);
    assert.equal(runtime.status, 200);
    assert.equal(runtime.body.execution_runtime.runtime_health.status, "ok");
    assert.equal(
      runtime.body.execution_runtime.runtime_health.detail,
      "Docker worker runtime is active.",
    );
    assert.deepEqual(runtime.body.execution_runtime.node_provisioner.capacity, {
      max_concurrent_workers: 4,
      active_workers: 1,
      queue_depth: 2,
      queue_limit: 100,
      queue_timeout_ms: 120000,
    });
    assert.deepEqual(runtime.body.execution_runtime.node_provisioner.recovery, {
      cleanup_pending: 1,
      cleanup_failed: 0,
      last_reconciliation_at: "2026-07-10T00:00:00.000Z",
      last_reconciliation_status: "healthy",
      discovered_containers: 2,
      orphan_containers: 1,
      removed_containers: 2,
      cleanup_failures: 0,
    });

    const created = await createRunForTest(server.baseUrl, {
      intent: "Dispatch through the configured runtime worker",
    });
    assert.equal(created.status, 201);
    runId = created.body.run_id;

    const deadline = Date.now() + 1000;
    while (jobs.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.run_id, runId);
    assert.equal(jobs[0]?.provision.target_kind, "docker-worker");
    const plan = getRunPlan(runId);
    assert.equal(plan?.compiled_nodes[0]?.execution_ref.target_kind, "docker-worker");
    assert.equal(plan?.compiled_nodes[0]?.execution_ref.worker_id, "worker-test");
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
      agentProfileId: "backend",
      skillId: "coding-agent",
    });
  }
});

test("pause resume and cancel run mutate state and notify adapter", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Run actions",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;

    const running = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "running",
        progress: {
          percent: 20,
          message: "Node is running",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(running.status, 202);

    const pause = await postJson(`${server.baseUrl}/api/runs/${runId}/actions/pause`, {});
    assert.equal(pause.status, 200);
    assert.equal(pause.body.status, "paused");
    assert.equal(getRun(runId)?.status, "paused");

    const resume = await postJson(`${server.baseUrl}/api/runs/${runId}/actions/resume`, {});
    assert.equal(resume.status, 200);
    assert.equal(resume.body.status, "running");
    assert.equal(getRun(runId)?.status, "running");

    const cancel = await postJson(`${server.baseUrl}/api/runs/${runId}/actions/cancel`, {});
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.status, "cancelled");
    assert.equal(getRun(runId)?.status, "cancelled");

    assert.deepEqual(adapter.runActions, [
      { runId, action: "pause" },
      { runId, action: "resume" },
      { runId, action: "cancel" },
    ]);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("retry failed node and skip pending downstream node", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate(
    buildPublishedTemplate({
      nodes: [
        {
          id: "node_a",
          name: "Node A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Node B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: {
              expected_artifacts: ["agent-report"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [
        {
          from: "node_a",
          to: "node_b",
          condition: null,
          label: null,
        },
      ],
    }),
  );
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let runId = "";

  try {
    const createRun = await createRunForTest(server.baseUrl, {
      intent: "Node actions",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    const initialPlan = getRunPlan(runId);
    assert.ok(initialPlan);
    const firstNodeRunId = initialPlan!.compiled_nodes.find((node) => node.node_id === "node_a")!.node_run_id;
    const secondNodeRunId = initialPlan!.compiled_nodes.find((node) => node.node_id === "node_b")!.node_run_id;

    const failedReport = await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: firstNodeRunId,
        status: "failed",
        progress: {
          percent: 100,
          message: "Node A failed",
        },
        error: {
          code: "FAILED",
          message: "Node A failed",
        },
      },
      {
        authorization: "Bearer test-callback-token",
      },
    );
    assert.equal(failedReport.status, 202, JSON.stringify(failedReport.body));

    const retry = await postJson(
      `${server.baseUrl}/api/runs/${runId}/nodes/${firstNodeRunId}/actions/retry`,
      {},
    );
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.status, "ready");

    let refreshedPlan = getRunPlan(runId);
    assert.equal(
      refreshedPlan?.compiled_nodes.find((node) => node.node_run_id === firstNodeRunId)?.status,
      "ready",
    );

    const skip = await postJson(
      `${server.baseUrl}/api/runs/${runId}/nodes/${secondNodeRunId}/actions/skip`,
      {},
    );
    assert.equal(skip.status, 200);
    assert.equal(skip.body.status, "skipped");

    refreshedPlan = getRunPlan(runId);
    assert.equal(
      refreshedPlan?.compiled_nodes.find((node) => node.node_run_id === secondNodeRunId)?.status,
      "skipped",
    );

    assert.deepEqual(adapter.nodeActions, [
      { runId, nodeRunId: firstNodeRunId, action: "retry" },
      { runId, nodeRunId: secondNodeRunId, action: "skip" },
    ]);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
      runId,
    });
  }
});

test("dispatch sweep proxies adapter maintenance result", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const adapter = createStubExecutionAdapter({
    maintenanceResult: {
      action: "dispatch_sweep",
      adapter_kind: "local",
      supported: true,
      message: "Maintenance completed",
      summary: {
        scanned: 3,
        normalized: 1,
        resumed: 1,
        aligned: 0,
        finalized: 1,
      },
    },
  });
  const server = await startTestServer({ executionAdapter: adapter });

  try {
    const response = await postJson(
      `${server.baseUrl}/api/internal/ops/execution/dispatch-sweep`,
      {},
      { authorization: "Bearer test-callback-token" },
    );
    assert.equal(response.status, 202);
    assert.equal(response.body.adapter_kind, "local");
    assert.equal(response.body.summary.scanned, 3);
    assert.deepEqual(adapter.maintenanceActions, ["dispatch_sweep"]);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "mobile-test-template",
    });
  }
});

async function setupSessionWithRunningPatch(serverBaseUrl: string): Promise<{
  sessionId: string;
  runId: string;
  patchId: string;
}> {
  const created = await postJson(`${serverBaseUrl}/api/sessions`, {
    initial_message: "Prepare a runtime steering demo",
  });
  const sessionId = created.body.session.session_id;

  const runCreated = await postJson(`${serverBaseUrl}/api/sessions/${sessionId}/runs`, {
    validation_mode: "warn",
    inputs: { goal: "Prepare a runtime steering demo" },
    template_id: "mobile-test-template",
  });
  const runId = runCreated.body.run_id;

  // Push the run into 'running' via a callback report so the pause patch
  // can validly transition it. Stub adapter's enqueueRun is a no-op, so
  // without this the run sits in 'queued' and pause would 409.
  const plan = getRunPlan(runId);
  const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;
  if (!nodeRunId) {
    throw new Error("node_run_id not found");
  }
  await postJson(
    `${serverBaseUrl}/api/internal/runtime/reports`,
    {
      run_id: runId,
      node_run_id: nodeRunId,
      status: "running",
      progress: { percent: 20, message: "Running" },
    },
    { authorization: "Bearer test-callback-token" },
  );

  const intervention = await postJson(`${serverBaseUrl}/api/sessions/${sessionId}/interventions`, {
    content: "Pause before final delivery",
    target_run_id: runId,
  });
  const patchCard = intervention.body.messages.find(
    (message: { kind: string }) => message.kind === "dag_patch_card",
  );
  const patchId = patchCard?.content?.patch_id;
  if (!patchId) {
    throw new Error("patch_id not found in intervention response");
  }
  return { sessionId, runId, patchId };
}

test("confirm patch pauses run and marks patch applied", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let sessionId = "";
  let runId = "";

  try {
    const setup = await setupSessionWithRunningPatch(server.baseUrl);
    sessionId = setup.sessionId;
    runId = setup.runId;
    const patchId = setup.patchId;

    // Confirm the patch.
    const confirmResponse = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchId}/confirm`,
      {},
    );
    assert.equal(confirmResponse.status, 200);
    assert.equal(confirmResponse.body.patch.status, "applied");
    assert.equal(confirmResponse.body.operation_outcomes[0].applied, true);
    assert.equal(confirmResponse.body.operation_outcomes[0].op, "pause_for_replan");
    assert.equal(confirmResponse.body.patch.operation_outcomes[0].op, "pause_for_replan");
    assert.equal(confirmResponse.body.patch.operation_outcomes[0].details.next_run_status, "paused");
    assert.ok(confirmResponse.body.patch.applied_at);
    assert.ok(confirmResponse.body.patch.resumed_topology);

    const messageList = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`);
    const appliedPatchCard = messageList.body.items.find(
      (message: { kind: string; content: { patch_id?: string } }) =>
        message.kind === "dag_patch_card" && message.content.patch_id === patchId,
    );
    assert.ok(appliedPatchCard);
    assert.equal(appliedPatchCard.content.operation_outcomes[0].op, "pause_for_replan");
    assert.equal(appliedPatchCard.content.operation_outcomes[0].applied, true);

    // Run should now be paused.
    const runDetail = await getJson(`${server.baseUrl}/api/runs/${runId}`);
    assert.equal(runDetail.body.status, "paused");

    // Adapter should have received the pause notification.
    assert.ok(
      adapter.runActions.some(
        (entry) => entry.runId === runId && entry.action === "pause",
      ),
    );

    // Re-confirming the same patch returns 409.
    const reConfirm = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchId}/confirm`,
      {},
    );
    assert.equal(reConfirm.status, 409);
    assert.equal(reConfirm.body.code, "patch_already_resolved");
  } finally {
    if (sessionId && runId) {
      cleanupTestArtifacts({
        templateId: "mobile-test-template",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("reject patch transitions to rejected without changing run state", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let sessionId = "";
  let runId = "";

  try {
    const setup = await setupSessionWithRunningPatch(server.baseUrl);
    sessionId = setup.sessionId;
    runId = setup.runId;
    const patchId = setup.patchId;

    const rejectResponse = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchId}/reject`,
      { reason: "Wait for next pass." },
    );
    assert.equal(rejectResponse.status, 200);
    assert.equal(rejectResponse.body.patch.status, "rejected");
    assert.equal(rejectResponse.body.patch.reason, "Wait for next pass.");

    // Run state must not have changed.
    const runDetail = await getJson(`${server.baseUrl}/api/runs/${runId}`);
    assert.notEqual(runDetail.body.status, "paused");

    // No pause action should have been forwarded to the adapter.
    assert.equal(
      adapter.runActions.filter((entry) => entry.action === "pause").length,
      0,
    );

    // Re-rejecting returns 409.
    const reReject = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchId}/reject`,
      {},
    );
    assert.equal(reReject.status, 409);
  } finally {
    if (sessionId && runId) {
      cleanupTestArtifacts({
        templateId: "mobile-test-template",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("confirming add_node patch inserts a runtime step and keeps the run resumable", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Add an extra benchmarking step",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Add an extra benchmarking step" },
      template_id: "mobile-test-template",
    });
    runId = runCreated.body.run_id;

    const intervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Add a benchmark step before final delivery",
      target_run_id: runId,
    });
    const patchCard = intervention.body.messages.find(
      (message: { kind: string }) => message.kind === "dag_patch_card",
    );
    assert.equal(patchCard.content.apply_supported, true);
    assert.equal(
      patchCard.content.operations.find((operation: { op: string }) => operation.op === "add_node")?.value
        ?.requested_step,
      "benchmark step",
    );
    assert.ok(
      patchCard.content.operations.some((operation: { op: string }) => operation.op === "add_node"),
    );
    assert.ok(
      patchCard.content.operations.some((operation: { op: string }) => operation.op === "resume_with_patch"),
    );
    assert.ok(patchCard.content.graph_preview);
    assert.ok(patchCard.content.graph_preview.summary_lines.length >= 2);
    assert.equal(patchCard.content.graph_preview.node_delta, 1);
    assert.equal(patchCard.content.graph_preview.actual_topology, null);
    const patchId = patchCard.content.patch_id;

    const confirmResponse = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchId}/confirm`,
      {},
    );
    assert.equal(confirmResponse.status, 200);
    assert.equal(confirmResponse.body.patch.status, "applied");
    assert.ok(
      confirmResponse.body.operation_outcomes.some(
        (outcome: { op: string; applied: boolean }) =>
          outcome.op === "add_node" && outcome.applied === true,
      ),
    );
    assert.ok(
      confirmResponse.body.operation_outcomes.some(
        (outcome: { op: string; applied: boolean }) =>
          outcome.op === "resume_with_patch" && outcome.applied === true,
      ),
    );
    const addNodeOutcome = confirmResponse.body.patch.operation_outcomes.find(
      (outcome: { op: string }) => outcome.op === "add_node",
    );
    assert.ok(addNodeOutcome);
    assert.match(addNodeOutcome.node_name, /benchmark step/i);
    assert.equal(addNodeOutcome.details.inserted_node_run_id, addNodeOutcome.node_run_id);
    assert.ok(confirmResponse.body.patch.resumed_topology.node_count >= 2);
    assert.ok(confirmResponse.body.patch.graph_preview);
    assert.ok(confirmResponse.body.patch.graph_preview.actual_topology);
    assert.equal(
      confirmResponse.body.patch.graph_preview.actual_topology.node_count,
      confirmResponse.body.patch.resumed_topology.node_count,
    );
    assert.deepEqual(
      confirmResponse.body.patch.metadata.graph_preview,
      confirmResponse.body.patch.graph_preview,
    );
    assert.deepEqual(
      confirmResponse.body.patch.metadata.operation_outcomes,
      confirmResponse.body.patch.operation_outcomes,
    );

    const plan = getRunPlan(runId);
    assert.ok(plan);
    assert.ok(plan!.compiled_nodes.length >= 2);
    assert.ok(
      plan!.compiled_nodes.some((node) => /benchmark step/i.test(node.name)),
    );

    const runDetail = await getJson(`${server.baseUrl}/api/runs/${runId}`);
    assert.equal(runDetail.body.status, "running");
  } finally {
    if (sessionId && runId) {
      cleanupTestArtifacts({
        templateId: "mobile-test-template",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("scheduler respects max_parallel_nodes when dispatching ready nodes", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_ENABLE_LOCAL_EXECUTION: "false",
    MY_MATE_EXECUTION_ADAPTER: "local",
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "Coding helper",
    status: "active",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    description: "Backend agent",
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
    disallowed_skills: [],
    policy_tags: [],
    status: "active",
  });
  seedNativeTestAgent("backend");
  seedTemplate(
    buildPublishedTemplate({
      template_id: "parallel-cap-template-001",
      policy: {
        max_parallel_nodes: 1,
        default_timeout_seconds: 900,
        budget_policy: {},
        approval_policy: {},
      },
      nodes: [
        {
          id: "node_a",
          name: "Node A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Node B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [],
    }),
  );
  const adapter = {
    ...createStubExecutionAdapter(),
    kind: "local" as const,
  };
  const server = await startTestServer({ executionAdapter: adapter });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Parallel cap test",
      template_id: "parallel-cap-template-001",
      validation_mode: "strict",
      inputs: { goal: "Parallel cap test" },
    });
    assert.equal(createRun.status, 201, JSON.stringify(createRun.body));
    runId = createRun.body.run_id;

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const runningNodes = plan!.compiled_nodes.filter((node) => node.status === "running");
    const readyNodes = plan!.compiled_nodes.filter((node) => node.status === "ready");
    assert.ok(runningNodes.length <= 1);
    assert.equal(runningNodes.length + readyNodes.length, 2);
    assert.equal(plan!.policy_snapshot.max_parallel_nodes, 1);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "parallel-cap-template-001",
      agentProfileId: "backend",
      skillId: "coding-agent",
      runId,
    });
  }
});

test("runtime skip intervention targets a node mentioned in natural language", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_ENABLE_LOCAL_EXECUTION: "false",
    MY_MATE_EXECUTION_ADAPTER: "local",
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "Coding helper",
    status: "active",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    description: "Backend agent",
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
    disallowed_skills: [],
    policy_tags: [],
    status: "active",
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "skip-target-template-001",
      policy: {
        max_parallel_nodes: 1,
        default_timeout_seconds: 900,
        budget_policy: {},
        approval_policy: {},
      },
      nodes: [
        {
          id: "node_a",
          name: "Node A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Node B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [],
    }),
  );
  const adapter = {
    ...createStubExecutionAdapter(),
    kind: "local" as const,
  };
  const server = await startTestServer({ executionAdapter: adapter });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Skip a named node on the active run",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Skip a named node on the active run" },
      template_id: "skip-target-template-001",
    });
    assert.equal(runCreated.status, 201, JSON.stringify(runCreated.body));
    runId = runCreated.body.run_id;

    const currentNodeIntervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Skip the current node and continue",
      target_run_id: runId,
    });
    const currentNodePatchCard = currentNodeIntervention.body.messages.find(
      (message: { kind: string }) => message.kind === "dag_patch_card",
    );
    assert.ok(currentNodePatchCard);
    assert.equal(currentNodeIntervention.body.intervention.kind, "skip_request");
    assert.deepEqual(
      currentNodePatchCard.content.operations.map((operation: { op: string }) => operation.op),
      ["skip_node", "resume_with_patch"],
    );
    assert.equal(currentNodePatchCard.content.operations[0].node_id, "node_a");
    assert.equal(
      currentNodePatchCard.content.metadata.runtime_steering_parse.target_text,
      "current node",
    );

    const intervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Skip Node B",
      target_run_id: runId,
    });
    const patchCard = intervention.body.messages.find(
      (message: { kind: string }) => message.kind === "dag_patch_card",
    );
    assert.ok(patchCard);
    assert.equal(patchCard.content.operations[0].op, "skip_node");
    assert.equal(patchCard.content.operations[0].node_id, "node_b");
    assert.equal(patchCard.content.operations[0].node_name, "Node B");

    const confirmResponse = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchCard.content.patch_id}/confirm`,
      {},
    );
    assert.equal(confirmResponse.status, 200);
    assert.equal(confirmResponse.body.patch.status, "applied");
    assert.equal(confirmResponse.body.operation_outcomes[0].node_id, "node_b");

    const plan = getRunPlan(runId);
    assert.ok(plan);
    const nodeB = plan!.compiled_nodes.find((node) => node.node_id === "node_b");
    assert.equal(nodeB?.status, "skipped");
  } finally {
    if (sessionId || runId) {
      cleanupTestArtifacts({
        templateId: "skip-target-template-001",
        agentProfileId: "backend",
        skillId: "coding-agent",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("runtime resume intervention maps to resume_with_patch and resumes a paused run", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const adapter = createStubExecutionAdapter();
  const server = await startTestServer({ executionAdapter: adapter });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Resume a paused run",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Resume a paused run" },
      template_id: "mobile-test-template",
    });
    runId = runCreated.body.run_id;

    const plan = getRunPlan(runId);
    const nodeRunId = plan?.compiled_nodes[0]?.node_run_id;
    assert.ok(nodeRunId);
    await postJson(
      `${server.baseUrl}/api/internal/runtime/reports`,
      {
        run_id: runId,
        node_run_id: nodeRunId,
        status: "running",
        progress: { percent: 20, message: "Running" },
      },
      { authorization: "Bearer test-callback-token" },
    );

    const pauseResponse = await postJson(`${server.baseUrl}/api/runs/${runId}/actions/pause`, {});
    assert.equal(pauseResponse.status, 200);
    assert.equal(pauseResponse.body.status, "paused");

    const intervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Continue execution now",
      target_run_id: runId,
    });
    const patchCard = intervention.body.messages.find(
      (message: { kind: string }) => message.kind === "dag_patch_card",
    );
    assert.ok(patchCard);
    assert.equal(intervention.body.intervention.kind, "resume_request");
    assert.equal(patchCard.content.apply_supported, true);
    assert.equal(patchCard.content.operations[0].op, "resume_with_patch");

    const confirmResponse = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchCard.content.patch_id}/confirm`,
      {},
    );
    assert.equal(confirmResponse.status, 200);
    assert.equal(confirmResponse.body.patch.status, "applied");
    assert.equal(confirmResponse.body.operation_outcomes[0].op, "resume_with_patch");
    assert.equal(confirmResponse.body.operation_outcomes[0].applied, true);

    const runDetail = await getJson(`${server.baseUrl}/api/runs/${runId}`);
    assert.equal(runDetail.body.status, "running");
    assert.ok(adapter.runActions.some((entry) => entry.runId === runId && entry.action === "resume"));
  } finally {
    if (sessionId || runId) {
      cleanupTestArtifacts({
        templateId: "mobile-test-template",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("runtime change intervention preserves replacement intent for later replanning", async () => {
  resetTestRoot();
  configureEnv();
  seedTemplate();
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Capture replacement steering intent",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      validation_mode: "warn",
      inputs: { goal: "Capture replacement steering intent" },
      template_id: "mobile-test-template",
    });
    runId = runCreated.body.run_id;

    const intervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Replace Backend Task with QA pass",
      target_run_id: runId,
    });
    const patchCard = intervention.body.messages.find(
      (message: { kind: string }) => message.kind === "dag_patch_card",
    );
    assert.ok(patchCard);
    assert.equal(intervention.body.intervention.kind, "change_request");
    assert.equal(patchCard.content.operations[0].op, "pause_for_replan");
    assert.equal(patchCard.content.operations[0].node_id, "node_backend");
    assert.deepEqual(patchCard.content.operations[0].value, {
      requested_change: "Replace Backend Task with QA pass",
      replace_from: "Backend Task",
      replace_to: "QA pass",
    });
  } finally {
    if (sessionId || runId) {
      cleanupTestArtifacts({
        templateId: "mobile-test-template",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("confirming parallelism patch raises scheduler capacity and dispatches next ready node", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_ENABLE_LOCAL_EXECUTION: "false",
    MY_MATE_EXECUTION_ADAPTER: "local",
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "Coding helper",
    status: "active",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    description: "Backend agent",
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
    disallowed_skills: [],
    policy_tags: [],
    status: "active",
  });
  seedNativeTestAgent("backend");
  seedTemplate(
    buildPublishedTemplate({
      template_id: "parallel-patch-template-001",
      policy: {
        max_parallel_nodes: 1,
        default_timeout_seconds: 900,
        budget_policy: {},
        approval_policy: {},
      },
      nodes: [
        {
          id: "node_a",
          name: "Node A",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
        {
          id: "node_b",
          name: "Node B",
          type: "agent_task",
          agent_profile: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
      edges: [],
    }),
  );
  const adapter = {
    ...createStubExecutionAdapter(),
    kind: "local" as const,
  };
  const server = await startTestServer({ executionAdapter: adapter });
  let sessionId = "";
  let runId = "";

  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Increase parallelism on the active run",
    });
    sessionId = created.body.session.session_id;

    const runCreated = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Increase parallelism on the active run",
      validation_mode: "warn",
      inputs: { goal: "Increase parallelism on the active run" },
      template_id: "parallel-patch-template-001",
    });
    assert.equal(runCreated.status, 201, JSON.stringify(runCreated.body));
    runId = runCreated.body.run_id;

    const intervention = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/interventions`, {
      content: "Use three workers",
      target_run_id: runId,
    });
    const patchCard = intervention.body.messages.find(
      (message: { kind: string }) => message.kind === "dag_patch_card",
    );
    assert.ok(patchCard);
    assert.equal(patchCard.content.apply_supported, true);
    assert.equal(
      patchCard.content.operations.find((operation: { op: string }) => operation.op === "change_parallelism")?.value
        ?.requested_parallelism,
      3,
    );

    const patchId = patchCard.content.patch_id;
    const confirmResponse = await postJson(
      `${server.baseUrl}/api/sessions/${sessionId}/patches/${patchId}/confirm`,
      {},
    );
    assert.equal(confirmResponse.status, 200);
    assert.equal(confirmResponse.body.patch.status, "applied");
    assert.equal(confirmResponse.body.operation_outcomes[0].op, "change_parallelism");
    assert.equal(confirmResponse.body.operation_outcomes[0].applied, true);
    assert.equal(confirmResponse.body.patch.operation_outcomes[0].details.previous_parallelism, 1);
    assert.equal(confirmResponse.body.patch.operation_outcomes[0].details.next_parallelism, 3);
    assert.ok(
      confirmResponse.body.operation_outcomes.some(
        (outcome: { op: string; applied: boolean }) =>
          outcome.op === "resume_with_patch" && outcome.applied === true,
      ),
    );
    assert.equal(confirmResponse.body.patch.resumed_topology.max_parallel_nodes, 3);
    assert.equal(confirmResponse.body.patch.resumed_topology.running_node_run_ids.length, 2);

    const plan = getRunPlan(runId);
    assert.ok(plan);
    assert.equal(plan!.policy_snapshot.max_parallel_nodes, 3);
    assert.equal(
      plan!.compiled_nodes.filter((node) => node.status === "running").length,
      2,
    );
  } finally {
    if (sessionId || runId) {
      cleanupTestArtifacts({
        templateId: "parallel-patch-template-001",
        agentProfileId: "backend",
        skillId: "coding-agent",
        sessionId,
        runId,
      });
    }
    await server.close();
  }
});

test("local runtime worker dispatcher executes a local RuntimeWorkerJob end to end", async () => {
  resetTestRoot();
  configureEnv({
    MY_MATE_ENABLE_LOCAL_EXECUTION: "false",
    MY_MATE_EXECUTION_ADAPTER: "local",
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "Coding helper",
    status: "active",
  });
  seedAgentProfile({
    profile_id: "backend-local",
    name: "Backend Local",
    description: "Local runtime worker agent",
    runtime_agent_ref: "backend-local-runtime",
    agent_runtime: "local",
    harness_profile: null,
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
    disallowed_skills: [],
    policy_tags: [],
    status: "active",
  });
  seedTemplate(
    buildPublishedTemplate({
      template_id: "runtime-worker-local-template-001",
      nodes: [
        {
          id: "node_local_worker",
          name: "Local Worker Node",
          type: "agent_task",
          agent_profile: "backend-local",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write", "shell"],
            output_contract: { expected_artifacts: ["agent-report"] },
          },
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );

  const adapter = {
    ...createStubExecutionAdapter(),
    kind: "local" as const,
  };
  const dispatcher = buildLocalRuntimeWorkerDispatcher({
    workerClient: new InProcessRuntimeWorkerClient(),
    executionAdapter: adapter,
  });
  const server = await startTestServer({
    executionAdapter: adapter,
    dispatcher,
  });
  let runId = "";

  try {
    const createRun = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "Runtime worker local path",
      template_id: "runtime-worker-local-template-001",
      inputs: {
        goal: "Run through runtime worker local path",
      },
      validation_mode: "warn",
    });
    assert.equal(createRun.status, 201);
    runId = createRun.body.run_id;

    await new Promise((resolve) => setTimeout(resolve, 25));

    const run = getRun(runId);
    assert.equal(run?.status, "completed");

    const artifacts = listArtifacts(runId);
    assert.equal(artifacts.length, 1);

    const events = listRunEvents(runId).map((event) => event.type);
    assert.ok(events.includes("node.progress"));
    assert.ok(events.includes("node.completed"));
    assert.ok(events.includes("run.completed"));

    const detail = await getJson(`${server.baseUrl}/api/mobile/runs/${runId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.run.status, "completed");
    assert.equal(detail.body.artifacts.length, 1);

    assert.equal(adapter.dispatchEnvelopes.length, 0);
  } finally {
    await server.close();
    cleanupTestArtifacts({
      templateId: "runtime-worker-local-template-001",
      agentProfileId: "backend-local",
      skillId: "coding-agent",
      runId,
    });
  }
});

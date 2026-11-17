import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import {
  addAgentDagTask,
  createAgentDag,
  createAgentDagGate,
  getAgentDag,
  getAgentTask,
  listAgentDagGates,
  listAgentResults,
  resolveAgentDagGate,
  saveAgentDag,
  saveAgentResult,
  saveAgentTask,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import {
  completeConversationAction,
  createConversationAction,
} from "../src/conversation-action-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSessionAttachment } from "../src/session-attachment-store.js";
import { getActiveSessionWorkspaceBinding, registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { applyConversationWorkspaceOperations, conversationSandboxFiles, getConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

const GATE_CATEGORY = "workspace_authorization";
const RUNTIME_GATE_CATEGORY = "workspace_runtime";

type TurnInput = Parameters<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>[0];

function configureWorkspaceAgents() {
  const connection = upsertProviderConnection({
    connection_id: "workspace-auth-provider",
    name: "Workspace Auth Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["workspace-auth-model"],
    default_model: "workspace-auth-model",
    api_key: "test-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "workspace-auth-model",
  });
  for (const definition of [
    { agentId: "workspace-auth-main", name: "Workspace Auth Main", role: "orchestrator" as const, write: true, tools: [] as string[] },
    { agentId: "workspace-auth-worker", name: "Workspace Auth Worker", role: "worker" as const, write: true, tools: ["workspace_read_text", "workspace_apply_operations"] },
  ]) {
    upsertAgentDefinition({
      agentId: definition.agentId,
      name: definition.name,
      createdBy: "test",
      version: {
        role: definition.role,
        model_policy: {
          deployment_id: null,
          provider_connection_id: connection.connection_id,
          model: "workspace-auth-model",
          allow_runtime_override: false,
        },
        tool_policy: { allowed_tools: definition.tools, denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: definition.write, allowed_project_ids: [] },
      },
    });
  }
  return {
    main: createAgentBindingSnapshot({ agentId: "workspace-auth-main" }),
    worker: createAgentBindingSnapshot({ agentId: "workspace-auth-worker" }),
  };
}

function createWorkspaceDagFixture(expectedOutput?: Record<string, unknown>) {
  const { main, worker } = configureWorkspaceAgents();
  const session = createSession({
    title: "Workspace authorization",
    provider_connection_id: main.provider_connection_id,
    model: main.model,
  });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: `workspace-auth-dag-${Math.random().toString(36).slice(2, 10)}`,
    title: "Workspace authorization DAG",
    objective: "Persist deliverables into the Task Workspace",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const added = addAgentDagTask({
    dag,
    name: "Writer",
    objective: "Write the deliverable file.",
    binding: worker,
    retryPolicy: { max_attempts: 1, backoff_seconds: 0 },
    expectedOutput,
    idempotencyKey: `workspace-auth-writer-${Math.random().toString(36).slice(2, 10)}`,
  });
  return { dag, node: added.node, session };
}

function successTurnHandler(onTurn?: (input: TurnInput, call: number) => void) {
  let calls = 0;
  const handler = async (input: TurnInput) => {
    calls += 1;
    onTurn?.(input, calls);
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"result":"written"}' } }),
      providerEvidence: {
        response_source: "provider" as const,
        provider: "glm",
        model: "workspace-auth-model",
        usage: { input_tokens: 10, output_tokens: 5 },
      } as never,
    };
  };
  return { handler, calls: () => calls };
}

function bindWorkspace(sessionId: string, access: "snapshot-read" | "sandbox-write") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workspace-auth-"));
  return registerWorkspaceBinding({
    workspaceId: "default",
    sessionId,
    desktopInstanceId: "desktop-test",
    capabilityId: "capability-test",
    rootPath: root,
    access,
    scope: "session",
  });
}

function pendingAuthorizationGates(dagId: string) {
  return listAgentDagGates("default", dagId).filter((gate) => gate.status === "pending" && gate.category === GATE_CATEGORY);
}

function pendingRuntimeGates(dagId: string) {
  return listAgentDagGates("default", dagId).filter((gate) => gate.status === "pending" && gate.category === RUNTIME_GATE_CATEGORY);
}

test("pausing a DAG cancels its Desktop approval waiter before a child can resume", { timeout: 5_000 }, async () => {
  resetTestRoot();
  const { dag, session } = createWorkspaceDagFixture();
  bindWorkspace(session.session_id, "sandbox-write");
  let approvalStarted!: () => void;
  const started = new Promise<void>(resolve => { approvalStarted = resolve; });
  let approvalSettled!: () => void;
  const settled = new Promise<void>(resolve => { approvalSettled = resolve; });
  let approvalSignal: AbortSignal | undefined;
  let turns = 0;
  const success = successTurnHandler();
  const runner = new AgentDagRunner({
    desktopCapabilityHandler: async (request, signal) => {
      assert.equal(request.notification_session_id, session.session_id);
      approvalSignal = signal;
      approvalStarted();
      assert.ok(signal, "A background approval must receive the child execution signal");
      await new Promise<void>((resolve, reject) => {
        const cancel = () => { approvalSettled(); reject(signal.reason); };
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      });
    },
    turnHandler: async input => {
      turns += 1;
      await input.onDesktopCapability!({ session_id: input.sessionId, action_id: "install-dependencies", type: "capability.approve",
        capability_id: "workspace_run_command", executor: "worker", risk_level: "T2", arguments: { command: "npm", args: ["install"], network: "public" } });
      return success.handler(input);
    },
  });
  const running = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  try {
    await started;
    runner.pause({ workspaceId: "default", dagId: dag.dag_id, reason: "Apply user-approved template authority" });
    await settled;
    await running;
    assert.equal(approvalSignal?.aborted, true);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "paused");
    assert.equal(turns, 1);
    assert.equal(success.calls(), 0);
  } finally {
    if (getAgentDag("default", dag.dag_id)?.status === "running") {
      runner.pause({ workspaceId: "default", dagId: dag.dag_id, reason: "Test cleanup" });
    }
  }
});

test("pre-flight holds a write-ready frontier behind a resolvable workspace_authorization Gate", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture();
  bindWorkspace(session.session_id, "snapshot-read");
  const turn = successTurnHandler();
  const runner = new AgentDagRunner({
    turnHandler: turn.handler,
    desktopCapabilityHandler: () => {
      throw Object.assign(new Error("No Desktop connected."), { code: "desktop_workspace_authorization_unavailable" });
    },
  });

  const held = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(held.status, "waiting_human");
  assert.equal(turn.calls(), 0, "the held node must not burn an execution turn");
  const heldNode = getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!;
  assert.equal(heldNode.status, "queued");
  const gates = pendingAuthorizationGates(dag.dag_id);
  assert.equal(gates.length, 1);
  assert.equal(gates[0]!.node_id, node.node_id);
  assert.equal(gates[0]!.auto_resume, true);

  bindWorkspace(session.session_id, "sandbox-write");
  resolveAgentDagGate({ workspaceId: "default", gateId: gates[0]!.gate_id, approved: true, resolvedBy: "test" });
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(item => ({ status: item.status, metadata: item.metadata }))));
  assert.equal(turn.calls(), 1);
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
});

test("Session Workspace projects only pending Agent DAG Gates for inline recovery", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture();
  const task = getAgentTask("default", node.task_id)!;
  const gate = createAgentDagGate({
    dag,
    node,
    task,
    config: {
      gate_type: "approval",
      category: RUNTIME_GATE_CATEGORY,
      prompt: "Start Docker, then continue this Agent step.",
      input_schema: {},
      auto_resume: true,
    },
  });
  const server = await startTestServer();

  try {
    const waiting = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(waiting.status, 200);
    assert.deepEqual(waiting.body.agent_dag_gates, [{
      ...gate,
      status: "pending",
    }]);

    resolveAgentDagGate({
      workspaceId: "default",
      gateId: gate.gate_id,
      approved: true,
      response: { decision: "continue" },
      resolvedBy: "test",
    });
    const resumed = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.body.agent_dag_gates, []);
  } finally {
    await server.close();
  }
});

test("approving the Gate without an elevated binding re-pends authorization instead of running", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture();
  bindWorkspace(session.session_id, "snapshot-read");
  const turn = successTurnHandler();
  const runner = new AgentDagRunner({
    turnHandler: turn.handler,
    desktopCapabilityHandler: () => {},
  });

  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const firstGate = pendingAuthorizationGates(dag.dag_id)[0]!;
  resolveAgentDagGate({ workspaceId: "default", gateId: firstGate.gate_id, approved: true, resolvedBy: "test" });

  const stillHeld = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(stillHeld.status, "waiting_human");
  assert.equal(turn.calls(), 0);
  const secondGates = pendingAuthorizationGates(dag.dag_id);
  assert.equal(secondGates.length, 1);
  assert.notEqual(secondGates[0]!.gate_id, firstGate.gate_id);

  bindWorkspace(session.session_id, "sandbox-write");
  resolveAgentDagGate({ workspaceId: "default", gateId: secondGates[0]!.gate_id, approved: true, resolvedBy: "test" });
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(turn.calls(), 1);
});

test("unbound Sessions without a Desktop channel run without the pre-flight hold", async () => {
  resetTestRoot();
  const { dag } = createWorkspaceDagFixture();
  const turn = successTurnHandler();
  const runner = new AgentDagRunner({ turnHandler: turn.handler });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(turn.calls(), 1);
  assert.equal(pendingAuthorizationGates(dag.dag_id).length, 0);
});

test("background DAG execution creates child Sessions in the persisted DAG Workspace", async () => {
  resetTestRoot();
  const { main, worker } = configureWorkspaceAgents();
  const workspaceId = "recovery-workspace";
  const session = createSession({ workspace_id: workspaceId, title: "Recovered DAG", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId, sessionId: session.session_id, idempotencyKey: "recovery-workspace-dag", title: "Recovered DAG", objective: "Resume without request context.", orchestratorBinding: main, createdBy: "recovery" });
  addAgentDagTask({ dag, name: "Recovered worker", objective: "Complete in the persisted Workspace.", binding: worker, idempotencyKey: "recovery-workspace-task" });
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      assert.equal(child.workspace_id, workspaceId);
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "{\"result\":\"recovered\"}" } }),
        providerEvidence: { response_source: "provider", provider: "glm", model: "workspace-auth-model", usage: { input_tokens: 1, output_tokens: 1 } } as never,
      };
    },
  });
  const outcome = await runner.run({ workspaceId, dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
});

test("a stale pending authorization Gate auto-resolves once the binding is authorized", async () => {
  resetTestRoot();
  const { dag, session } = createWorkspaceDagFixture();
  bindWorkspace(session.session_id, "snapshot-read");
  const turn = successTurnHandler();
  const runner = new AgentDagRunner({
    turnHandler: turn.handler,
    desktopCapabilityHandler: () => {},
  });

  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const gate = pendingAuthorizationGates(dag.dag_id)[0]!;
  bindWorkspace(session.session_id, "sandbox-write");

  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(turn.calls(), 1);
  const resolved = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.gate_id === gate.gate_id)!;
  assert.equal(resolved.status, "approved");
  assert.equal(resolved.response?.auto_resolved, true);
  assert.equal(pendingAuthorizationGates(dag.dag_id).length, 0);
});

test("an in-turn authorization failure converts the blocked node into a resolvable Gate", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture();
  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input: TurnInput) => {
      calls += 1;
      const child = getSession(input.sessionId)!;
      if (calls === 1) {
        const action = createConversationAction({
          workspaceId: "default",
          sessionId: child.session_id,
          toolCallId: "write-1",
          toolName: "workspace_apply_operations",
          arguments: { operations: [{ kind: "write", path: "outputs/ARCHITECTURE.md" }] },
          riskLevel: "T2",
        });
        completeConversationAction({
          action,
          result: { ok: false, code: "desktop_workspace_authorization_unavailable" },
          errorCode: "desktop_workspace_authorization_unavailable",
        });
        return {
          session: child,
          assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Writes are not authorized." } }),
          providerEvidence: {
            response_source: "provider" as const,
            provider: "glm",
            model: "workspace-auth-model",
            usage: { input_tokens: 10, output_tokens: 5 },
            completion_contract: { status: "blocked", reason: "desktop_workspace_authorization_unavailable" },
          } as never,
        };
      }
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"result":"written"}' } }),
        providerEvidence: {
          response_source: "provider" as const,
          provider: "glm",
          model: "workspace-auth-model",
          usage: { input_tokens: 10, output_tokens: 5 },
        } as never,
      };
    },
  });

  const blocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(blocked.status, "waiting_human");
  const blockedNode = getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!;
  assert.equal(blockedNode.status, "blocked");
  assert.equal(typeof blockedNode.metadata.workspace_authorization_gate_id, "string");
  const gates = pendingAuthorizationGates(dag.dag_id);
  assert.equal(gates.length, 1);

  bindWorkspace(session.session_id, "sandbox-write");
  assert.equal(getActiveSessionWorkspaceBinding(session.session_id)?.access, "sandbox-write");
  resolveAgentDagGate({ workspaceId: "default", gateId: gates[0]!.gate_id, approved: true, resolvedBy: "test" });
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(calls, 2);
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
});

test("a blocked authorization node auto-requeues when sandbox-write becomes active", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture();
  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input: TurnInput) => {
      calls += 1;
      const child = getSession(input.sessionId)!;
      if (calls === 1) {
        const action = createConversationAction({
          workspaceId: "default",
          sessionId: child.session_id,
          toolCallId: "write-auto-resume",
          toolName: "workspace_apply_operations",
          arguments: { operations: [{ kind: "write", path: "outputs/ARCHITECTURE.md" }] },
          riskLevel: "T2",
        });
        completeConversationAction({
          action,
          result: { ok: false, code: "desktop_workspace_authorization_unavailable" },
          errorCode: "desktop_workspace_authorization_unavailable",
        });
        return {
          session: child,
          assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Writes are not authorized." } }),
          providerEvidence: {
            response_source: "provider" as const,
            provider: "glm",
            model: "workspace-auth-model",
            usage: { input_tokens: 10, output_tokens: 5 },
            completion_contract: { status: "blocked", reason: "desktop_workspace_authorization_unavailable" },
          } as never,
        };
      }
      assert.match(String(input.content), /Persisted Workspace recovery checkpoint/);
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"result":"written"}' } }),
        providerEvidence: {
          response_source: "provider" as const,
          provider: "glm",
          model: "workspace-auth-model",
          usage: { input_tokens: 10, output_tokens: 5 },
        } as never,
      };
    },
  });

  const blocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(blocked.status, "waiting_human");
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!.status, "blocked");
  assert.equal(pendingAuthorizationGates(dag.dag_id).length, 1);

  bindWorkspace(session.session_id, "sandbox-write");
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(calls, 2);
  assert.equal(pendingAuthorizationGates(dag.dag_id).length, 0);
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
});

for (const explicitEdges of [false, true]) test(`Docker unavailability preserves writes and queued handoffs (explicit edges: ${explicitEdges})`, async () => {
  resetTestRoot();
  const { dag, node } = createWorkspaceDagFixture();
  const consumer = explicitEdges ? addAgentDagTask({ dag, name: "Next Agent", objective: "Use the verified deliverable.",
    binding: getAgentTask("default", node.task_id)!.binding_snapshot, dependsOn: [node.node_id], idempotencyKey: "runtime-handoff" }) : null;
  if (consumer) {
    dag.edges = [{ edge_id: "runtime-handoff", from_node_id: node.node_id, from_port: "success",
      to_node_id: consumer.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} }];
    saveAgentDag(dag);
  }
  let calls = 0;
  let consumerCalls = 0;
  let successfulWriteCount = 0;
  const childSessions = new Set<string>();
  const runner = new AgentDagRunner({
    turnHandler: async (input: TurnInput) => {
      const child = getSession(input.sessionId)!;
      if (child.metadata.agent_task_id === consumer?.task.task_id) {
        consumerCalls += 1;
        return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator",
          kind: "text", content: { text: "The verified deliverable was consumed." } }) };
      }
      calls += 1;
      childSessions.add(input.sessionId);
      if (calls === 1) {
        const write = createConversationAction({
          workspaceId: "default",
          sessionId: child.session_id,
          toolCallId: "write-before-runtime-block",
          toolName: "workspace_apply_operations",
          arguments: { operations: [{ kind: "write", path: "outputs/ARCHITECTURE.md", content: "# Architecture" }] },
          idempotencyKey: "architecture-write-v1",
          riskLevel: "T2",
        });
        completeConversationAction({ action: write, result: { ok: true, changed_files: ["outputs/ARCHITECTURE.md"] } });
        successfulWriteCount += 1;
        const command = createConversationAction({
          workspaceId: "default",
          sessionId: child.session_id,
          toolCallId: "verify-without-docker",
          toolName: "workspace_run_command",
          arguments: { command: "node", args: ["--check", "outputs/ARCHITECTURE.md"] },
          idempotencyKey: "architecture-verify-v1",
          riskLevel: "T2",
        });
        completeConversationAction({
          action: command,
          result: { ok: false, code: "workspace_command_docker_unavailable" },
          errorCode: "workspace_command_docker_unavailable",
        });
        return {
          session: child,
          assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Workspace runtime is unavailable." } }),
          providerEvidence: {
            response_source: "provider" as const,
            provider: "glm",
            model: "workspace-auth-model",
            usage: { input_tokens: 10, output_tokens: 5 },
            completion_contract: { status: "incomplete", reason: "workspace_command_docker_unavailable" },
          } as never,
        };
      }
      assert.match(String(input.content), /Persisted Workspace recovery checkpoint/);
      assert.match(String(input.content), /architecture-write-v1/);
      assert.match(String(input.content), /Do not repeat successful actions/);
      const verification = createConversationAction({ workspaceId: "default", sessionId: child.session_id,
        toolCallId: "verify-after-runtime-restored", toolName: "workspace_run_command",
        arguments: { command: "node", args: ["--check", "outputs/ARCHITECTURE.md"] },
        idempotencyKey: "architecture-verify-v2", riskLevel: "T2" });
      completeConversationAction({ action: verification, result: { ok: true, exit_code: 0 } });
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"result":"verified"}' } }),
        providerEvidence: {
          response_source: "provider" as const,
          provider: "glm",
          model: "workspace-auth-model",
          usage: { input_tokens: 10, output_tokens: 5 },
        } as never,
      };
    },
  });

  const blocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(blocked.status, "waiting_human");
  assert.equal(calls, 1, "runtime infrastructure failure must not consume completion retries");
  assert.equal(successfulWriteCount, 1);
  const runtimeGates = pendingRuntimeGates(dag.dag_id);
  assert.equal(runtimeGates.length, 1);
  assert.match(runtimeGates[0]!.prompt, /Start Docker Desktop/);
  const blockedNode = getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!;
  assert.equal(blockedNode.status, "blocked");
  assert.equal(blockedNode.metadata.error_code, "workspace_command_docker_unavailable");
  if (consumer) {
    assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(candidate => candidate.node_id === consumer.node.node_id)!.status, "queued");
    assert.equal(consumerCalls, 0);
  }

  const stillBlocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(stillBlocked.status, "waiting_human");
  assert.equal(calls, 1);
  assert.equal(pendingRuntimeGates(dag.dag_id).length, 1, "pending runtime Gate creation must be idempotent");

  resolveAgentDagGate({ workspaceId: "default", gateId: runtimeGates[0]!.gate_id, approved: true, resolvedBy: "test" });
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(item => ({ status: item.status, metadata: item.metadata }))));
  assert.equal(calls, 2);
  assert.equal(childSessions.size, 1, "runtime recovery must reuse the original child conversation");
  assert.equal(successfulWriteCount, 1, "the successful Workspace write must not be repeated after recovery");
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
  assert.equal(consumerCalls, consumer ? 1 : 0);
});

test("approved runtime Gate wakes the active pool without waiting for a sibling or dispatching twice", async () => {
  resetTestRoot();
  const { dag, node } = createWorkspaceDagFixture();
  const sibling = addAgentDagTask({ dag, name: "Slow sibling", objective: "Independent work",
    binding: getAgentTask("default", node.task_id)!.binding_snapshot, idempotencyKey: "slow-sibling" });
  const task = getAgentTask("default", node.task_id)!;
  const gate = createAgentDagGate({ dag, node, task, config: { gate_type: "approval", category: RUNTIME_GATE_CATEGORY,
    prompt: "Restore runtime", input_schema: {}, auto_resume: true } });
  node.status = "blocked";
  node.metadata.workspace_runtime_gate_id = gate.gate_id;
  task.status = "blocked";
  saveAgentTask(task, { recovery: true });
  saveAgentDag(dag, { recovery: true });
  let releaseSibling!: () => void;
  const siblingPending = new Promise<void>((resolve) => { releaseSibling = resolve; });
  let siblingStarted!: () => void;
  const started = new Promise<void>((resolve) => { siblingStarted = resolve; });
  let writerStarted!: () => void;
  const writer = new Promise<void>((resolve) => { writerStarted = resolve; });
  let writerCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === sibling.task.task_id) {
      siblingStarted();
      await siblingPending;
    } else {
      writerCalls += 1;
      writerStarted();
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id,
      role: "orchestrator", kind: "text", content: { text: "Work complete." } }) };
  } });
  const running = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  try {
    await started;
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, resolvedBy: "test" });
    await Promise.all(Array.from({ length: 5 }, () => runner.run({ workspaceId: "default", dagId: dag.dag_id })));
    await Promise.race([writer, new Promise((_, reject) => setTimeout(() => reject(new Error("Runtime recovery waited for the unrelated sibling")), 2000))]);
    assert.equal(writerCalls, 1);
  } finally {
    releaseSibling();
    await running;
  }
  assert.equal(getAgentDag("default", dag.dag_id)!.status, "completed");
});

test("standalone checkpoint resume cannot bypass DAG ownership or its pending Gate", async () => {
  resetTestRoot();
  const { dag, session } = createWorkspaceDagFixture();
  const child = createSession({ title: "DAG child", created_by: "test" });
  child.metadata = { ...child.metadata, subagent: true, agent_dag_id: dag.dag_id, parent_session_id: session.session_id };
  saveSession(child);
  const message = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Work" } });
  const checkpoint = transitionTaskCheckpoint(beginTaskCheckpoint({ session: child, sourceUserMessageId: message.message_id }),
    { status: "resumable", reason: "workspace_interrupted" });
  const server = await startTestServer({ conversation: { fetchImpl: async () => { throw new Error("No Provider call is authorized"); } } });
  try {
    await server.app.locals.recoverConversationCheckpoints(undefined, child.session_id);
    assert.equal(getLatestTaskCheckpoint(child.session_id)!.version, checkpoint.version, "standalone recovery must not mutate a DAG-owned checkpoint");
    const response = await postJson(`${server.baseUrl}/api/sessions/${child.session_id}/checkpoints/${checkpoint.checkpoint_id}/resume`, {});
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "agent_dag_recovery_owned");
    assert.equal(response.body.dag_id, dag.dag_id);
    assert.equal(getLatestTaskCheckpoint(child.session_id)!.status, "resumable");
  } finally { await server.close(); }
});

test("a runtime-blocked child is re-admitted in the same pool and resumes its waiting checkpoint once", async () => {
  resetTestRoot();
  const { dag, node } = createWorkspaceDagFixture();
  const sibling = addAgentDagTask({ dag, name: "Independent sibling", objective: "Independent work",
    binding: getAgentTask("default", node.task_id)!.binding_snapshot, idempotencyKey: "runtime-sibling" });
  let releaseSibling!: () => void;
  const pending = new Promise<void>((resolve) => { releaseSibling = resolve; });
  let recovered!: () => void;
  const resumed = new Promise<void>((resolve) => { recovered = resolve; });
  const childIds = new Set<string>();
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === sibling.task.task_id) {
      await pending;
    } else {
      calls += 1;
      childIds.add(input.sessionId);
      if (calls === 1) {
        const message = createSessionMessage({ session_id: input.sessionId, role: "user", kind: "text", content: { text: input.content } });
        transitionTaskCheckpoint(beginTaskCheckpoint({ session: child, sourceUserMessageId: message.message_id }),
          { status: "waiting_human", reason: "workspace_interrupted" });
        const command = createConversationAction({ workspaceId: "default", sessionId: input.sessionId, toolName: "workspace_run_command",
          toolCallId: "blocked-runtime", idempotencyKey: "runtime-first", arguments: { command: "node", args: ["--version"] }, riskLevel: "T2" });
        completeConversationAction({ action: command, result: { ok: false, code: "workspace_command_docker_unavailable" }, errorCode: "workspace_command_docker_unavailable" });
        return { session: child, assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "Runtime unavailable" } }),
          providerEvidence: { completion_contract: { status: "incomplete", reason: "workspace_command_docker_unavailable" } } as never };
      }
      assert.equal(input.resumeLatestUser, true);
      const checkpoint = getLatestTaskCheckpoint(input.sessionId)!;
      assert.equal(checkpoint.status, "resumable");
      beginTaskCheckpoint({ session: child, sourceUserMessageId: checkpoint.source_user_message_id, resumeFrom: checkpoint });
      const command = createConversationAction({ workspaceId: "default", sessionId: input.sessionId, toolName: "workspace_run_command",
        toolCallId: "restored-runtime", idempotencyKey: "runtime-second", arguments: { command: "node", args: ["--version"] }, riskLevel: "T2" });
      completeConversationAction({ action: command, result: { ok: true, exit_code: 0 } });
      recovered();
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "Complete" } }) };
  } });
  const execution = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  try {
    let gate = pendingRuntimeGates(dag.dag_id)[0];
    for (let attempt = 0; !gate && attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      gate = pendingRuntimeGates(dag.dag_id)[0];
    }
    assert.ok(gate);
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, resolvedBy: "test" });
    await Promise.all(Array.from({ length: 3 }, () => runner.run({ workspaceId: "default", dagId: dag.dag_id })));
    await Promise.race([resumed, new Promise((_, reject) => setTimeout(() => reject(new Error("Recovered child was not re-admitted")), 2000))]);
    assert.equal(childIds.size, 1);
    assert.equal(calls, 2);
  } finally { releaseSibling(); await execution; }
  assert.equal(getAgentDag("default", dag.dag_id)!.status, "completed");
});

test("Session Output lists and previews real sandbox files while the workflow waits for human acceptance", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture();
  const binding = bindWorkspace(session.session_id, "sandbox-write");
  applyConversationWorkspaceOperations({ session, idempotencyKey: "review-ready-files", operations: [
    { kind: "write", path: "frontend/index.html", content: "<h1>Ready for acceptance</h1>" },
    { kind: "write", path: "backend/README.md", content: "# Backend ready\n" },
  ] });
  dag.status = "running";
  saveAgentDag(dag);
  node.status = "blocked";
  dag.status = "waiting_human";
  const task = getAgentTask("default", node.task_id)!;
  task.status = "blocked";
  saveAgentTask(task, { recovery: true });
  const gate = createAgentDagGate({ dag, node, task, config: { gate_type: "approval", prompt: "Business acceptance", input_schema: {}, auto_resume: false } });
  saveAgentDag(dag, { recovery: true });
  const server = await startTestServer();
  try {
    const detail = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.workspace_change_set, null);
    assert.equal(conversationSandboxFiles(getSession(session.session_id)!).length, 2, "sandbox files still exist after projection");
    assert.equal(detail.body.workspace_sandbox_files.length, 2, JSON.stringify({ workspace_id: detail.body.session.workspace_id,
      owner: detail.body.session.metadata?.coding_workspace_owner_session_id, status: getConversationCodingTransaction(session.session_id)?.status }));
    const transactionId = detail.body.workspace_sandbox_files[0].transaction_id;
    const uri = `${server.baseUrl}/api/sessions/${session.session_id}/workspace-sandbox-file?path=backend%2FREADME.md&transaction_id=${transactionId}`;
    const preview = await getJson(uri);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.content, "# Backend ready\n");
    assert.equal(preview.body.sandbox_preview, true);
    const download = await fetch(`${uri}&download=1`);
    assert.equal(await download.text(), "# Backend ready\n");
    assert.match(download.headers.get("content-disposition")!, /^attachment;/);
    assert.equal(fs.existsSync(path.join(binding.root_path, "backend/README.md")), false);
    assert.equal(listAgentDagGates("default", dag.dag_id).find(item => item.gate_id === gate.gate_id)!.status, "pending");
  } finally {
    await server.close();
    fs.rmSync(binding.root_path, { recursive: true, force: true });
  }
});

test("legacy completion-limit blocks caused by Docker unavailability migrate fail-closed to a runtime Gate", async () => {
  resetTestRoot();
  const { dag, node } = createWorkspaceDagFixture();
  const child = createSession({ title: "Legacy runtime block" });
  const command = createConversationAction({
    workspaceId: "default",
    sessionId: child.session_id,
    toolCallId: "legacy-runtime-failure",
    toolName: "workspace_run_command",
    arguments: { command: "node", args: ["--check", "outputs/ARCHITECTURE.md"] },
    idempotencyKey: "legacy-verify-v1",
    riskLevel: "T2",
  });
  completeConversationAction({
    action: command,
    result: { ok: false, code: "workspace_command_docker_unavailable" },
    errorCode: "workspace_command_docker_unavailable",
  });
  saveAgentResult({
    task_id: node.task_id,
    agent_run_id: "legacy-runtime-run",
    status: "blocked",
    summary: "Docker was unavailable.",
    output: { session_id: child.session_id },
    artifact_refs: [],
    verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} },
    error_code: "agent_task_incomplete",
  });
  const task = getAgentTask("default", node.task_id)!;
  node.status = "blocked";
  task.status = "blocked";
  const completionGate = createAgentDagGate({
    dag,
    node,
    task,
    config: {
      gate_type: "input",
      prompt: "Choose continue, accept_partial, or stop.",
      input_schema: { type: "object", properties: {} },
      auto_resume: true,
    },
  });
  node.metadata = { ...node.metadata, completion_limit_gate_id: completionGate.gate_id };
  saveAgentTask(task);
  saveAgentDag(dag);

  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async () => {
      calls += 1;
      throw new Error("the migrated runtime Gate must hold execution");
    },
  });
  const migrated = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(migrated.status, "waiting_human");
  assert.equal(calls, 0);
  const gates = listAgentDagGates("default", dag.dag_id);
  const resolvedCompletionGate = gates.find((candidate) => candidate.gate_id === completionGate.gate_id)!;
  assert.equal(resolvedCompletionGate.status, "submitted");
  assert.equal(resolvedCompletionGate.response?.decision, "migrate_to_workspace_runtime");
  assert.equal(pendingRuntimeGates(dag.dag_id).length, 1);
  const migratedNode = getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!;
  assert.equal(migratedNode.status, "blocked");
  assert.equal(migratedNode.metadata.error_code, "workspace_command_docker_unavailable");
});

test("a thrown Workspace interruption is also preserved as a recoverable runtime block", async () => {
  resetTestRoot();
  const { dag, node } = createWorkspaceDagFixture();
  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input: TurnInput) => {
      calls += 1;
      const command = createConversationAction({
        workspaceId: "default",
        sessionId: input.sessionId,
        toolCallId: "thrown-runtime-failure",
        toolName: "workspace_run_command",
        arguments: { command: "node", args: ["--version"] },
        riskLevel: "T2",
      });
      completeConversationAction({
        action: command,
        result: { ok: false, code: "workspace_command_docker_unavailable" },
        errorCode: "workspace_command_docker_unavailable",
      });
      throw Object.assign(new Error("The isolated Workspace command was interrupted."), {
        code: "conversation_workspace_interrupted",
        workspace_error_code: "workspace_command_docker_unavailable",
        action_id: command.action_id,
      });
    },
  });

  const blocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(blocked.status, "waiting_human");
  assert.equal(calls, 1);
  assert.equal(pendingRuntimeGates(dag.dag_id).length, 1);
  const blockedNode = getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!;
  assert.equal(blockedNode.status, "blocked");
  assert.equal(blockedNode.metadata.error_code, "workspace_command_docker_unavailable");
  assert.equal(getAgentTask("default", node.task_id)!.status, "blocked");
});

test("sandbox Workspace writes satisfy the completion contract instead of looping", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture({ expected_artifacts: ["outputs/r16/DESIGN.md"] });
  bindWorkspace(session.session_id, "sandbox-write");
  const turn = successTurnHandler((input) => {
    const child = getSession(input.sessionId)!;
    applyConversationWorkspaceOperations({
      session: child,
      idempotencyKey: "design-write-v1",
      operations: [{ kind: "write", path: "outputs/r16/DESIGN.md", content: "# Design\n" }],
    });
  });
  const runner = new AgentDagRunner({ turnHandler: turn.handler });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(turn.calls(), 1, "the sandbox deliverable must satisfy the contract on the first attempt");
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
});

test("a same-content workspace rewrite satisfies the completion contract instead of looping", async () => {
  resetTestRoot();
  const { dag, node, session } = createWorkspaceDagFixture({ expected_artifacts: ["index.html"] });
  const binding = bindWorkspace(session.session_id, "sandbox-write");
  // Pre-seed the deliverable into the binding root so it becomes part of the
  // sandbox baseline. The agent then rewrites byte-identical content, which
  // produces no diff entry, so only the transaction's path_claims ledger can
  // prove the deliverable exists.
  const deliverable = "outputs/r16/public/index.html";
  const content = "<!doctype html><title>same content</title>";
  fs.mkdirSync(path.join(binding.root_path, path.dirname(deliverable)), { recursive: true });
  fs.writeFileSync(path.join(binding.root_path, deliverable), content, "utf8");
  const turn = successTurnHandler((input) => {
    const child = getSession(input.sessionId)!;
    applyConversationWorkspaceOperations({
      session: child,
      idempotencyKey: "same-content-write-v1",
      operations: [{ kind: "write", path: deliverable, content }],
    });
  });
  const runner = new AgentDagRunner({ turnHandler: turn.handler });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(turn.calls(), 1, "a byte-identical rewrite must satisfy the contract without a second attempt");
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
});

for (const scenario of ["read-only", "denied-tool", "attachment-only", "disk-attachment", "structured-attachment", "structured-wrong-format", "wrong-format", "written", "text-only"] as const) {
  test(`historical empty output contract preserves explicit file delivery: ${scenario}`, async () => {
    resetTestRoot();
    const { dag, node, session } = createWorkspaceDagFixture();
    bindWorkspace(session.session_id, "sandbox-write");
    // Persist the pre-fix task shape directly: newly dispatched tasks now
    // compile the explicit filename into their output contract at creation.
    const structuredAttachment = scenario.startsWith("structured-");
    const objective = scenario === "text-only" || structuredAttachment
      ? "汇总工资数据并在回复中给出结论，不需要文件。"
      : scenario === "disk-attachment" ? "Save salary_report_2025.md to disk."
      : "汇总工资数据，把最终报告同时写入工作区文件 salary_report_2025.md。";
    const task = getAgentTask("default", node.task_id)!;
    task.objective = objective;
    task.expected_output = structuredAttachment ? { expected_artifacts: ["salary_report_2025.md"] } : {};
    const canWrite = scenario === "written" || scenario === "wrong-format";
    task.permission_ceiling.workspace_write = canWrite;
    task.context.max_completion_attempts = 1;
    if (!canWrite) task.permission_ceiling.allowed_tools = ["workspace_read_text"];
    if (scenario === "denied-tool") {
      task.permission_ceiling.workspace_write = true;
      task.permission_ceiling.allowed_tools = ["workspace_read_text", "workspace_apply_operations"];
      task.binding_snapshot.tool_policy.denied_tools = ["workspace_apply_operations"];
    }
    saveAgentTask(task);
    const persistedDag = getAgentDag("default", dag.dag_id)!;
    persistedDag.nodes.find((item) => item.node_id === node.node_id)!.objective = objective;
    saveAgentDag(persistedDag);
    let calls = 0;
    const runner = new AgentDagRunner({ turnHandler: async (input: TurnInput) => {
      calls += 1;
      const child = getSession(input.sessionId)!;
      if (scenario === "denied-tool") assert.ok(!input.allowedToolNames?.includes("workspace_apply_operations"));
      if (scenario === "attachment-only" || scenario === "disk-attachment" || structuredAttachment) {
        createSessionAttachment({ sessionId: child.session_id, request: {
          name: scenario === "structured-wrong-format" ? "salary_report_2025.txt" : "salary_report_2025.md",
          storage_uri: "fixture://salary-report", mime_type: "text/markdown", kind: "generated_output",
          metadata: { source: "conversation_generated_output" },
        } });
      }
      if (canWrite) {
        applyConversationWorkspaceOperations({
          session: child,
          idempotencyKey: "historical-salary-report",
          operations: [{ kind: "write", path: scenario === "wrong-format" ? "salary_report_2025.txt" : "salary_report_2025.md", content: "# 工资报告\n\n汇总结果。\n" }],
        });
      }
      const text = scenario === "read-only"
        ? "报告内容已整理；当前没有写入权限，无法把报告落盘。"
        : "汇总结果：工资水平保持稳定。";
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: JSON.stringify({ text }) } }),
        providerEvidence: {
          response_source: "provider", provider: "glm", model: "workspace-auth-model",
          usage: { input_tokens: 10, output_tokens: 5 },
          completion_contract: { status: "satisfied", reason: "Terminal response", successful_action_ids: [], failed_action_ids: [] },
        } as never,
      };
    } });
    const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(calls, 1, "missing write permission must not burn completion retries");
    const result = listAgentResults(node.task_id).at(-1)!;
    if (!["written", "text-only", "structured-attachment"].includes(scenario)) {
      assert.equal(outcome.status, "waiting_human", JSON.stringify(result));
      assert.equal(result.status, "blocked");
      assert.equal(result.verification.status, "rejected");
      assert.deepEqual(result.artifact_refs.map((artifact) => artifact.name), scenario === "wrong-format" || scenario === "structured-wrong-format"
        ? ["salary_report_2025.txt"] : scenario === "attachment-only" || scenario === "disk-attachment" ? ["salary_report_2025.md"] : []);
      const contract = result.verification.evidence.completion_contract as { missing_artifacts: string[]; satisfied: boolean };
      assert.equal(contract.satisfied, false);
      assert.deepEqual(contract.missing_artifacts, ["salary_report_2025.md"]);
    } else {
      assert.equal(outcome.status, "completed", JSON.stringify(result));
      assert.equal(result.status, "completed");
      assert.equal(result.verification.status, "verified");
      assert.deepEqual(result.artifact_refs.map((artifact) => artifact.name), scenario === "text-only" ? [] : ["salary_report_2025.md"]);
    }
  });
}

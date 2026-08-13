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
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { getActiveSessionWorkspaceBinding, registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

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

function createWorkspaceDagFixture() {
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
  assert.equal(resumed.status, "completed");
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

test("Docker unavailability creates one actionable runtime Gate without repeating successful writes", async () => {
  resetTestRoot();
  const { dag, node } = createWorkspaceDagFixture();
  let calls = 0;
  let successfulWriteCount = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input: TurnInput) => {
      calls += 1;
      const child = getSession(input.sessionId)!;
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

  const stillBlocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(stillBlocked.status, "waiting_human");
  assert.equal(calls, 1);
  assert.equal(pendingRuntimeGates(dag.dag_id).length, 1, "pending runtime Gate creation must be idempotent");

  resolveAgentDagGate({ workspaceId: "default", gateId: runtimeGates[0]!.gate_id, approved: true, resolvedBy: "test" });
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(calls, 2);
  assert.equal(successfulWriteCount, 1, "the successful Workspace write must not be repeated after recovery");
  assert.equal(getAgentTask("default", node.task_id)!.status, "completed");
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

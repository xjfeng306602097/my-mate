// A DAG must not be failed while work is still open: an orphaned running node
// after a lease takeover is not a scheduler deadlock (agent_dag_f96d1b42), a
// failed node next to a pending Gate does not end the DAG (agent_dag_5d241dd1),
// and restart recovery leaves requeued work runnable (agent_dag_bfa24edf).
import assert from "node:assert/strict";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import {
  addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, recoverInterruptedAgentDags,
  resolveAgentDagGate, saveAgentDag, saveAgentTask,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { acquireConversationTurnLease, getConversationTurnLease, isConversationTurnLeaseActive, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";

function fixture() {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "orphan-provider", name: "Orphan provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://orphan.invalid", models: ["orphan-model"], default_model: "orphan-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "isolated fixture", duration_ms: 1, model: "orphan-model" });
  upsertAgentDefinition({
    agentId: "orphan-agent", name: "Orphan agent", createdBy: "test",
    version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "orphan-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } },
  });
  const binding = createAgentBindingSnapshot({ agentId: "orphan-agent" });
  const session = createSession({ title: "Orphan recovery", provider_connection_id: binding.provider_connection_id, model: binding.model });
  return { binding, session };
}

type TurnInput = Parameters<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>[0];

function completedTurn(input: TurnInput, text: string) {
  const session = getSession(input.sessionId)!;
  return {
    session,
    assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text } }),
    providerEvidence: { response_source: "provider" as const, provider: "glm", model: "orphan-model", usage: { input_tokens: 3, output_tokens: 2 } } as never,
  };
}

const taskIdOf = (input: TurnInput) => String(getSession(input.sessionId)!.metadata.agent_task_id);
const nodeStatus = (dagId: string, nodeId: string) => getAgentDag("default", dagId)!.nodes.find((node) => node.node_id === nodeId)?.status;

test("Workspace authorization keeps the child Action identity while notifying and binding the parent", async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "authorization-routing", title: "Authorization routing", objective: "Complete a delegated step", orchestratorBinding: binding, createdBy: "test" });
  addAgentDagTask({ dag, name: "Worker", objective: "Return a note", binding, idempotencyKey: "authorization-worker" });
  let childId = "";
  let captured: Record<string, unknown> | null = null;
  const runner = new AgentDagRunner({
    desktopCapabilityHandler: async request => { captured = { ...request }; },
    turnHandler: async input => {
      childId = input.sessionId;
      await input.onDesktopCapability!({ session_id: childId, action_id: "child-pdf-action", type: "workspace.authorize", capability_id: "pdf_create", workspace_access: "sandbox-write", workspace_scope: "session" });
      return completedTurn(input, "Done");
    },
  });
  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.deepEqual(captured, { session_id: childId, action_id: "child-pdf-action", type: "workspace.authorize", capability_id: "pdf_create", workspace_access: "sandbox-write", workspace_scope: "session", notification_session_id: session.session_id, workspace_session_id: session.session_id });
});

test("a Runner that takes over an orphaned running node replays it instead of failing its dependants as a deadlock", { timeout: 10_000 }, async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "orphan-takeover", title: "Orphan takeover", objective: "Finish after the owner died.", orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 4 }, createdBy: "test" });
  const upstream = addAgentDagTask({ dag, name: "Research", objective: "Was running when the owner died.", binding, idempotencyKey: "orphan-upstream" });
  const downstream = addAgentDagTask({ dag, name: "Report", objective: "Needs the research.", binding, dependsOn: [upstream.node.node_id], idempotencyKey: "orphan-downstream" });
  // The owner died before any AgentRun was recorded; no lease is held.
  dag.status = "running";
  upstream.node.status = "running";
  upstream.task.status = "running";
  saveAgentTask(upstream.task);
  saveAgentDag(dag);

  const calls: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls.push(taskIdOf(input));
    return completedTurn(input, "done");
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(calls, [upstream.task.task_id, downstream.task.task_id]);
  assert.equal(nodeStatus(dag.dag_id, upstream.node.node_id), "completed");
  assert.equal(nodeStatus(dag.dag_id, downstream.node.node_id), "completed");
  const failures = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.failed");
  assert.deepEqual(failures, []);
});

test("a failed node does not end the DAG while a Gate is pending; the failure is final once the rest has settled", { timeout: 10_000 }, async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "failure-with-gate", title: "Failure next to a Gate", objective: "Keep the Gate answerable.", orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 4 }, createdBy: "test" });
  const failing = addAgentDagTask({ dag, name: "Failing branch", objective: "Fails.", binding, idempotencyKey: "failure-branch" });
  const gate = addAgentDagTask({ dag, name: "Approval", objective: "Approve the summary.", binding, kind: "human_gate", humanGate: { gate_type: "approval", prompt: "Approve.", input_schema: { type: "object" }, auto_resume: false }, idempotencyKey: "failure-gate" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Runs after approval.", binding, dependsOn: [gate.node.node_id], idempotencyKey: "failure-summary" });
  saveAgentDag(dag);

  const calls: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const taskId = taskIdOf(input);
    calls.push(taskId);
    if (taskId === failing.task.task_id) throw Object.assign(new Error("Provider rejected the request."), { code: "conversation_provider_http_error" });
    return completedTurn(input, "done");
  } });

  const first = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(nodeStatus(dag.dag_id, failing.node.node_id), "failed");
  assert.equal(first.status, "waiting_human", "A pending Gate with queued work behind it must stay answerable.");
  assert.equal(nodeStatus(dag.dag_id, summary.node.node_id), "queued");
  assert.equal(getAgentDag("default", dag.dag_id)!.status, "waiting_human");

  const pending = listAgentDagGates("default", dag.dag_id).find((item) => item.node_id === gate.node.node_id && item.status === "pending");
  assert.ok(pending);
  resolveAgentDagGate({ workspaceId: "default", gateId: pending.gate_id, approved: true, response: { approved: true }, resolvedBy: "test" });
  const second = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.ok(calls.includes(summary.task.task_id), "The work behind the Gate runs after approval.");
  assert.equal(nodeStatus(dag.dag_id, summary.node.node_id), "completed");
  assert.equal(second.status, "failed", "With nothing left to run the node failure is the DAG outcome.");
});

test("restart recovery keeps a DAG runnable when a failed node sits next to unfinished work", () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "recovery-open-work", title: "Recovery with open work", objective: "Do not fail early.", orchestratorBinding: binding, policy: { max_concurrency: 3, max_total_agent_runs: 6 }, createdBy: "test" });
  const failed = addAgentDagTask({ dag, name: "Failed", objective: "Already failed.", binding, idempotencyKey: "recovery-failed" });
  const interrupted = addAgentDagTask({ dag, name: "Interrupted", objective: "Was running.", binding, idempotencyKey: "recovery-interrupted" });
  const untouched = addAgentDagTask({ dag, name: "Not started", objective: "Never dispatched.", binding, idempotencyKey: "recovery-untouched" });
  dag.status = "running";
  failed.node.status = "failed";
  failed.task.status = "failed";
  interrupted.node.status = "running";
  interrupted.task.status = "running";
  saveAgentTask(failed.task);
  saveAgentTask(interrupted.task);
  saveAgentDag(dag);

  recoverInterruptedAgentDags("default");
  const recovered = getAgentDag("default", dag.dag_id)!;
  assert.equal(recovered.status, "ready");
  assert.equal(recovered.nodes.find((node) => node.node_id === interrupted.node.node_id)?.status, "queued");
  assert.equal(getAgentTask("default", interrupted.task.task_id)?.status, "queued");
  assert.equal(recovered.nodes.find((node) => node.node_id === untouched.node.node_id)?.status, "queued");
});

test("restart recovery leaves requeued work runnable even when an unrelated Gate is pending", { timeout: 10_000 }, async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "recovery-gate", title: "Recovery behind a Gate", objective: "Run what can run.", orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 4 }, createdBy: "test" });
  const gate = addAgentDagTask({ dag, name: "Approval", objective: "Unrelated approval.", binding, kind: "human_gate", humanGate: { gate_type: "approval", prompt: "Approve.", input_schema: { type: "object" }, auto_resume: false }, idempotencyKey: "recovery-gate-node" });
  saveAgentDag(dag);
  const calls: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls.push(taskIdOf(input));
    return completedTurn(input, "done");
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.ok(listAgentDagGates("default", dag.dag_id).some((item) => item.node_id === gate.node.node_id && item.status === "pending"));

  // An independent node was admitted and its owner died before any AgentRun
  // was recorded: the DAG is left running with that node running.
  const crashed = getAgentDag("default", dag.dag_id)!;
  const research = addAgentDagTask({ dag: crashed, name: "Research", objective: "Interrupted by the restart.", binding, idempotencyKey: "recovery-gate-research" });
  crashed.status = "running";
  research.node.status = "running";
  research.task.status = "running";
  saveAgentTask(research.task, { recovery: true });
  saveAgentDag(crashed, { recovery: true });

  recoverInterruptedAgentDags("default");
  const recovered = getAgentDag("default", dag.dag_id)!;
  assert.equal(recovered.nodes.find((node) => node.node_id === research.node.node_id)?.status, "queued");
  assert.equal(recovered.status, "ready", "Requeued work must be picked up by the supervisor, not parked behind the Gate.");

  // The Runner executes it and then waits on the Gate again.
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.deepEqual(calls, [research.task.task_id]);
  assert.equal(nodeStatus(dag.dag_id, research.node.node_id), "completed");
});

test("a resume right after a pause waits for the aborted child turn to release its lease", { timeout: 15_000 }, async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "pause-resume", title: "Pause then resume", objective: "Resume without a turn conflict.", orchestratorBinding: binding, policy: { max_concurrency: 1, max_total_agent_runs: 4 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Research", objective: "Paused mid-turn.", binding, idempotencyKey: "pause-resume-work" });
  saveAgentDag(dag);

  let started!: () => void;
  const firstTurnStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  let leaseHeldAtSecondDispatch: boolean | null = null;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) {
      const child = getSession(input.sessionId)!;
      const message = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: input.content } });
      transitionTaskCheckpoint(beginTaskCheckpoint({ session: child, sourceUserMessageId: message.message_id }), {
        status: "resumable", reason: "completion_contract_incomplete", autoResumeEligible: false,
      });
      // The real turn holds this lease until it has stopped, which is later
      // than the abort the Runner observes.
      const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: input.sessionId, ownerId: "aborted-child-turn", requestId: null });
      assert.ok(lease);
      started();
      await new Promise<void>((resolve) => input.signal?.addEventListener("abort", () => resolve(), { once: true }));
      setTimeout(() => releaseConversationTurnLease(lease), 600);
      throw input.signal?.reason || new Error("aborted");
    }
    leaseHeldAtSecondDispatch = isConversationTurnLeaseActive(getConversationTurnLease("default", input.sessionId));
    assert.equal(input.resumeLatestUser, true);
    assert.equal(input.automaticResume, false, "Resume Agents is an explicit user continuation, including a non-auto-resumable saved checkpoint");
    const child = getSession(input.sessionId)!;
    const source = getLatestTaskCheckpoint(child.session_id)!;
    const resumed = beginTaskCheckpoint({ session: child, sourceUserMessageId: source.source_user_message_id,
      resumeFrom: source, automaticResume: input.automaticResume });
    assert.equal(resumed.reason, "manual_resume");
    return completedTurn(input, "done");
  } });

  const firstRun = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  await firstTurnStarted;
  runner.pause({ workspaceId: "default", dagId: dag.dag_id, reason: "user paused" });
  assert.equal((await firstRun).status, "paused");
  runner.resume({ workspaceId: "default", dagId: dag.dag_id, reason: "user resumed" });
  // resume() continues the DAG in the background.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !["completed", "failed"].includes(getAgentDag("default", dag.dag_id)!.status)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const resumed = getAgentDag("default", dag.dag_id)!;

  assert.equal(leaseHeldAtSecondDispatch, false, "The node must not be redispatched while the old turn still holds the lease.");
  assert.equal(resumed.status, "completed");
  assert.equal(nodeStatus(dag.dag_id, work.node.node_id), "completed");
});

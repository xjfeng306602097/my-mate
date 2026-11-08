import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_TURN_CONTRACT_VERSION,
  assertAgentTurnDispatcherContract,
  assertAgentTurnDispatcherExecutionBoundary,
  InProcessAgentTurnDispatcher,
  type AgentTurnDispatcher,
} from "../src/agent-turn-dispatcher.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { resolveAgentDagExecutionBoundary } from "../src/config.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import type { DispatchEnvelope } from "../src/types.js";

function fakeResult(): never {
  throw new Error("The fake turn result should not be consumed in this test.");
}

test("in-process Agent turn dispatcher preserves the complete turn contract", async () => {
  const calls: unknown[] = [];
  const dispatcher = new InProcessAgentTurnDispatcher(async (input) => {
    calls.push(input);
    return fakeResult() as never;
  });
  const input = {
    sessionId: "child-session",
    content: "execute the assigned task",
    onDelta: () => {},
  } as never;

  assertAgentTurnDispatcherContract(dispatcher);
  await assert.rejects(() => dispatcher.dispatch(input), /fake turn result/);
  assert.equal(calls[0], input);
  assert.equal(dispatcher.kind, "control-plane-in-process");
  assert.equal(dispatcher.executionBoundary, "control-plane-in-process");
  assert.equal(dispatcher.contractVersion, AGENT_TURN_CONTRACT_VERSION);
  assert.deepEqual(dispatcher.capabilities, {
    stream_delta: true,
    reasoning_delta: true,
    tool_progress: true,
    checkpoint: true,
    completion_contract: true,
    desktop_capability: true,
    dependency_result_inline: true,
    dependency_result_reader: true,
  });
});

test("Agent turn dispatcher contract fails closed for unsupported versions and missing capabilities", () => {
  const base = {
    kind: "test-dispatcher",
    executionBoundary: "control-plane-in-process",
    contractVersion: AGENT_TURN_CONTRACT_VERSION,
    capabilities: {
      stream_delta: true,
      reasoning_delta: true,
      tool_progress: true,
      checkpoint: true,
      completion_contract: true,
      desktop_capability: true,
    },
    dispatch: async () => fakeResult() as never,
  } satisfies AgentTurnDispatcher;

  assert.throws(
    () => assertAgentTurnDispatcherContract({ ...base, contractVersion: 2 as never }),
    (error: unknown) => (error as { code?: string }).code === "agent_turn_contract_unsupported",
  );
  assert.throws(
    () => assertAgentTurnDispatcherContract({
      ...base,
      capabilities: { ...base.capabilities, completion_contract: false },
    }),
    (error: unknown) => (error as { code?: string }).code === "agent_turn_capability_missing",
  );
});

test("Agent turn contract keeps optional checkpoint and Desktop capabilities honest", () => {
  const dispatcher = {
    kind: "runtime-worker-conversation-turn",
    executionBoundary: "runtime-worker" as const,
    contractVersion: AGENT_TURN_CONTRACT_VERSION,
    capabilities: {
      stream_delta: true,
      reasoning_delta: true,
      tool_progress: true,
      checkpoint: false,
      completion_contract: true,
      desktop_capability: false,
    },
    dispatch: async () => fakeResult() as never,
  } satisfies AgentTurnDispatcher;

  assert.doesNotThrow(() => assertAgentTurnDispatcherContract(dispatcher));
});

test("production defaults to Worker and rejects in-process execution while local development stays compatible", () => {
  assert.equal(resolveAgentDagExecutionBoundary(undefined, "production"), "runtime-worker");
  assert.equal(resolveAgentDagExecutionBoundary(undefined, "development"), "control-plane-in-process");
  assert.equal(resolveAgentDagExecutionBoundary("runtime-worker", "production"), "runtime-worker");
  assert.throws(() => resolveAgentDagExecutionBoundary("in-process", "production"), { code: "agent_dag_execution_boundary_unsafe" });
  assert.throws(() => resolveAgentDagExecutionBoundary("not-a-boundary", "production"), { code: "agent_dag_execution_boundary_invalid" });
});

test("DAG runner fails closed instead of silently falling back when a Worker boundary is required", () => {
  const turnHandler = async () => fakeResult() as never;
  assert.throws(
    () => new AgentDagRunner({
      turnHandler,
      requiredExecutionBoundary: "runtime-worker",
    }),
    (error: unknown) => (error as { code?: string }).code === "agent_turn_execution_boundary_required",
  );

  const workerDispatcher = {
    kind: "test-runtime-worker",
    executionBoundary: "runtime-worker",
    contractVersion: AGENT_TURN_CONTRACT_VERSION,
    capabilities: {
      stream_delta: true,
      reasoning_delta: true,
      tool_progress: true,
      checkpoint: true,
      completion_contract: true,
      desktop_capability: true,
    },
    dispatch: turnHandler,
  } satisfies AgentTurnDispatcher;

  assertAgentTurnDispatcherExecutionBoundary(workerDispatcher, "runtime-worker");
  assert.doesNotThrow(() => new AgentDagRunner({
    turnHandler,
    turnDispatcher: workerDispatcher,
    requiredExecutionBoundary: "runtime-worker",
  }));

  assert.throws(
    () => new AgentDagRunner({
      turnHandler,
      turnDispatcher: {
        ...workerDispatcher,
        capabilities: { ...workerDispatcher.capabilities, checkpoint: false },
      },
      requiredExecutionBoundary: "runtime-worker",
    }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_turn_capability_missing",
  );
});

test("Runtime Worker jobs declare the isolated turn execution boundary", () => {
  const envelope = {
    run_id: "run-contract",
    node_run_id: "node-contract",
    template_id: "template-contract",
    template_version: 1,
    workspace_id: "workspace-contract",
    requested_by: "test",
    intent: "contract test",
    node_id: "node-contract",
    node_name: "Contract node",
    node_type: "agent_task",
    agent_id: "agent-contract",
    runtime_agent_ref: "runtime-contract",
    agent_runtime: "codex",
    harness_profile: null,
    provider_connection: null,
    allowed_skills: [],
    allowed_tools: [],
    registry_provenance: {},
    timeout_seconds: 60,
    parallelism_budget: 1,
    retry_policy: { max_attempts: 1, attempt: 1 },
    input_payload: { node_config: {} },
    output_contract: {},
    trace_context: { run_id: "run-contract", node_run_id: "node-contract", requested_by: "test" },
  } as unknown as DispatchEnvelope;
  const job = buildRuntimeWorkerJob(envelope, { createdAt: "2026-09-02T00:00:00.000Z" });

  assert.equal(job.execution_boundary, "runtime-worker");
  assert.deepEqual(job.turn_contract, {
    version: 1,
    stream_delta: true,
    reasoning_delta: true,
    tool_progress: true,
    checkpoint: true,
    completion_contract: true,
    desktop_capability: false,
  });
});

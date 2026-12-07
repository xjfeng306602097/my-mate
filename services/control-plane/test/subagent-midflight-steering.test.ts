import assert from "node:assert/strict";
import test from "node:test";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, saveAgentDag } from "../src/agent-orchestration-store.js";
import { listAgentRunEvents } from "../src/agent-run-event-store.js";
import { createAgentBindingSnapshot, listWorkflowAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

function setupSteerFixtureAgent() {
  const connection = upsertProviderConnection({
    connection_id: "steer-fixture-conn",
    name: "Steer Fixture",
    agent_runtime: "codex",
    provider: "deepseek",
    protocol: "openai-compatible",
    base_url: "https://fixture.invalid",
    models: ["steer-model"],
    default_model: "steer-model",
    credential_source: "managed",
    api_key: "fixture-key-1234567890",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "fixture",
    duration_ms: 1,
    model: "steer-model",
  });
  upsertAgentDefinition({
    agentId: "steer-worker-agent",
    name: "Steerable Research Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "steer-model",
        allow_runtime_override: false,
      },
      tool_policy: {
        allowed_tools: [],
        denied_tools: [],
        max_tool_rounds: 6,
      },
    },
  });
  return { connection, binding: createAgentBindingSnapshot({ agentId: "steer-worker-agent" }) };
}

function sseReply(text: string): Response {
  return new Response(
    `data: ${JSON.stringify({ model: "steer-model", choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("mid-flight next_round steering with structured context continues in-turn at done boundary, records live events, and rejects completed tasks", { timeout: 30_000 }, async () => {
  resetTestRoot();
  const { connection, binding } = setupSteerFixtureAgent();
  const owner = createSession({
    initial_message: "Analyze Guangzhou population demographics without web search",
    provider_connection_id: connection.connection_id,
    model: "steer-model",
  });
  saveSession(owner);

  let modelCallCount = 0;
  const capturedPayloads: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let firstCallStarted!: () => void;
  const firstCallEntered = new Promise<void>((resolve) => { firstCallStarted = resolve; });
  let releaseFirstCall!: () => void;
  const firstCallGate = new Promise<void>((resolve) => { releaseFirstCall = resolve; });

  const server = await startTestServer({
    conversation: {
      fetchImpl: async (_url, init) => {
        modelCallCount += 1;
        const parsed = JSON.parse(String(init?.body || "{}")) as { messages?: Array<{ role: string; content: unknown }> };
        capturedPayloads.push({ messages: parsed.messages || [] });
        if (modelCallCount === 1) {
          firstCallStarted();
          await firstCallGate;
          return sseReply("Initial draft before steering.");
        }
        return sseReply("Updated analysis focusing on 2024 census 60+ age breakdown and reference notes.");
      },
    },
  });

  try {
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "midflight-next-round",
      title: "Mid-flight Steering DAG",
      objective: "Analyze Guangzhou population demographics without web search",
      orchestratorBinding: binding,
      createdBy: "test",
      policy: { max_total_agent_runs: 6 },
    });
    const added = addAgentDagTask({
      dag,
      name: "广州人口分析",
      objective: "Return concise Guangzhou demographic notes without web search.",
      binding,
      allowedTools: [],
      idempotencyKey: "gz-steer-node",
    });
    saveAgentDag(dag);
    owner.metadata = { ...owner.metadata, latest_agent_dag_id: dag.dag_id, active_agent_dag_ids: [dag.dag_id] };
    saveSession(owner);

    const runPromise = server.app.locals.runAgentDag("default", dag.dag_id);
    await firstCallEntered;

    const steerRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(added.task.task_id)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instruction: "重点补充 2024 年 60 岁及以上老龄化占比对比。",
        mode: "next_round",
        context: {
          focus_override: "2024 年 60+ 人口占比与区级差异",
          notes: ["口径优先使用常住人口，而非户籍人口。"],
          reference_urls: ["https://tjj.gz.gov.cn/2024-report", "javascript:invalid"],
          workspace_paths: ["docs/gz-notes.md", "../escape.txt"],
        },
      }),
    });
    assert.equal(steerRes.status, 202);
    const steerBody = await steerRes.json() as {
      ok: boolean;
      accepted: boolean;
      interrupted: boolean;
      steering: { pending_count: number; pending: Array<{ instruction: string; has_context: boolean }> };
    };
    assert.equal(steerBody.ok, true);
    assert.equal(steerBody.accepted, true);
    assert.equal(steerBody.interrupted, false);
    assert.equal(steerBody.steering.pending_count, 1);
    assert.equal(steerBody.steering.pending[0]?.has_context, true);

    const statusRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(added.task.task_id)}/steering`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json() as { steering: { pending_count: number } };
    assert.equal(statusBody.steering.pending_count, 1);

    releaseFirstCall();
    const outcome = await runPromise;
    assert.equal(outcome.status, "completed");

    // Steering arrived during the final reply and must be consumed IN-TURN at the
    // done boundary without launching a second outer AgentRun attempt.
    assert.equal(modelCallCount, 2);
    const nodeRuns = listWorkflowAgentRuns("default", dag.dag_id).filter((run) => run.node_run_id === added.node.node_id);
    assert.equal(nodeRuns.length, 1, "in-turn steering at done boundary must not burn an extra outer AgentRun");

    const secondCallText = JSON.stringify(capturedPayloads[1]?.messages || []);
    assert.match(secondCallText, /重点补充 2024 年 60 岁及以上老龄化占比对比/u);
    assert.match(secondCallText, /2024 年 60\+ 人口占比与区级差异/u);
    assert.match(secondCallText, /口径优先使用常住人口/u);
    assert.match(secondCallText, /https:\/\/tjj\.gz\.gov\.cn\/2024-report/u);
    assert.match(secondCallText, /docs\/gz-notes\.md/u);
    assert.doesNotMatch(secondCallText, /javascript:invalid/u);
    assert.doesNotMatch(secondCallText, /\.\.\/escape\.txt/u);

    const runEvents = listAgentRunEvents({ workspaceId: "default", agentRunId: nodeRuns[0]!.agent_run_id });
    assert.ok(runEvents.some((event) => event.payload?.phase === "steering_queued"), "expected steering_queued run event");
    assert.ok(runEvents.some((event) => event.payload?.phase === "steering_applied"), "expected steering_applied run event");

    const sessionRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(owner.session_id)}`);
    assert.equal(sessionRes.status, 200);
    const sessionBody = await sessionRes.json() as {
      agent_delegations: Array<{
        task_id: string;
        steering?: { can_steer: boolean; blocked_reason: string | null; pending_count: number; applied_count: number };
      }>;
    };
    const delegation = sessionBody.agent_delegations.find((item) => item.task_id === added.task.task_id);
    assert.equal(delegation?.steering?.can_steer, false);
    assert.equal(delegation?.steering?.blocked_reason, "terminal");
    assert.equal(delegation?.steering?.pending_count, 0);
    assert.equal(delegation?.steering?.applied_count, 1);

    // Completed tasks cannot receive new steering.
    const terminalSteerRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(added.task.task_id)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instruction: "Late steering on completed task" }),
    });
    assert.equal(terminalSteerRes.status, 409);
    const terminalBody = await terminalSteerRes.json() as { code: string };
    assert.equal(terminalBody.code, "subagent_task_terminal");
  } finally {
    await server.close();
  }
});

test("interrupt_now aborts only the targeted running subagent, preserves its child session, applies steering, and leaves parallel siblings undisturbed", { timeout: 30_000 }, async () => {
  resetTestRoot();
  const { connection, binding } = setupSteerFixtureAgent();
  const owner = createSession({
    initial_message: "Run two parallel research nodes without web search",
    provider_connection_id: connection.connection_id,
    model: "steer-model",
  });
  saveSession(owner);

  let nodeACalls = 0;
  let nodeBCalls = 0;
  let nodeAAborted = false;
  let nodeBAborted = false;
  let nodeASecondPayload = "";
  let nodeAStarted!: () => void;
  const nodeAEntered = new Promise<void>((resolve) => { nodeAStarted = resolve; });
  let nodeBStarted!: () => void;
  const nodeBEntered = new Promise<void>((resolve) => { nodeBStarted = resolve; });
  let releaseNodeB!: () => void;
  const nodeBGate = new Promise<void>((resolve) => { releaseNodeB = resolve; });

  const server = await startTestServer({
    conversation: {
      fetchImpl: async (_url, init) => {
        const bodyText = String(init?.body || "");
        const isNodeA = bodyText.includes("NODE_A_MARKER");
        if (isNodeA) {
          nodeACalls += 1;
          if (nodeACalls === 1) {
            nodeAStarted();
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () => {
                nodeAAborted = true;
                reject(Object.assign(new Error("Aborted for steering"), { name: "AbortError" }));
              };
              if (init?.signal?.aborted) onAbort();
              else init?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          nodeASecondPayload = bodyText;
          return sseReply("Node A redirected output with new steering context.");
        }
        nodeBCalls += 1;
        nodeBStarted();
        init?.signal?.addEventListener("abort", () => { nodeBAborted = true; }, { once: true });
        await nodeBGate;
        return sseReply("Node B completed cleanly without interruption.");
      },
    },
  });

  try {
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "interrupt-and-steer-parallel",
      title: "Parallel Interrupt & Steer DAG",
      objective: "Run two parallel research nodes without web search",
      orchestratorBinding: binding,
      createdBy: "test",
      policy: { max_concurrency: 2, max_total_agent_runs: 8 },
    });
    const nodeA = addAgentDagTask({
      dag,
      name: "深圳分析",
      objective: "NODE_A_MARKER: produce concise demographic notes without web search.",
      binding,
      allowedTools: [],
      idempotencyKey: "node-a-interrupt",
    });
    const nodeB = addAgentDagTask({
      dag,
      name: "上海分析",
      objective: "NODE_B_MARKER: produce concise demographic notes without web search.",
      binding,
      allowedTools: [],
      idempotencyKey: "node-b-sibling",
    });
    saveAgentDag(dag);
    owner.metadata = { ...owner.metadata, latest_agent_dag_id: dag.dag_id, active_agent_dag_ids: [dag.dag_id] };
    saveSession(owner);

    const runPromise = server.app.locals.runAgentDag("default", dag.dag_id);
    await Promise.all([nodeAEntered, nodeBEntered]);

    const steerRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(nodeA.task.task_id)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instruction: "马上切换口径：只分析深圳市南山区与福田区年龄结构。",
        mode: "interrupt_now",
        context: { notes: ["优先使用 2024 年深圳统计年鉴口径。"] },
      }),
    });
    assert.equal(steerRes.status, 202);
    const steerBody = await steerRes.json() as { ok: boolean; interrupted: boolean };
    assert.equal(steerBody.ok, true);
    assert.equal(steerBody.interrupted, true);

    releaseNodeB();
    const outcome = await runPromise;
    assert.equal(outcome.status, "completed");

    assert.equal(nodeAAborted, true, "Node A's first in-flight LLM call must be aborted immediately");
    assert.equal(nodeBAborted, false, "Sibling Node B must NEVER be aborted");
    assert.equal(nodeBCalls, 1, "Sibling Node B must finish in its original single attempt");
    assert.equal(nodeACalls, 2, "Node A must immediately resume and finish on its steering continuation");
    assert.match(nodeASecondPayload, /马上切换口径：只分析深圳市南山区与福田区年龄结构/u);
    assert.match(nodeASecondPayload, /优先使用 2024 年深圳统计年鉴口径/u);

    const nodeARuns = listWorkflowAgentRuns("default", dag.dag_id)
      .filter((run) => run.node_run_id === nodeA.node.node_id)
      .sort((left, right) => left.attempt - right.attempt);
    assert.equal(nodeARuns.length, 2);
    assert.equal(nodeARuns[0]?.error_code, "subagent_steering_interrupt");
    assert.ok(nodeARuns[0]?.session_id);
    assert.equal(nodeARuns[1]?.session_id, nodeARuns[0]?.session_id, "steering continuation must reuse the exact same child session");
    const childReplies = listSessionMessages(nodeARuns[0]!.session_id!).filter((message) => message.role === "orchestrator");
    assert.equal(
      childReplies.some((message) => /model response was interrupted|persistent checkpoint/iu.test(String(message.content.text || ""))),
      false,
      "an intentional steering interrupt must not write fallback error prose into the child session",
    );
  } finally {
    await server.close();
  }
});

test("queued downstream node accepts pre-steering before start, and a paused node resumes cleanly via steering", { timeout: 30_000 }, async () => {
  resetTestRoot();
  const { connection, binding } = setupSteerFixtureAgent();
  const owner = createSession({
    initial_message: "Run upstream then downstream without web search",
    provider_connection_id: connection.connection_id,
    model: "steer-model",
  });
  saveSession(owner);

  let upstreamCalls = 0;
  let downstreamPayload = "";
  let upstreamStarted!: () => void;
  const upstreamEntered = new Promise<void>((resolve) => { upstreamStarted = resolve; });

  const server = await startTestServer({
    conversation: {
      fetchImpl: async (_url, init) => {
        const bodyText = String(init?.body || "");
        if (bodyText.includes("UPSTREAM_MARKER")) {
          upstreamCalls += 1;
          if (upstreamCalls === 1) {
            upstreamStarted();
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () => reject(Object.assign(new Error("Paused by user"), { name: "AbortError" }));
              if (init?.signal?.aborted) onAbort();
              else init?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return sseReply("Upstream resumed with steering and finished.");
        }
        downstreamPayload = bodyText;
        return sseReply("Downstream synthesis applied pre-queued steering.");
      },
    },
  });

  try {
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "queued-presteer-and-pause",
      title: "Queued Pre-Steer & Pause DAG",
      objective: "Run upstream then downstream without web search",
      orchestratorBinding: binding,
      createdBy: "test",
      policy: { max_total_agent_runs: 8 },
    });
    const upstream = addAgentDagTask({
      dag,
      name: "上游调研",
      objective: "UPSTREAM_MARKER: collect baseline notes without web search.",
      binding,
      allowedTools: [],
      idempotencyKey: "upstream-pause-node",
    });
    const downstream = addAgentDagTask({
      dag,
      name: "下游汇总",
      objective: "DOWNSTREAM_MARKER: summarize upstream notes without web search.",
      binding,
      dependsOn: [upstream.node.node_id],
      allowedTools: [],
      idempotencyKey: "downstream-queued-node",
    });
    saveAgentDag(dag);
    owner.metadata = { ...owner.metadata, latest_agent_dag_id: dag.dag_id, active_agent_dag_ids: [dag.dag_id] };
    saveSession(owner);

    const firstRunPromise = server.app.locals.runAgentDag("default", dag.dag_id);
    await upstreamEntered;

    // 1. Pre-steer the queued downstream node BEFORE it has ever started or created a child session.
    const preSteerRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(downstream.task.task_id)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instruction: "汇总时务必把核心结论放在最前，附三行执行摘要。",
        context: { focus_override: "高管一页纸摘要风格" },
      }),
    });
    assert.equal(preSteerRes.status, 202);
    assert.equal(getAgentTask("default", downstream.task.task_id)?.status, "queued");

    // 2. Pause ONLY the upstream node via direct task interrupt route.
    const pauseRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(upstream.task.task_id)}/interrupt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "pause", reason: "Paused for user review." }),
    });
    assert.equal(pauseRes.status, 200);
    const pausedOutcome = await firstRunPromise;
    assert.equal(pausedOutcome.status, "waiting_human");
    assert.equal(getAgentTask("default", upstream.task.task_id)?.status, "blocked");

    // 3. Resume the paused upstream node by sending a steering prompt.
    const resumeSteerRes = await fetch(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(dag.dag_id)}/tasks/${encodeURIComponent(upstream.task.task_id)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instruction: "继续完成调研，补充最新口径说明。" }),
    });
    assert.equal(resumeSteerRes.status, 202);

    // Wait for background run triggered by steer to finish the entire DAG.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const current = getAgentDag("default", dag.dag_id);
      if (current && ["completed", "failed", "cancelled"].includes(current.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    const finalDag = getAgentDag("default", dag.dag_id)!;
    assert.equal(finalDag.status, "completed");
    assert.match(downstreamPayload, /汇总时务必把核心结论放在最前/u);
    assert.match(downstreamPayload, /高管一页纸摘要风格/u);
  } finally {
    await server.close();
  }
});

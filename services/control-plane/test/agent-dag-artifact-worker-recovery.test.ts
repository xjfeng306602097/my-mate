import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import { ArtifactWorkerError } from "../src/artifact-worker-runner.js";
import { alignArtifactOutputNameToTaskContract } from "../src/agent-task-file-contract.js";
import { addAgentDagTask, createAgentDag, getAgentDag, listAgentDagGates, listAllAgentDags, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listWorkflowAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { preparedArtifactAction } from "../src/conversation-artifact-recovery.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { artifactWorkerErrorCodeForDag, projectTaskAttention } from "../src/task-attention-projection.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

function setupFixtureAgent() {
  const connection = upsertProviderConnection({
    connection_id: "batch1-artifact-fixture",
    name: "Fixture",
    agent_runtime: "codex",
    provider: "deepseek",
    protocol: "openai-compatible",
    base_url: "https://fixture.invalid",
    models: ["fixture"],
    default_model: "fixture",
    credential_source: "managed",
    api_key: "fixture-key",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "fixture",
    duration_ms: 1,
    model: "fixture",
  });
  upsertAgentDefinition({
    agentId: "batch1-pdf-agent",
    name: "PDF Synthesis Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "fixture",
        allow_runtime_override: false,
      },
      tool_policy: {
        allowed_tools: ["pdf_create", "agent_dependency_result_read"],
        denied_tools: [],
        max_tool_rounds: 8,
      },
    },
  });
  return { connection, binding: createAgentBindingSnapshot({ agentId: "batch1-pdf-agent" }) };
}

test("DAG Artifact Worker preflight blocks before upstream execution when Docker is down, then runs once Docker recovers", { timeout: 30_000 }, async (t) => {
  resetTestRoot();
  const { connection, binding } = setupFixtureAgent();
  const owner = createSession({
    initial_message: "Collect notes and export 四城人口结构对比调研报告.pdf without web search",
    provider_connection_id: connection.connection_id,
    model: "fixture",
  });
  owner.metadata = { ...owner.metadata, autonomy_mode: "autopilot" };
  saveSession(owner);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-dag-preflight-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  registerWorkspaceBinding({
    workspaceId: "default",
    sessionId: owner.session_id,
    desktopInstanceId: "fixture",
    capabilityId: "task",
    rootPath: directory,
    access: "sandbox-write",
    scope: "session",
  });

  let dockerRunning = false;
  let preflightCalls = 0;
  let modelCalls = 0;
  let workerCalls = 0;
  const markdown = "# 四城人口结构对比调研报告\n\n基于上游笔记汇总。\n";
  const server = await startTestServer({
    conversation: {
      fetchImpl: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return new Response(
            `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { content: "上游摘要：整理完成。" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (modelCalls === 2) {
          const call = {
            index: 0,
            id: "render-pdf-preflight",
            type: "function",
            function: {
              name: "pdf_create",
              arguments: JSON.stringify({
                idempotency_key: "preflight-pdf-1",
                output_name: "四城人口结构对比调研报告.pdf",
                title: "四城人口结构对比调研报告",
                content_markdown: markdown,
              }),
            },
          };
          return new Response(
            `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { content: "PDF 已生成。" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
    artifactWorker: {
      preflight: async () => {
        preflightCalls += 1;
        if (!dockerRunning) {
          throw new ArtifactWorkerError("artifact_worker_docker_unavailable", "Docker Desktop is not running.");
        }
      },
      run: async (input) => {
        workerCalls += 1;
        const content = Buffer.from("%PDF-1.4\n% preflight fixture\n%%EOF\n");
        return {
          outputName: input.outputName,
          mimeType: "application/pdf",
          content,
          extractedText: markdown,
          previewPdf: null,
          sha256: createHash("sha256").update(content).digest("hex"),
          workerVersion: "fixture",
          validation: { page_count: 1 },
        };
      },
    },
  });

  try {
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "preflight-docker-down",
      title: "Preflight PDF DAG",
      objective: owner.current_goal!,
      orchestratorBinding: binding,
      createdBy: "test",
      policy: { max_total_agent_runs: 8 },
    });
    const upstream = addAgentDagTask({
      dag,
      name: "上游调研",
      objective: "Return short supplied notes without web search.",
      binding,
      allowedTools: [],
      idempotencyKey: "upstream",
    });
    addAgentDagTask({
      dag,
      name: "PDF 汇总",
      objective: "Export 四城人口结构对比调研报告.pdf from supplied notes without web search.",
      binding,
      dependsOn: [upstream.node.node_id],
      allowedTools: ["pdf_create", "agent_dependency_result_read"],
      expectedOutput: { expected_artifacts: ["四城人口结构对比调研报告.pdf"] },
      idempotencyKey: "pdf-summary",
    });
    saveAgentDag(dag);

    const runner = new AgentDagRunner({
      turnHandler: server.app.locals.streamConversationTurn,
      checkArtifactWorkerAvailability: async () => {
        preflightCalls += 1;
        if (!dockerRunning) {
          throw new ArtifactWorkerError("artifact_worker_docker_unavailable", "Docker Desktop is not running.");
        }
      },
    });

    const paused = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(paused.status, "waiting_human");
    assert.equal(preflightCalls, 1);
    assert.equal(modelCalls, 0, "upstream nodes must not burn tokens when Artifact Worker preflight fails");
    assert.equal(workerCalls, 0);

    const blockedDag = getAgentDag("default", dag.dag_id)!;
    assert.equal(artifactWorkerErrorCodeForDag(blockedDag), "artifact_worker_docker_unavailable");
    const gates = listAgentDagGates("default", dag.dag_id);
    const gate = gates.find((candidate) => candidate.status === "pending")!;
    assert.equal(gate.category, "workspace_runtime");
    assert.match(gate.prompt, /Docker Desktop/u);

    const attention = projectTaskAttention({
      sessionStatus: "waiting_human",
      dagStatus: blockedDag.status,
      dagBlockingReason: blockedDag.blocking_reason,
      artifactWorkerErrorCode: artifactWorkerErrorCodeForDag(blockedDag),
      gates,
    });
    assert.equal(attention.category, "workspace_runtime");
    assert.equal(attention.reason, "artifact_worker_docker_unavailable");
    assert.match(attention.next_action || "", /Docker Desktop/u);

    dockerRunning = true;
    resolveAgentDagGate({
      workspaceId: "default",
      gateId: gate.gate_id,
      approved: true,
      response: { decision: "continue" },
      resolvedBy: "user",
    });
    const completed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(completed.status, "completed");
    assert.equal(workerCalls, 1);
    assert.ok(modelCalls >= 2);
  } finally {
    await server.close();
  }
});

test("Docker outage during pdf_create short-circuits on attempt 1, replays saved draft with zero LLM calls, and aligns filename to contract", { timeout: 30_000 }, async (t) => {
  resetTestRoot();
  const { connection, binding } = setupFixtureAgent();
  const owner = createSession({
    initial_message: "Export 四城人口结构对比调研报告.pdf from supplied notes without web search",
    provider_connection_id: connection.connection_id,
    model: "fixture",
  });
  owner.metadata = { ...owner.metadata, autonomy_mode: "autopilot" };
  saveSession(owner);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-pdf-docker-replay-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  registerWorkspaceBinding({
    workspaceId: "default",
    sessionId: owner.session_id,
    desktopInstanceId: "fixture",
    capabilityId: "task",
    rootPath: directory,
    access: "sandbox-write",
    scope: "session",
  });

  const markdown = "# 四城人口结构对比调研报告\n\n一次性起草，Docker 启动后零重算直接渲染。\n";
  let modelCalls = 0;
  let workerCalls = 0;
  let renderedOutputName: string | null = null;
  let dockerRunning = false;

  const server = await startTestServer({
    conversation: {
      fetchImpl: async () => {
        modelCalls += 1;
        assert.equal(modelCalls, 1, "Docker outage must short-circuit the turn and replay without another model call");
        const call = {
          index: 0,
          id: "render-pdf-alias",
          type: "function",
          function: {
            name: "pdf_create",
            arguments: JSON.stringify({
              idempotency_key: "docker-replay-pdf",
              // Cosmetic prefix mismatch relative to contract `四城人口结构对比调研报告.pdf`.
              output_name: "中国四城人口结构对比调研报告.pdf",
              title: "四城人口结构对比调研报告",
              content_markdown: markdown,
            }),
          },
        };
        return new Response(
          `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
    artifactWorker: {
      run: async (input) => {
        workerCalls += 1;
        if (!dockerRunning) {
          throw new ArtifactWorkerError("artifact_worker_docker_unavailable", "Docker Desktop is not running, so the Artifact Worker could not start.");
        }
        renderedOutputName = input.outputName;
        assert.equal(input.content, markdown);
        const content = Buffer.from("%PDF-1.4\n% replayed fixture\n%%EOF\n");
        return {
          outputName: input.outputName,
          mimeType: "application/pdf",
          content,
          extractedText: markdown,
          previewPdf: null,
          sha256: createHash("sha256").update(content).digest("hex"),
          workerVersion: "fixture",
          validation: { page_count: 1 },
        };
      },
    },
  });

  try {
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "docker-replay-dag",
      title: "Docker Replay DAG",
      objective: owner.current_goal!,
      orchestratorBinding: binding,
      createdBy: "test",
      policy: { max_total_agent_runs: 8 },
    });
    addAgentDagTask({
      dag,
      name: "四城人口结构调研 PDF 汇总",
      objective: "Generate 四城人口结构对比调研报告.pdf from supplied notes without web search.",
      binding,
      allowedTools: ["pdf_create"],
      expectedOutput: { expected_artifacts: ["四城人口结构对比调研报告.pdf"] },
      idempotencyKey: "pdf-node",
    });
    saveAgentDag(dag);

    const runner = new AgentDagRunner({ turnHandler: server.app.locals.streamConversationTurn });
    const paused = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(paused.status, "waiting_human");
    assert.equal(modelCalls, 1, "tool loop must short-circuit after the first Docker outage");
    assert.equal(workerCalls, 1, "pdf_create must not be retried 3 times while Docker is offline");

    const blockedDag = getAgentDag("default", dag.dag_id)!;
    assert.equal(artifactWorkerErrorCodeForDag(blockedDag), "artifact_worker_docker_unavailable");
    const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.status === "pending")!;
    assert.equal(gate.category, "workspace_runtime");
    assert.match(gate.prompt, /Docker Desktop/u);
    assert.match(gate.prompt, /prepared report is saved/iu);

    const priorRun = listWorkflowAgentRuns("default", dag.dag_id)[0]!;
    const savedAction = preparedArtifactAction(priorRun.session_id!);
    assert.ok(savedAction, "failed Docker pdf_create must be recognized as an unexecuted prepared draft");
    assert.equal(savedAction.error_code, "artifact_worker_docker_unavailable");

    // Start Docker Desktop and approve the workspace_runtime Gate.
    dockerRunning = true;
    resolveAgentDagGate({
      workspaceId: "default",
      gateId: gate.gate_id,
      approved: true,
      response: { decision: "continue" },
      resolvedBy: "user",
    });

    const completed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(completed.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)?.nodes.map((n) => n.metadata.completion_contract_issues)));
    assert.equal(modelCalls, 1, "resuming after Docker starts must replay the saved report with zero additional LLM calls");
    assert.equal(workerCalls, 2);
    assert.equal(renderedOutputName, "四城人口结构对比调研报告.pdf", "cosmetic alias must align to the single contract deliverable filename");

    const runs = listWorkflowAgentRuns("default", dag.dag_id);
    assert.ok(runs.some((run) => run.metadata.resumed_artifact_action_id === savedAction.action_id));
    const succeededPdf = listConversationActions(priorRun.session_id!).find(
      (action) => action.tool_name === "pdf_create" && action.status === "succeeded",
    );
    assert.ok(succeededPdf);
    assert.equal(succeededPdf.result?.output_name, "四城人口结构对比调研报告.pdf");
    assert.equal(succeededPdf.result?.contract_aligned_output_name, "四城人口结构对比调研报告.pdf");
    assert.equal(succeededPdf.result?.requested_output_name, "中国四城人口结构对比调研报告.pdf");
  } finally {
    await server.close();
  }
});

test("task attention surfaces Docker outage over a generic completion_contract Gate and filename alignment respects single-target contracts", () => {
  const genericGate = {
    gate_id: "gate-completion",
    workspace_id: "default",
    dag_id: "dag-1",
    node_id: "node-5",
    task_id: "task-5",
    gate_type: "input" as const,
    status: "pending" as const,
    category: "completion_contract",
    prompt: "This step still has unfinished work after 1 attempts. 6 tool calls failed.",
    input_schema: {},
    response: null,
    auto_resume: true,
    created_at: new Date().toISOString(),
    resolved_at: null,
    resolved_by: null,
  };
  const attention = projectTaskAttention({
    sessionStatus: "waiting_human",
    dagStatus: "waiting_human",
    artifactWorkerErrorCode: "artifact_worker_docker_unavailable",
    gates: [genericGate],
  });
  assert.equal(attention.category, "workspace_runtime");
  assert.equal(attention.reason, "artifact_worker_docker_unavailable");
  assert.match(attention.next_action || "", /Start Docker Desktop/u);

  const singleTask = {
    title: "PDF 汇总",
    objective: "生成四城报告",
    acceptance_criteria: [],
    verification_steps: [],
    expected_output: { expected_artifacts: ["四城人口结构对比调研报告.pdf"] },
  };
  assert.deepEqual(
    alignArtifactOutputNameToTaskContract({
      toolName: "pdf_create",
      requestedOutputName: "中国四城人口结构对比调研报告.pdf",
      task: singleTask,
    }),
    { outputName: "四城人口结构对比调研报告.pdf", alignedFrom: "中国四城人口结构对比调研报告.pdf" },
  );
  assert.deepEqual(
    alignArtifactOutputNameToTaskContract({
      toolName: "pdf_create",
      requestedOutputName: "补充版.pdf",
      task: singleTask,
      existingArtifactNames: ["四城人口结构对比调研报告.pdf"],
    }),
    { outputName: "补充版.pdf", alignedFrom: null },
  );
  const multiTask = {
    ...singleTask,
    expected_output: { expected_artifacts: ["报告A.pdf", "报告B.pdf"] },
  };
  assert.deepEqual(
    alignArtifactOutputNameToTaskContract({
      toolName: "pdf_create",
      requestedOutputName: "自定义.pdf",
      task: multiTask,
    }),
    { outputName: "自定义.pdf", alignedFrom: null },
  );
});

test("slow Artifact Worker preflight overlapped by Supervisor ticks settles cleanly to waiting_human without livelock and pauses Autopilot", { timeout: 30_000 }, async (t) => {
  resetTestRoot();
  const { connection, binding } = setupFixtureAgent();
  const owner = createSession({
    initial_message: "Export 四城人口结构对比调研报告.pdf without web search",
    provider_connection_id: connection.connection_id,
    model: "fixture",
  });
  owner.metadata = { ...owner.metadata, autonomy_mode: "autopilot" };
  saveSession(owner);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-dag-preflight-livelock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  registerWorkspaceBinding({
    workspaceId: "default",
    sessionId: owner.session_id,
    desktopInstanceId: "fixture",
    capabilityId: "task",
    rootPath: directory,
    access: "sandbox-write",
    scope: "session",
  });

  let preflightCalls = 0;
  let preflightStarted!: () => void;
  const preflightEntered = new Promise<void>((resolve) => { preflightStarted = resolve; });
  let releasePreflight!: () => void;
  const preflightGate = new Promise<void>((resolve) => { releasePreflight = resolve; });

  const server = await startTestServer({
    conversation: {
      fetchImpl: async () => new Response(
        `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { content: "不应执行" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
    },
    artifactWorker: {
      preflight: async () => {
        preflightCalls += 1;
        preflightStarted();
        await preflightGate;
        throw new ArtifactWorkerError("artifact_worker_docker_unavailable", "Docker Desktop is not running.");
      },
    },
  });

  try {
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "preflight-livelock-repro",
      title: "Preflight Livelock Regression DAG",
      objective: owner.current_goal!,
      orchestratorBinding: binding,
      createdBy: "test",
      policy: { max_total_agent_runs: 8 },
    });
    const upstream = addAgentDagTask({
      dag,
      name: "上游调研",
      objective: "Return short supplied notes without web search.",
      binding,
      allowedTools: [],
      idempotencyKey: "upstream-livelock",
    });
    addAgentDagTask({
      dag,
      name: "PDF 汇总",
      objective: "Export 四城人口结构对比调研报告.pdf without web search.",
      binding,
      dependsOn: [upstream.node.node_id],
      allowedTools: ["pdf_create", "agent_dependency_result_read"],
      expectedOutput: { expected_artifacts: ["四城人口结构对比调研报告.pdf"] },
      idempotencyKey: "pdf-summary-livelock",
    });
    saveAgentDag(dag);
    owner.metadata = { ...owner.metadata, latest_agent_dag_id: dag.dag_id, active_agent_dag_ids: [dag.dag_id] };
    saveSession(owner);

    const runner = new AgentDagRunner({
      turnHandler: server.app.locals.streamConversationTurn,
      checkArtifactWorkerAvailability: async () => {
        preflightCalls += 1;
        preflightStarted();
        await preflightGate;
        throw new ArtifactWorkerError("artifact_worker_docker_unavailable", "Docker Desktop is not running.");
      },
    });
    const supervisor = new AgentDagSupervisor({
      listDags: listAllAgentDags,
      recoverInterrupted: () => [],
      shouldExecute: (candidate) => !runner.isRunning(candidate.dag_id),
      run: (input) => runner.run({ ...input, wakeup: false }),
    });

    // Simulate proposal confirm launching runner.run() outside Supervisor while
    // slow Docker preflight is overlapped by Supervisor ticks AND a spurious wakeup.
    const initialRun = runner.run({ workspaceId: "default", dagId: dag.dag_id });
    await preflightEntered;
    assert.equal(runner.isRunning(dag.dag_id), true);

    const supSummary = supervisor.superviseOnce();
    assert.deepEqual(supSummary.started, [], "Supervisor must skip a DAG already running in AgentDagRunner");
    const nonWakeupProbe = await runner.run({ workspaceId: "default", dagId: dag.dag_id, wakeup: false });
    assert.equal(nonWakeupProbe.already_running, true);
    assert.equal(nonWakeupProbe.wakeup_requested, false);

    // Even if an external caller triggers a wakeup while preflight is running,
    // settling into waiting_human with no resolved gate must NOT loop.
    const spuriousWakeup = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(spuriousWakeup.already_running, true);
    assert.equal(spuriousWakeup.wakeup_requested, true);

    releasePreflight();
    const outcome = await initialRun;
    assert.equal(outcome.status, "waiting_human");

    // Allow any mistakenly scheduled background resume to surface; there must be none.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await supervisor.waitForIdle();

    const settled = getAgentDag("default", dag.dag_id)!;
    assert.equal(settled.status, "waiting_human");
    assert.equal(settled.blocking_reason?.code, "approval_required");
    assert.equal(settled.blocking_reason?.details?.artifact_worker_error_code, "artifact_worker_docker_unavailable");
    assert.equal(settled.lease_fencing_token, 1, "lease_fencing_token must not spin after settling to waiting_human");
    assert.equal(preflightCalls, 1);

    // Subsequent supervisor ticks must ignore the waiting_human DAG.
    assert.deepEqual(supervisor.superviseOnce().started, []);

    // Direct run() on an unchanged waiting_human preflight-blocked DAG must not flap to running or clear blocking_reason.
    const repeatRun = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(repeatRun.status, "waiting_human");
    const afterRepeat = getAgentDag("default", dag.dag_id)!;
    assert.equal(afterRepeat.status, "waiting_human");
    assert.equal(afterRepeat.blocking_reason?.code, "approval_required");
    assert.equal(preflightCalls, 1);

    // Workflow-runs projection must surface current_blocker cleanly.
    const wfRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(owner.session_id)}/workflow-runs`);
    assert.equal(wfRes.status, 200);
    const wfBody = await wfRes.json() as { items: Array<{ status: string; current_blocker: string | null; wait_state?: { category?: string; reason?: string } }> };
    assert.equal(wfBody.items[0]?.status, "waiting_human");
    assert.match(wfBody.items[0]?.current_blocker || "", /Docker Desktop/u);
    assert.equal(wfBody.items[0]?.wait_state?.category, "workspace_runtime");
    assert.equal(wfBody.items[0]?.wait_state?.reason, "artifact_worker_docker_unavailable");

    // Autopilot tick must pause on the pending Agent DAG gate instead of re-invoking performSessionRun.
    const tickRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(owner.session_id)}/autopilot/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(tickRes.status, 200);
    const tickBody = await tickRes.json() as { status: string; last_action: string; pending_gate: string | null; handoff_reason: string | null };
    assert.equal(tickBody.status, "waiting_human");
    assert.equal(tickBody.last_action, "wait_for_human");
    assert.equal(tickBody.pending_gate, "runtime_approval");
    assert.match(tickBody.handoff_reason || "", /Docker Desktop/u);
  } finally {
    await server.close();
  }
});

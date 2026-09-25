import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import {
  addAgentDagTask,
  createAgentDag,
  getAgentDag,
  getAgentTask,
  listAgentDagGates,
  listAgentResults,
  saveAgentDag,
} from "../src/agent-orchestration-store.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getDefaultRelationalRuntimeCapabilities } from "../src/relational-runtime-capabilities.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import type { AgentDagLoopConfig } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

type ScenarioBindings = ReturnType<typeof configureScenarioAgents>;

const PROMPTS = {
  pipeline: "请按需求发现、技术设计、实现、集成验证、独立评审、最终汇总的顺序执行一个持久化任务清单长任务。",
  fanout: "请并行执行产品研究、后端架构、前端交互、安全运维四个专家分支，等待 all-join 后汇总并独立评审。",
  supervisor: "请由根 Supervisor 拆解三个子 DAG，由子 Supervisor 管理 worker，完成后由根 Supervisor 汇总并评审。",
  refinement: "请生成生产可靠性设计，使用受控 repeat_until 评估闭环，最多三次 revision，达到 ready 后独立评审。",
} as const;

function resetScenarioRoot() {
  resetTestRoot();
  process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  delete process.env.MY_MATE_SQLITE_PATH;
  setJsonStorageBackend(createJsonStorageBackend("sqlite"), "fresh_install");
}

function configureScenarioAgents() {
  const connection = upsertProviderConnection({
    connection_id: "multi-scenario-provider",
    name: "Multi Scenario Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://multi-scenario.example",
    models: ["multi-scenario-model"],
    default_model: "multi-scenario-model",
    api_key: "multi-scenario-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: { purpose: "multi-agent-long-task-e2e" },
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "isolated deterministic E2E provider",
    duration_ms: 1,
    model: "multi-scenario-model",
  });

  const agents = [
    ["scenario-main", "Scenario Main", "orchestrator"],
    ["scenario-worker", "Scenario Worker", "worker"],
    ["scenario-specialist", "Scenario Specialist", "specialist"],
    ["scenario-reviewer", "Scenario Reviewer", "reviewer"],
  ] as const;
  for (const [agentId, name, role] of agents) {
    upsertAgentDefinition({
      agentId,
      name,
      createdBy: "multi-agent-long-task-e2e",
      version: {
        role,
        model_policy: {
          deployment_id: null,
          provider_connection_id: connection.connection_id,
          model: "multi-scenario-model",
          allow_runtime_override: false,
        },
        tool_policy: {
          allowed_tools: role === "reviewer" ? ["workspace_read_text"] : ["workspace_read_text", "workspace_search"],
          denied_tools: [],
          max_tool_rounds: 12,
        },
        workspace_policy: { read: true, write: role !== "reviewer", allowed_project_ids: [] },
      },
    });
  }
  const bindings = {
    connection,
    main: createAgentBindingSnapshot({ agentId: "scenario-main" }),
    worker: createAgentBindingSnapshot({ agentId: "scenario-worker" }),
    specialist: createAgentBindingSnapshot({ agentId: "scenario-specialist" }),
    reviewer: createAgentBindingSnapshot({ agentId: "scenario-reviewer" }),
  };
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  const cutover = runRelationalCutover({
    databasePath: path.join(dataDir, "_storage", "control-plane.sqlite3"),
    dataDir,
    targetPhase: "relational_primary",
    updatedBy: "multi-agent-long-task-e2e",
    runtimeCapabilities: getDefaultRelationalRuntimeCapabilities(),
  });
  assert.equal(cutover.domains.length, 5);
  assert.equal(cutover.domains.every((domain) => domain.phase === "relational_primary" && domain.parity.ok), true);
  return bindings;
}

function scenarioSession(title: string, bindings: ScenarioBindings) {
  return createSession({
    title,
    provider_connection_id: bindings.connection.connection_id,
    model: "multi-scenario-model",
    agent_id: bindings.main.agent_id,
  });
}

function taskForSession(sessionId: string) {
  const session = getSession(sessionId);
  const taskId = String(session?.metadata.agent_task_id || "");
  return taskId ? getAgentTask("default", taskId) : null;
}

function taskRole(task: ReturnType<typeof taskForSession>): string {
  return String(task?.binding_snapshot.agent_role || "");
}

function resultMessage(sessionId: string, text: string) {
  return createSessionMessage({ session_id: sessionId, role: "orchestrator", kind: "text", content: { text } });
}

function assertTerminalDag(dagId: string, expectedNodes: number) {
  const dag = getAgentDag("default", dagId)!;
  assert.equal(dag.status, "completed");
  assert.equal(dag.nodes.length, expectedNodes);
  assert.equal(dag.nodes.every((node) => ["completed", "skipped"].includes(node.status)), true);
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId }).some((event) => event.type === "run.completed"));
  return dag;
}

function assertRelationalRestartSnapshot(input: { dagId: string; expectedNodes: number; expectedRuns: number }) {
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  const child = spawnSync(process.execPath, [
    "--experimental-sqlite",
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    `import { getAgentDag } from "./src/agent-orchestration-store.ts";
     import { listAgentDagEvents } from "./src/agent-dag-event-store.ts";
     import { listAgentRuns } from "./src/agent-runtime-store.ts";
     import { getProviderConnection } from "./src/provider-connection-store.ts";
     import { getAgentDefinition } from "./src/agent-runtime-store.ts";
     const dag = getAgentDag("default", ${JSON.stringify(input.dagId)});
     process.stdout.write(JSON.stringify({
       status: dag?.status || null,
       nodes: dag?.nodes.length || 0,
       events: listAgentDagEvents({ workspaceId: "default", dagId: ${JSON.stringify(input.dagId)} }).length,
       runs: listAgentRuns("default").filter((run) => run.workflow_run_id === ${JSON.stringify(input.dagId)}).length,
       provider: getProviderConnection("multi-scenario-provider")?.connection_id || null,
       agent: getAgentDefinition("scenario-main")?.agent_id || null,
     }));`,
  ], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      MY_MATE_DATA_DIR: dataDir,
      MY_MATE_STORAGE_BACKEND: "sqlite",
      MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "node",
    },
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const snapshot = JSON.parse(child.stdout) as Record<string, unknown>;
  assert.deepEqual(snapshot, {
    status: "completed",
    nodes: input.expectedNodes,
    events: snapshot.events,
    runs: snapshot.runs,
    provider: "multi-scenario-provider",
    agent: "scenario-main",
  });
  assert.ok(Number(snapshot.events) > 0);
  assert.equal(Number(snapshot.runs), input.expectedRuns);
}

test("long-task scenario 1: sequential delivery pipeline", async () => {
  resetScenarioRoot();
  const bindings = configureScenarioAgents();
  const session = scenarioSession("Sequential delivery pipeline", bindings);
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "scenario-pipeline",
    title: "Sequential delivery pipeline",
    objective: PROMPTS.pipeline,
    orchestratorBinding: bindings.main,
    policy: { max_concurrency: 1, max_delegation_depth: 2, require_reviewer: true, max_total_agent_runs: 20 },
    createdBy: "multi-agent-long-task-e2e",
  });
  const discovery = addAgentDagTask({ dag, name: "Discovery", objective: "Map requirements and constraints.", binding: bindings.worker, idempotencyKey: "pipeline-discovery" });
  const design = addAgentDagTask({ dag, name: "Design", objective: "Design the persistence and API contract.", binding: bindings.specialist, dependsOn: [discovery.node.node_id], idempotencyKey: "pipeline-design" });
  const implementation = addAgentDagTask({ dag, name: "Implementation", objective: "Implement the feature from the upstream design.", binding: bindings.worker, dependsOn: [design.node.node_id], idempotencyKey: "pipeline-implementation" });
  const verification = addAgentDagTask({ dag, name: "Verification", objective: "Run integration checks and preserve evidence.", binding: bindings.worker, dependsOn: [implementation.node.node_id], idempotencyKey: "pipeline-verification" });
  const review = addAgentDagTask({ dag, name: "Independent review", objective: "Independently review every criterion and return accepted or rejected.", binding: bindings.reviewer, role: "reviewer", kind: "reviewer", dependsOn: [verification.node.node_id], context: { review_task_id: verification.task.task_id }, expectedOutput: { verdict: "string", summary: "string" }, idempotencyKey: "pipeline-review" });
  addAgentDagTask({ dag, name: "Final synthesis", objective: "Summarize the verified delivery without inventing evidence.", binding: bindings.main, dependsOn: [review.node.node_id], idempotencyKey: "pipeline-synthesis" });
  saveAgentDag(dag);

  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const task = taskForSession(input.sessionId);
    const text = taskRole(task) === "reviewer"
      ? JSON.stringify({
          verdict: "accepted",
          summary: "All sequential criteria have durable evidence.",
          criteria: [{ name: "sequential delivery evidence", passed: true, detail: "Every stage completed in dependency order." }],
          issues: [],
          required_revisions: [],
        })
      : `stage-${calls} completed with durable evidence`;
    return { session: getSession(input.sessionId)!, assistantMessage: resultMessage(input.sessionId, text) };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)));
  const completed = assertTerminalDag(dag.dag_id, 6);
  const sequence = (nodeId: string, type: string) => listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).find((event) => event.node_id === nodeId && event.type === type)?.sequence || 0;
  assert.ok(sequence(implementation.node.node_id, "node.started") > sequence(design.node.node_id, "node.completed"));
  assert.ok(sequence(verification.node.node_id, "node.started") > sequence(implementation.node.node_id, "node.completed"));
  assert.equal(completed.nodes.find((node) => node.node_id === review.node.node_id)?.status, "completed");
  assert.equal(calls, 6);
  const persistedRuns = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id).length;
  assert.ok(persistedRuns >= 6);
  assertRelationalRestartSnapshot({ dagId: dag.dag_id, expectedNodes: 6, expectedRuns: persistedRuns });
});

test("long-task scenario 2: parallel specialist fan-out and all-join", async () => {
  resetScenarioRoot();
  const bindings = configureScenarioAgents();
  const session = scenarioSession("Parallel specialist fan-out", bindings);
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "scenario-fanout",
    title: "Parallel specialist fan-out",
    objective: PROMPTS.fanout,
    orchestratorBinding: bindings.main,
    initialState: { items: ["product", "architecture", "frontend", "security"] },
    // Four specialists, one retry, and one reviewer; local combine costs no run.
    policy: { max_concurrency: 4, max_delegation_depth: 2, require_reviewer: true, max_total_agent_runs: 6 },
    createdBy: "multi-agent-long-task-e2e",
  });
  const loop = addAgentDagTask({ dag, name: "Specialist fan-out", objective: "Materialize one specialist branch per domain.", binding: bindings.main, role: "orchestrator", kind: "fanout", idempotencyKey: "fanout-loop" });
  loop.node.metadata = { workflow_config: { loop: { items_path: "items", item_key: "domain", index_key: "domain_index", max_iterations: 4, concurrency: 4 } } };
  const branch = addAgentDagTask({ dag, name: "Specialist analysis", objective: "Return conclusion, evidence, risk, and recommendation for one domain.", binding: bindings.specialist, dependsOn: [loop.node.node_id], retryPolicy: { max_attempts: 2, backoff_seconds: 0 }, idempotencyKey: "fanout-branch" });
  const synthesis = addAgentDagTask({ dag, name: "All-join synthesis", objective: "Join every specialist result and produce one decision report.", binding: bindings.main, role: "orchestrator", kind: "combine", dependsOn: [branch.node.node_id], idempotencyKey: "fanout-synthesis" });
  const review = addAgentDagTask({ dag, name: "Independent review", objective: "Verify every specialist branch is represented.", binding: bindings.reviewer, role: "reviewer", kind: "reviewer", dependsOn: [synthesis.node.node_id], context: { review_task_id: synthesis.task.task_id }, expectedOutput: { verdict: "string", summary: "string" }, idempotencyKey: "fanout-review" });
  dag.edges = [{ edge_id: "fanout-branch-synthesis", from_node_id: branch.node.node_id, from_port: "success", to_node_id: synthesis.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} }];
  saveAgentDag(dag);

  let active = 0;
  let peak = 0;
  const domains: string[] = [];
  const attemptsByDomain = new Map<string, number>();
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    active += 1;
    peak = Math.max(peak, active);
    const task = taskForSession(input.sessionId);
    const fanoutItem = task?.context?.fanout_item;
    const domain = typeof fanoutItem === "string"
      ? fanoutItem
      : fanoutItem && typeof fanoutItem === "object"
        ? String((fanoutItem as { domain?: unknown }).domain || "")
        : "";
    if (domain) domains.push(domain);
    if (domain) attemptsByDomain.set(domain, (attemptsByDomain.get(domain) || 0) + 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    if (domain === "architecture" && attemptsByDomain.get(domain) === 1) {
      throw Object.assign(new Error("synthetic specialist timeout"), { code: "provider_transport_failed" });
    }
    const text = taskRole(task) === "reviewer"
      ? JSON.stringify({
          verdict: "accepted",
          summary: "All four branches are covered.",
          criteria: [{ name: "all-join coverage", passed: true, detail: "Every specialist branch is represented." }],
          issues: [],
          required_revisions: [],
        })
      : JSON.stringify({ conclusion: "complete", evidence: [domain || "all"], risk: "bounded", recommendation: "proceed" });
    return { session: getSession(input.sessionId)!, assistantMessage: resultMessage(input.sessionId, text) };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)));
  const completed = assertTerminalDag(dag.dag_id, 7);
  const dynamic = completed.nodes.filter((node) => (node.metadata.dynamic_fanout as { source_node_id?: string } | undefined)?.source_node_id === loop.node.node_id);
  assert.equal(dynamic.length, 4);
  assert.deepEqual([...new Set(domains)].sort(), ["architecture", "frontend", "product", "security"]);
  assert.deepEqual(Object.fromEntries([...attemptsByDomain.entries()].sort()), {
    architecture: 2,
    frontend: 1,
    product: 1,
    security: 1,
  });
  assert.ok(peak >= 2 && peak <= 4, `expected parallel branch execution with a maximum of four workers, observed peak=${peak}`);
  assert.equal(completed.nodes.find((node) => node.node_id === review.node.node_id)?.status, "completed");
  assert.equal(completed.budget_usage.agent_runs, 6, "local combine provenance must not consume an AgentRun budget slot");
});

test("long-task scenario 3: supervisor hierarchy completes child DAGs before root synthesis", async () => {
  resetScenarioRoot();
  const bindings = configureScenarioAgents();
  const rootSession = scenarioSession("Supervisor hierarchy", bindings);
  const parent = createAgentDag({ workspaceId: "default", sessionId: rootSession.session_id, idempotencyKey: "scenario-supervisor-root", title: "Root supervisor", objective: PROMPTS.supervisor, orchestratorBinding: bindings.main, policy: { max_concurrency: 3, max_delegation_depth: 2, require_reviewer: true }, createdBy: "multi-agent-long-task-e2e" });
  const children = ["api", "frontend", "quality"].map((name) => {
    const childSession = scenarioSession(`Child ${name}`, bindings);
    const child = createAgentDag({ workspaceId: "default", sessionId: childSession.session_id, idempotencyKey: `scenario-supervisor-${name}`, title: `Child ${name}`, objective: `Complete the ${name} sub-delivery.`, orchestratorBinding: bindings.specialist, parentDagId: parent.dag_id, delegationDepth: 1, policy: { max_delegation_depth: 2 }, createdBy: "multi-agent-long-task-e2e" });
    addAgentDagTask({ dag: child, name: `${name} worker`, objective: `Produce durable ${name} evidence.`, binding: bindings.worker, idempotencyKey: `scenario-supervisor-${name}-worker` });
    saveAgentDag(child);
    return child;
  });
  const synthesis = addAgentDagTask({ dag: parent, name: "Root synthesis", objective: "Combine completed child DAG evidence.", binding: bindings.main, idempotencyKey: "scenario-supervisor-synthesis" });
  const review = addAgentDagTask({ dag: parent, name: "Root review", objective: "Review child API, frontend, quality, and root synthesis evidence.", binding: bindings.reviewer, role: "reviewer", kind: "reviewer", dependsOn: [synthesis.node.node_id], context: { review_task_id: synthesis.task.task_id }, expectedOutput: { verdict: "string", summary: "string" }, idempotencyKey: "scenario-supervisor-review" });
  saveAgentDag(parent);

  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const task = taskForSession(input.sessionId);
    const text = taskRole(task) === "reviewer"
      ? JSON.stringify({
          verdict: "accepted",
          summary: "Root and child evidence are complete.",
          criteria: [{ name: "hierarchical delivery evidence", passed: true, detail: "All child DAGs and root synthesis completed." }],
          issues: [],
          required_revisions: [],
        })
      : "child or root supervisor evidence complete";
    return { session: getSession(input.sessionId)!, assistantMessage: resultMessage(input.sessionId, text) };
  } });
  for (const child of children.slice(0, 2)) assert.equal((await runner.run({ workspaceId: "default", dagId: child.dag_id })).status, "completed");
  const takeoverChild = children[2]!;
  const supervisor = new AgentDagSupervisor({
    listDags: () => [getAgentDag("default", takeoverChild.dag_id)!],
    recoverInterrupted: () => [],
    run: ({ workspaceId, dagId }) => runner.run({ workspaceId, dagId }).then(() => undefined),
  });
  const takeover = supervisor.superviseOnce();
  assert.deepEqual(takeover.started, [takeoverChild.dag_id]);
  await supervisor.waitForIdle();
  assert.equal(getAgentDag("default", takeoverChild.dag_id)?.status, "completed");
  const parentOutcome = await runner.run({ workspaceId: "default", dagId: parent.dag_id });
  assert.equal(parentOutcome.status, "completed", JSON.stringify(getAgentDag("default", parent.dag_id)));
  assertTerminalDag(parent.dag_id, 2);
  assert.equal(children.every((child) => child.parent_dag_id === parent.dag_id && child.delegation_depth === 1), true);
  assert.equal(listAgentRuns("default").filter((run) => children.some((child) => run.workflow_run_id === child.dag_id)).length >= 3, true);
  assert.equal(getAgentDag("default", parent.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.status, "completed");
});

test("long-task scenario 4: bounded evaluator refinement loop reaches accepted review", async () => {
  resetScenarioRoot();
  const bindings = configureScenarioAgents();
  const session = scenarioSession("Evaluator refinement loop", bindings);
  const loop: AgentDagLoopConfig = {
    mode: "repeat_until",
    until: { path: "output.ready", operator: "truthy" },
    max_iterations: 3,
    max_tokens: 100_000,
    max_cost_usd: 10,
    max_runtime_seconds: 3_600,
    max_tool_rounds: 30,
    concurrency: 1,
    no_progress_limit: 2,
    repeated_tool_call_limit: 2,
    side_effect_policy: "require_idempotency",
    on_limit: "human_gate",
  };
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "scenario-refinement", title: "Evaluator refinement loop", objective: PROMPTS.refinement, orchestratorBinding: bindings.main, policy: { max_concurrency: 1, max_delegation_depth: 2, require_reviewer: true, max_total_agent_runs: 10 }, createdBy: "multi-agent-long-task-e2e" });
  const refine = addAgentDagTask({ dag, name: "Refine reliability design", objective: "Produce a design and set output.ready only after evaluator criteria pass.", binding: bindings.worker, kind: "repeat_until", loop, idempotencyKey: "scenario-refine-worker" });
  const review = addAgentDagTask({ dag, name: "Independent review", objective: "Review the accepted reliability design and all revision evidence.", binding: bindings.reviewer, role: "reviewer", kind: "reviewer", dependsOn: [refine.node.node_id], context: { review_task_id: refine.task.task_id }, expectedOutput: { verdict: "string", summary: "string" }, idempotencyKey: "scenario-refine-review" });
  saveAgentDag(dag);

  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const task = taskForSession(input.sessionId);
    if (taskRole(task) === "reviewer") return {
      session: getSession(input.sessionId)!,
      assistantMessage: resultMessage(input.sessionId, JSON.stringify({
        verdict: "accepted",
        summary: "Final design satisfies all evaluator criteria.",
        criteria: [{ name: "reliability design readiness", passed: true, detail: "The final revision satisfies the evaluator contract." }],
        issues: [],
        required_revisions: [],
      })),
    };
    calls += 1;
    const output = calls === 1 ? { ready: false, design: "draft", missing: ["capacity boundaries"] } : calls === 2 ? { ready: false, design: "revised", missing: ["degradation policy"] } : { ready: true, design: "production-ready", missing: [] };
    return { session: getSession(input.sessionId)!, assistantMessage: resultMessage(input.sessionId, JSON.stringify(output)) };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)));
  assertTerminalDag(dag.dag_id, 2);
  assert.equal(calls, 3);
  const attempts = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === refine.node.node_id).sort((a, b) => a.attempt - b.attempt);
  assert.deepEqual(attempts.map((run) => run.execution_origin), ["initial", "revision", "revision"]);
  assert.equal(listAgentResults(refine.task.task_id).length >= 3, true);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.status, "completed");
});

test("long-task scenario 4 guardrail: no-progress refinement stops at a durable Human Gate", async () => {
  resetScenarioRoot();
  const bindings = configureScenarioAgents();
  const session = scenarioSession("Evaluator refinement no-progress guardrail", bindings);
  const loop: AgentDagLoopConfig = {
    mode: "repeat_until",
    until: { path: "output.ready", operator: "truthy" },
    max_iterations: 5,
    max_tokens: 100_000,
    max_cost_usd: 10,
    max_runtime_seconds: 3_600,
    max_tool_rounds: 30,
    concurrency: 1,
    no_progress_limit: 1,
    repeated_tool_call_limit: 2,
    side_effect_policy: "require_idempotency",
    on_limit: "human_gate",
  };
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "scenario-refinement-no-progress", title: "Evaluator refinement no-progress guardrail", objective: PROMPTS.refinement, orchestratorBinding: bindings.main, policy: { max_concurrency: 1, max_delegation_depth: 2, require_reviewer: true, max_total_agent_runs: 10 }, createdBy: "multi-agent-long-task-e2e" });
  const refine = addAgentDagTask({ dag, name: "Refine reliability design", objective: "Produce a design and set output.ready only after evaluator criteria pass.", binding: bindings.worker, kind: "repeat_until", loop, idempotencyKey: "scenario-refine-no-progress-worker" });
  const review = addAgentDagTask({ dag, name: "Independent review", objective: "Review the accepted reliability design.", binding: bindings.reviewer, role: "reviewer", kind: "reviewer", dependsOn: [refine.node.node_id], context: { review_task_id: refine.task.task_id }, expectedOutput: { verdict: "string", summary: "string" }, idempotencyKey: "scenario-refine-no-progress-review" });
  saveAgentDag(dag);

  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    return { session: getSession(input.sessionId)!, assistantMessage: resultMessage(input.sessionId, JSON.stringify({ ready: false, design: "unchanged", missing: ["capacity boundaries"] })) };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human");
  assert.equal(calls, 2);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.status, "queued");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === refine.node.node_id);
  assert.equal(gate?.status, "pending");
  const limitEvent = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).find((event) => event.type === "loop.limit.reached");
  assert.equal((limitEvent?.payload as { reason?: string } | undefined)?.reason, "no_progress");
});

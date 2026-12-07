import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-composite-roundtrip-"));
const dataDir = path.join(tempRoot, "data");
const workspaceRoot = path.join(tempRoot, "workspace");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspaceRoot, { recursive: true });
fs.writeFileSync(path.join(workspaceRoot, "README.md"), "# Composite Project\nInitial seed readme.\n", "utf8");

process.env.MY_MATE_DATA_DIR = dataDir;
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "composite-roundtrip-provider-secret-32chars!";
process.env.MY_MATE_PRODUCT_INTELLIGENCE_WATCHDOG = "0";

const [
  { createApp },
  { upsertProviderConnection, recordProviderConnectionVerification },
  { upsertAgentDefinition, listWorkflowAgentRuns },
  { registerWorkspaceBinding },
  { getAgentDag, listAgentDagGates },
  { listTaskCheckpoints },
  { listRuntimeWorkspaceChangeSets },
  { auditWorkflowLifecycle },
  { getAgentDagLease },
] = await Promise.all([
  import("../src/app.js"),
  import("../src/provider-connection-store.js"),
  import("../src/agent-runtime-store.js"),
  import("../src/workspace-binding-store.js"),
  import("../src/agent-orchestration-store.js"),
  import("../src/task-checkpoint-store.js"),
  import("../src/runtime/workspace-change-set.js"),
  import("../src/workflow-lifecycle-audit.js"),
  import("../src/agent-dag-lease-store.js"),
]);

function sseChunk(
  model: string,
  content: string | null,
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>,
) {
  const calls = toolCalls?.map((call, index) => ({
    index,
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  }));
  const payload = {
    model,
    choices: [{
      delta: {
        ...(content !== null ? { content } : {}),
        ...(calls?.length ? { tool_calls: calls } : {}),
      },
      finish_reason: calls?.length ? "tool_calls" : "stop",
    }],
    usage: { prompt_tokens: 120, completion_tokens: 24 },
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function getToolResults(messages: Array<{ role: string; content: unknown }>) {
  return messages.filter((m) => m.role === "tool").map((m) => {
    try { return JSON.parse(String(m.content)); } catch { return m.content; }
  });
}

async function waitFor<T>(fn: () => Promise<T | null> | T | null, label: string, timeoutMs = 25_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastErr = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

test("composite single-agent to multi-agent DAG round-trip completes in one session with steering, gate, reviewer, and clean lifecycle audit", async () => {
  const connectionId = "composite-roundtrip-conn";
  const model = "composite-roundtrip-model";
  const desktopBridgeToken = "composite-roundtrip-desktop-bridge-token";

  upsertProviderConnection({
    connection_id: connectionId,
    name: "Composite Roundtrip Provider",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "openai-compatible",
    base_url: "https://composite-roundtrip.invalid",
    models: [model],
    default_model: model,
    max_input_tokens: 32_768,
    max_output_tokens: 4_096,
    max_tool_rounds: 12,
    credential_source: "managed",
    api_key: "composite-roundtrip-api-key",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connectionId, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "Composite deterministic fixture",
    duration_ms: 1,
    model,
  });

  function registerAgent(
    id: string,
    name: string,
    role: "orchestrator" | "specialist" | "reviewer",
    tools: string[],
    write: boolean,
  ) {
    upsertAgentDefinition({
      agentId: id,
      name,
      description: name,
      createdBy: "composite-roundtrip-e2e",
      version: {
        role,
        system_prompt: `You are ${name}.`,
        model_policy: {
          deployment_id: null,
          provider_connection_id: connectionId,
          model,
          allow_runtime_override: false,
        },
        tool_policy: {
          allowed_tools: tools,
          denied_tools: [],
          max_tool_rounds: 8,
        },
        workspace_policy: {
          read: true,
          write,
          allowed_project_ids: [],
        },
        autonomy_ceiling: "autopilot",
        runtime_policy: { runtime: "native", sandbox: "auto", timeout_seconds: 600 },
      },
    });
  }

  registerAgent("comp-orch", "Composite Orchestrator", "orchestrator", [
    "tool_search", "dag_propose", "dag_status", "dag_run", "agent_list",
    "workspace_list", "workspace_read_text", "workspace_apply_operations",
  ], true);
  registerAgent("comp-backend", "Backend Specialist", "specialist", [
    "workspace_list", "workspace_read_text", "workspace_apply_operations",
  ], true);
  registerAgent("comp-tester", "Test Specialist", "specialist", [
    "workspace_list", "workspace_read_text", "workspace_apply_operations",
  ], true);
  registerAgent("comp-reviewer", "Independent Reviewer", "reviewer", [
    "workspace_list", "workspace_read_text",
  ], false);

  const telemetry: {
    singleStage1Calls: number;
    multiStage2Calls: number;
    backendCalls: number;
    backendSteeredPayloadSeen: boolean;
    backendSteeredContextSeen: boolean;
    testerCalls: number;
    reviewerCalls: number;
    reviewerSawHealthEndpoint: boolean;
    synthesisCalls: number;
    coordinationCalls: number;
    followupCalls: number;
    followupOfferedTools: string[];
    followupToolChoice: unknown;
  } = {
    singleStage1Calls: 0,
    multiStage2Calls: 0,
    backendCalls: 0,
    backendSteeredPayloadSeen: false,
    backendSteeredContextSeen: false,
    testerCalls: 0,
    reviewerCalls: 0,
    reviewerSawHealthEndpoint: false,
    synthesisCalls: 0,
    coordinationCalls: 0,
    followupCalls: 0,
    followupOfferedTools: [],
    followupToolChoice: null,
  };

  let signalBackendEntered!: () => void;
  const backendEntered = new Promise<void>((resolve) => { signalBackendEntered = resolve; });
  let releaseTester!: () => void;
  const testerHold = new Promise<void>((resolve) => { releaseTester = resolve; });
  let signalTesterEntered!: () => void;
  const testerEntered = new Promise<void>((resolve) => { signalTesterEntered = resolve; });

  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as {
      messages?: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
      tool_choice?: unknown;
    };
    const messages = body.messages || [];
    const allText = messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    const latestUser = [...messages].reverse().find((m) => m.role === "user");
    const latestUserText = typeof latestUser?.content === "string" ? latestUser.content : JSON.stringify(latestUser?.content || "");
    const offered = (body.tools || []).map((t) => t.function?.name || "");
    const results = getToolResults(messages);

    if (latestUserText.includes("SINGLE_FOLLOWUP")) {
      telemetry.followupCalls += 1;
      telemetry.followupOfferedTools = offered;
      telemetry.followupToolChoice = body.tool_choice ?? null;
      return sseChunk(model, "SINGLE_FOLLOWUP_OK: The /health handler returns { ok: true, status: 200 }.");
    }
    if (allText.includes("Act as the Main Agent completing a multi-Agent task")) {
      telemetry.synthesisCalls += 1;
      return sseChunk(model, "COMPOSITE_FINAL_DELIVERY: Single-agent spec, parallel steered backend + test, human gate, and independent review all completed cleanly.");
    }
    if (allText.includes("Act as the Main Agent coordinating the existing DAG at a node outcome boundary")) {
      telemetry.coordinationCalls += 1;
      return sseChunk(model, "Recorded node boundary; continuing workflow according to DAG dependencies.");
    }

    if (allText.includes("CHILD_BACKEND_NODE")) {
      telemetry.backendCalls += 1;
      if (telemetry.backendCalls === 1) {
        signalBackendEntered();
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("Aborted by steering"), { name: "AbortError" }));
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (allText.includes("STEER_ADD_HEALTH_ENDPOINT")) telemetry.backendSteeredPayloadSeen = true;
      if (allText.includes("docs/spec.md")) telemetry.backendSteeredContextSeen = true;
      const isWriteResult = (r: Record<string, unknown>) =>
        r?.ok === true && (Array.isArray(r?.applied) || Array.isArray(r?.operations) || Array.isArray(r?.changed_paths) || typeof r?.change_set_id === "string" || typeof r?.transaction_id === "string");
      if (results.some(isWriteResult)) {
        return sseChunk(model, JSON.stringify({ backend_summary: "Implemented src/api.js with /health per steering.", files: ["src/api.js"] }));
      }
      return sseChunk(model, null, [{
        id: `be-write-${telemetry.backendCalls}`,
        name: "workspace_apply_operations",
        args: {
          idempotency_key: "comp-backend-write",
          operations: [{
            kind: "write",
            path: "src/api.js",
            content: 'export function handleRequest(path) {\n  if (path === "/health") return { ok: true, status: 200 };\n  return { ok: true, items: [] };\n}\n',
          }],
        },
      }]);
    }

    if (allText.includes("CHILD_TEST_NODE")) {
      telemetry.testerCalls += 1;
      if (telemetry.testerCalls === 1) {
        signalTesterEntered();
        await testerHold;
        return sseChunk(model, null, [{
          id: "test-write-1",
          name: "workspace_apply_operations",
          args: {
            idempotency_key: "comp-test-write",
            operations: [{
              kind: "write",
              path: "tests/api.test.js",
              content: 'import assert from "node:assert/strict";\nimport { handleRequest } from "../src/api.js";\nassert.equal(handleRequest("/health").ok, true);\n',
            }],
          },
        }]);
      }
      return sseChunk(model, JSON.stringify({ test_summary: "Added tests/api.test.js", files: ["tests/api.test.js"] }));
    }

    if (allText.includes("CHILD_REVIEWER_NODE")) {
      telemetry.reviewerCalls += 1;
      if (telemetry.reviewerCalls === 1) {
        return sseChunk(model, null, [
          { id: "rev-read-1", name: "workspace_read_text", args: { path: "src/api.js" } },
          { id: "rev-read-2", name: "workspace_read_text", args: { path: "tests/api.test.js" } },
        ]);
      }
      if (allText.includes("/health")) telemetry.reviewerSawHealthEndpoint = true;
      return sseChunk(model, JSON.stringify({
        verdict: "accepted",
        summary: "Verified src/api.js (/health present from steering) and tests/api.test.js.",
        criteria: [
          { name: "backend_implemented", passed: true, detail: "Verified GET /health in src/api.js" },
          { name: "tests_present", passed: true, detail: "Verified tests/api.test.js covers /health" },
        ],
        issues: [],
        required_revisions: [],
      }));
    }

    if (allText.includes("MULTI_STAGE_2") && !allText.includes("SINGLE_FOLLOWUP")) {
      telemetry.multiStage2Calls += 1;
      const propErr = results.find((r) => r?.ok === false && r?.code !== "tool_not_found");
      if (propErr) return sseChunk(model, `DAG_PROPOSE_ERROR: ${JSON.stringify(propErr)}`);
      if (results.some((r) => r?.ok === true && r?.proposal?.proposal_id)) {
        return sseChunk(model, "MULTI_STAGE_2_PROPOSED: Created composite DAG proposal awaiting confirmation.");
      }
      if (!offered.includes("dag_propose")) {
        return sseChunk(model, null, [{ id: `search-dag-${telemetry.multiStage2Calls}`, name: "tool_search", args: { query: "+dag_propose", limit: 1 } }]);
      }
      return sseChunk(model, null, [{
        id: `propose-dag-${telemetry.multiStage2Calls}`,
        name: "dag_propose",
        args: {
          title: "Composite Feature Delivery DAG",
          objective: "Parallel Backend + Test implementation, human approval gate, and independent reviewer.",
          idempotency_key: "comp-dag-proposal-1",
          risk_level: "medium",
          policy: { max_concurrency: 2, max_total_agent_runs: 10, max_total_tool_rounds: 32, require_reviewer: true },
          nodes: [
            {
              node_id: "backend_worker",
              name: "Backend Worker",
              kind: "agent_task",
              objective: "CHILD_BACKEND_NODE: Write src/api.js in the shared workspace.",
              agent_id: "comp-backend",
              role: "specialist",
              depends_on: [],
              allowed_tools: ["workspace_read_text", "workspace_apply_operations"],
              autonomy_mode: "autopilot",
              max_tool_rounds: 6,
            },
            {
              node_id: "test_worker",
              name: "Test Worker",
              kind: "agent_task",
              objective: "CHILD_TEST_NODE: Write tests/api.test.js in the shared workspace.",
              agent_id: "comp-tester",
              role: "specialist",
              depends_on: [],
              allowed_tools: ["workspace_read_text", "workspace_apply_operations"],
              autonomy_mode: "autopilot",
              max_tool_rounds: 6,
            },
            {
              node_id: "human_gate",
              name: "Human Approval Gate",
              kind: "human_gate",
              objective: "Approve parallel Backend and Test outputs before independent review.",
              depends_on: ["backend_worker", "test_worker"],
              join_policy: "all",
              human_gate: {
                gate_type: "approval",
                prompt: "Approve parallel implementation outputs before running Reviewer?",
                auto_resume: true,
              },
            },
            {
              node_id: "reviewer",
              name: "Independent Reviewer",
              kind: "reviewer",
              objective: "CHILD_REVIEWER_NODE: Read src/api.js and tests/api.test.js and return an accepted JSON verdict.",
              agent_id: "comp-reviewer",
              role: "reviewer",
              depends_on: ["human_gate"],
              join_policy: "all",
              allowed_tools: ["workspace_read_text"],
              autonomy_mode: "review_first",
              max_tool_rounds: 6,
            },
          ],
        },
      }]);
    }

    if (allText.includes("SINGLE_STAGE_1") && !allText.includes("MULTI_STAGE_2")) {
      telemetry.singleStage1Calls += 1;
      if (!offered.includes("workspace_read_text") || !offered.includes("workspace_apply_operations")) {
        return sseChunk(model, null, [{ id: `search-ws-${telemetry.singleStage1Calls}`, name: "tool_search", args: { query: "+workspace_read_text +workspace_apply_operations", limit: 4 } }]);
      }
      const readDone = results.some((r) => typeof r?.content === "string" && r.content.includes("Composite Project"));
      const writeDone = results.some((r) => r?.ok === true && (Array.isArray(r?.applied) || Array.isArray(r?.operations) || Array.isArray(r?.changed_paths) || typeof r?.change_set_id === "string" || typeof r?.transaction_id === "string"));
      if (!readDone) {
        return sseChunk(model, null, [{ id: "s1-read", name: "workspace_read_text", args: { path: "README.md" } }]);
      }
      if (!writeDone) {
        return sseChunk(model, null, [{
          id: "s1-write",
          name: "workspace_apply_operations",
          args: {
            idempotency_key: "comp-single-spec-write",
            operations: [{ kind: "write", path: "docs/spec.md", content: "# API Spec\nGET /health\n" }],
          },
        }]);
      }
      return sseChunk(model, "SINGLE_STAGE_1_OK: Read README.md and staged docs/spec.md in the sandbox.");
    }

    throw new Error(`Unexpected prompt in composite roundtrip E2E: ${latestUserText.slice(0, 180)}`);
  };

  const app = createApp({
    conversation: { fetchImpl },
    productIntelligenceWatchdog: false,
    desktopBridgeToken,
    security: { allowDevelopmentIdentity: true },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(pathname: string, init: RequestInit = {}) {
    const res = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-my-mate-workspace-id": "default",
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, body: text ? JSON.parse(text) : null };
  }

  try {
    // Stage 1: Single-Agent read + sandbox write + Desktop apply boundary
    const created = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        title: "Composite Single-to-Multi Roundtrip",
        provider_connection_id: connectionId,
        model,
        agent_id: "comp-orch",
        agent_binding_mode: "pinned",
        autonomy_mode: "autopilot",
      }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const sessionId = created.body.session.session_id as string;

    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId,
      desktopInstanceId: "composite-roundtrip",
      capabilityId: "composite-roundtrip-cap",
      rootPath: workspaceRoot,
      displayName: "Composite Workspace",
      access: "sandbox-write",
      scope: "session",
    });

    const turn1 = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "SINGLE_STAGE_1: Inspect README.md and write docs/spec.md into the workspace." }),
    });
    assert.equal(turn1.status, 201, JSON.stringify(turn1.body));
    assert.equal(fs.existsSync(path.join(workspaceRoot, "docs/spec.md")), false, "Sandbox write must not touch disk before Apply");

    const cs1List = await api("/api/runtime/workspace-change-sets");
    const cs1 = (cs1List.body.items || []).find((c: { session_id?: string; status?: string }) => c.session_id === sessionId && c.status === "pending");
    assert.ok(cs1, "Expected Stage 1 pending change set");

    // Public /apply must enforce desktop_apply_required (409)
    const cs1PublicBlocked = await api(`/api/runtime/workspace-change-sets/${encodeURIComponent(cs1.change_set_id)}/apply`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(cs1PublicBlocked.status, 409, `Expected 409 on public /apply, got ${cs1PublicBlocked.status}`);
    assert.equal(cs1PublicBlocked.body?.code, "desktop_apply_required");

    // Desktop bridge /apply settles disk and clears waiting_human session lock
    const cs1DesktopApply = await api(`/api/internal/desktop/workspace-change-sets/${encodeURIComponent(cs1.change_set_id)}/apply`, {
      method: "POST",
      headers: { authorization: `Bearer ${desktopBridgeToken}` },
      body: JSON.stringify({
        confirmed_by: "desktop-user",
        desktop_instance_id: "composite-roundtrip",
        capability_id: "composite-roundtrip-cap",
      }),
    });
    assert.equal(cs1DesktopApply.status, 200, JSON.stringify(cs1DesktopApply.body));
    assert.match(fs.readFileSync(path.join(workspaceRoot, "docs/spec.md"), "utf8"), /GET \/health/);

    // Stage 2: Promote the EXACT SAME session to Multi-Agent DAG Proposal & Confirm (no Turn 1 settled-file bleed)
    const routeSwitch = await api(`/api/sessions/${encodeURIComponent(sessionId)}/execution-route`, {
      method: "PUT",
      body: JSON.stringify({ mode: "workflow", source: "user" }),
    });
    assert.equal(routeSwitch.status, 200, JSON.stringify(routeSwitch.body));

    const turn2 = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        content: "MULTI_STAGE_2: Please plan a multi-agent DAG workflow (Backend Worker + Test Worker in parallel -> Human Approval Gate -> Independent Reviewer). Wait for my confirmation before running.",
      }),
    });
    assert.equal(turn2.status, 201, JSON.stringify(turn2.body));

    const proposalsRes = await api(`/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`);
    const proposal = (proposalsRes.body.items || []).find((p: { status: string }) => p.status === "review_ready");
    assert.ok(proposal, `Expected same-session review_ready proposal without Turn 1 bleed, got: ${JSON.stringify(proposalsRes.body)}`);

    const confirmRes = await api(`/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals/${encodeURIComponent(proposal.proposal_id)}/confirm`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(confirmRes.ok, true, JSON.stringify(confirmRes.body));
    const dagId = confirmRes.body.agent_dag?.dag_id || confirmRes.body.dag?.dag_id || confirmRes.body.proposal?.compiled_agent_dag_id;
    assert.ok(dagId);

    // Stage 3: Parallel fan-out + mid-flight interrupt_now steering + completed-node 409 guard
    const runPromise = api(`/api/agent-dags/${encodeURIComponent(dagId)}/run`, { method: "POST", body: JSON.stringify({}) });
    await Promise.all([backendEntered, testerEntered]);

    const runningDag = getAgentDag("default", dagId)!;
    const backendNode = runningDag.nodes.find((n) => n.name === "Backend Worker")!;
    const testerNode = runningDag.nodes.find((n) => n.name === "Test Worker")!;
    assert.ok(backendNode.task_id && testerNode.task_id);

    releaseTester();

    const steerRes = await api(`/api/agent-dags/${encodeURIComponent(dagId)}/tasks/${encodeURIComponent(backendNode.task_id)}/steer`, {
      method: "POST",
      body: JSON.stringify({
        mode: "interrupt_now",
        instruction: "STEER_ADD_HEALTH_ENDPOINT: Include GET /health handler in src/api.js.",
        context: { focus_override: "Add /health endpoint", workspace_paths: ["docs/spec.md"] },
      }),
    });
    assert.equal(steerRes.status, 202, JSON.stringify(steerRes.body));

    await runPromise;
    await waitFor(() => {
      const d = getAgentDag("default", dagId);
      return d && d.status === "waiting_human" ? d : null;
    }, "DAG waiting at human_gate");

    const pendingGate = listAgentDagGates("default", dagId).find((g) => g.status === "pending");
    assert.ok(pendingGate, "Expected pending human gate");
    assert.equal(telemetry.reviewerCalls, 0, "Reviewer must not run before gate approval");
    assert.equal(telemetry.backendSteeredPayloadSeen, true, "Steered Attempt 2 must receive instruction");
    assert.equal(telemetry.backendSteeredContextSeen, true, "Steered Attempt 2 must receive workspace_paths context");

    const terminalSteerRes = await api(`/api/agent-dags/${encodeURIComponent(dagId)}/tasks/${encodeURIComponent(testerNode.task_id)}/steer`, {
      method: "POST",
      body: JSON.stringify({ mode: "next_round", instruction: "Too late" }),
    });
    assert.equal(terminalSteerRes.status, 409, "Completed node must reject mid-flight steering with 409");

    const backendRuns = listWorkflowAgentRuns("default", dagId)
      .filter((r) => r.node_run_id === backendNode.node_id)
      .sort((a, b) => a.attempt - b.attempt);
    assert.equal(backendRuns.length, 2);
    assert.equal(backendRuns[0].error_code, "subagent_steering_interrupt");
    assert.equal(backendRuns[1].session_id, backendRuns[0].session_id, "Steered attempt must reuse child session");

    // Stage 4 & 5: Human Gate approve -> auto-resume -> Independent Reviewer -> Single Parent Synthesis
    const approveRes = await api(`/api/agent-dags/${encodeURIComponent(dagId)}/gates/${encodeURIComponent(pendingGate.gate_id)}/resolve`, {
      method: "POST",
      body: JSON.stringify({ approved: true, response: { note: "Approved in composite roundtrip E2E" } }),
    });
    assert.equal(approveRes.ok, true, JSON.stringify(approveRes.body));
    assert.equal(approveRes.body.auto_resume_started, true);

    const completedDag = await waitFor(() => {
      const d = getAgentDag("default", dagId);
      return d && d.status === "completed" ? d : null;
    }, "DAG completion after gate approval");
    assert.equal(telemetry.reviewerSawHealthEndpoint, true, "Reviewer must inspect steered /health code in shared sandbox");

    const delivered = await waitFor(async () => {
      const msgs = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=50`);
      const found = (msgs.body.items || []).filter((m: { content?: { text?: string } }) =>
        String(m.content?.text || "").includes("COMPOSITE_FINAL_DELIVERY"));
      return found.length >= 1 ? found : null;
    }, "parent session final delivery message");
    assert.equal(delivered.length, 1, "Parent session must receive exactly one final synthesis delivery");

    // Stage 6: Apply Multi-Agent Change Set via Desktop bridge & verify real disk
    const csListAfter = await api("/api/runtime/workspace-change-sets");
    const pendingAfter = (csListAfter.body.items || []).filter((c: { session_id?: string; status?: string }) =>
      c.session_id === sessionId && c.status === "pending");
    assert.ok(pendingAfter.length >= 1, "Expected pending workspace change set from DAG execution");
    for (const cs of pendingAfter) {
      const applyRes = await api(`/api/internal/desktop/workspace-change-sets/${encodeURIComponent(cs.change_set_id)}/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${desktopBridgeToken}` },
        body: JSON.stringify({
          confirmed_by: "desktop-user",
          desktop_instance_id: "composite-roundtrip",
          capability_id: "composite-roundtrip-cap",
        }),
      });
      assert.equal(applyRes.status, 200, JSON.stringify(applyRes.body));
    }
    assert.match(fs.readFileSync(path.join(workspaceRoot, "src/api.js"), "utf8"), /path === "\/health"/);
    assert.match(fs.readFileSync(path.join(workspaceRoot, "tests/api.test.js"), "utf8"), /handleRequest\("\/health"\)/);

    // Stage 7: Post-DAG single-agent direct follow-up without forcing dag_propose
    const turn3 = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "SINGLE_FOLLOWUP: Explain how the /health handler works in src/api.js." }),
    });
    assert.equal(turn3.status, 201, JSON.stringify(turn3.body));
    assert.equal(telemetry.followupCalls, 1);
    assert.notEqual(
      JSON.stringify(telemetry.followupToolChoice || ""),
      JSON.stringify({ type: "function", function: { name: "dag_propose" } }),
      "Post-DAG follow-up must not force dag_propose",
    );
    assert.equal(getAgentDag("default", dagId)?.status, "completed");

    // Stage 8: Workflow Lifecycle Invariant Audit
    const audit = auditWorkflowLifecycle({
      rootDag: completedDag,
      dags: [completedDag],
      agentRuns: listWorkflowAgentRuns("default", dagId),
      gates: listAgentDagGates("default", dagId),
      leases: [getAgentDagLease("default", dagId)],
      changeSets: listRuntimeWorkspaceChangeSets().filter((c) => c.session_id === sessionId),
      checkpoints: listTaskCheckpoints(sessionId),
    });
    assert.equal(audit.valid, true, `Workflow lifecycle audit failed: ${JSON.stringify(audit.issues)}`);
    assert.deepEqual(audit.issues, []);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});

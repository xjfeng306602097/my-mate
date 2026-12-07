import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import http from "node:http";
import WebSocket from "ws";
import { createApp } from "../src/app.js";
import { ConversationWebSocketHub } from "../src/conversation-websocket.js";
import {
  addAgentDagTask,
  createAgentDag,
  createAgentDagGate,
  getAgentDag,
  listAgentDagGates,
  resolveAgentDagGate,
  saveAgentDag,
} from "../src/agent-orchestration-store.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import { hasActionableWaitingHumanWakeup } from "../src/agent-dag-gates.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createDagProposal, saveDagProposal } from "../src/dag-proposal-store.js";
import { executeConversationTool, scheduledConversationToolNames } from "../src/conversation-tools.js";
import {
  applyConversationWorkspaceOperations,
  conversationChangeSetUpdating,
  finalizeConversationCodingTransaction,
  getConversationCodingTransaction,
} from "../src/conversation-coding-workspace.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { postJson, resetTestRoot, startTestServer, withSyntheticProviderToolProbe } from "./helpers.js";

function setupFixtureProvider(connectionId = "batch-a-conn", model = "batch-a-model") {
  upsertProviderConnection({
    connection_id: connectionId,
    name: "Batch A Fixture",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "openai-compatible",
    base_url: "https://batch-a.invalid",
    models: [model],
    default_model: model,
    credential_source: "managed",
    api_key: "batch-a-secret-key-123456",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connectionId, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "batch-a fixture",
    duration_ms: 1,
    model,
  });
  upsertAgentDefinition({
    agentId: "batch-a-agent",
    name: "Batch A Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connectionId,
        model,
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 6 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return { connectionId, model, binding: createAgentBindingSnapshot({ agentId: "batch-a-agent" }) };
}

function createTempGitRepo(): { repoRoot: string; cleanup: () => void } {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-batch-a-git-"));
  const runGit = (...args: string[]) => execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  runGit("init", "-q");
  runGit("config", "user.name", "Batch A");
  runGit("config", "user.email", "batch-a@example.com");
  runGit("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# Batch A Repo\n", "utf8");
  runGit("add", "README.md");
  runGit("commit", "-q", "-m", "init");
  return {
    repoRoot,
    cleanup: () => fs.rmSync(repoRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }),
  };
}

test("P0-1: workspace_git_worktree mutations enforce sandbox-write, Desktop approval, workspace_policy.write, and T2 schedule ceiling", async () => {
  resetTestRoot();
  assert.equal(
    scheduledConversationToolNames("default", "assisted").includes("workspace_git_worktree"),
    false,
    "workspace_git_worktree must be T2 and excluded from assisted schedules",
  );
  assert.equal(
    scheduledConversationToolNames("default", "review_first").includes("workspace_git_worktree"),
    false,
    "workspace_git_worktree must be excluded from review_first schedules",
  );

  const { repoRoot, cleanup } = createTempGitRepo();
  try {
    const { connectionId, model, binding } = setupFixtureProvider();
    const session = createSession({
      title: "Read-only worktree guard",
      provider_connection_id: connectionId,
      model,
    });
    session.metadata = {
      ...session.metadata,
      autonomy_mode: "review_first",
      agent_binding_snapshot: binding, // workspace_policy.write === false
    };
    saveSession(session);

    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId: session.session_id,
      desktopInstanceId: "batch-a-desktop",
      capabilityId: "batch-a-ro-cap",
      rootPath: repoRoot,
      displayName: "RO Repo",
      access: "snapshot-read",
      scope: "session",
    });

    // Mutating worktree command must be blocked without Desktop approval / write grant.
    const createRes = await executeConversationTool({
      session,
      call: {
        id: "wt-create-blocked",
        name: "workspace_git_worktree",
        arguments: { command: "create", name: "rogue-wt", branch: "rogue-branch" },
      },
      allowedToolNames: ["workspace_git_worktree"],
    });
    assert.equal(createRes.is_error, true);
    assert.ok(
      ["desktop_approval_unavailable", "desktop_workspace_authorization_unavailable", "workspace_scope_denied", "workspace_write_not_authorized"].includes(String(createRes.content.code)),
      `Unexpected error code: ${JSON.stringify(createRes.content)}`,
    );

    // Confirm no rogue git branch was created on host.
    const branches = execFileSync("git", ["branch", "--list", "rogue-branch"], { cwd: repoRoot, encoding: "utf8" }).trim();
    assert.equal(branches, "");

    // Even with autopilot + sandbox-write binding, workspace_policy.write=false must still deny mutation.
    session.metadata = { ...session.metadata, autonomy_mode: "autopilot" };
    saveSession(session);
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId: session.session_id,
      desktopInstanceId: "batch-a-desktop",
      capabilityId: "batch-a-rw-cap",
      rootPath: repoRoot,
      displayName: "RW Repo",
      access: "sandbox-write",
      scope: "session",
    });
    const policyDenied = await executeConversationTool({
      session,
      call: {
        id: "wt-policy-denied",
        name: "workspace_git_worktree",
        arguments: { command: "create", name: "rogue-wt-2", branch: "rogue-branch-2" },
      },
      allowedToolNames: ["workspace_git_worktree"],
    });
    assert.equal(policyDenied.is_error, true);
    assert.equal(policyDenied.content.code, "workspace_scope_denied");

    // Read-only list command remains allowed when workspace_policy.read=true.
    const listRes = await executeConversationTool({
      session,
      call: {
        id: "wt-list-ok",
        name: "workspace_git_worktree",
        arguments: { command: "list" },
      },
      allowedToolNames: ["workspace_git_worktree"],
    });
    assert.equal(listRes.is_error, false, JSON.stringify(listRes.content));
  } finally {
    cleanup();
  }
});

test("P0-2 & P1-2: Supervisor wakes approved waiting_human DAGs and /run rejects prop_ alias when gate is pending", async () => {
  resetTestRoot();
  const { connectionId, model, binding } = setupFixtureProvider();
  const server = await startTestServer({
    conversation: {
      fetchImpl: withSyntheticProviderToolProbe(async () => new Response(
        `data: ${JSON.stringify({ model, choices: [{ delta: { content: "Downstream completed after supervisor wakeup." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      )),
    },
  });

  try {
    const owner = createSession({
      title: "Supervisor Gate Wakeup E2E",
      provider_connection_id: connectionId,
      model,
    });
    saveSession(owner);

    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: owner.session_id,
      idempotencyKey: "batch-a-gate-wakeup",
      title: "Gate Wakeup DAG",
      objective: "Pause at human gate then wake via supervisor after approval.",
      orchestratorBinding: binding,
      createdBy: "test",
    });
    const gateNode = addAgentDagTask({
      dag,
      name: "Approval Gate",
      objective: "Approve to continue.",
      binding,
      kind: "human_gate",
      humanGate: { gate_type: "approval", prompt: "Approve continuation?", input_schema: {}, auto_resume: true },
      idempotencyKey: "gate-node",
    });
    const workerNode = addAgentDagTask({
      dag,
      name: "Downstream Worker",
      objective: "Complete after gate approval.",
      binding,
      kind: "agent_task",
      dependsOn: [gateNode.node.node_id],
      allowedTools: [],
      idempotencyKey: "worker-node",
    });
    saveAgentDag(dag);

    // Link a confirmed proposal with prop_... alias so we can test P1-2.
    const proposal = createDagProposal({
      missionId: owner.session_id,
      sessionId: owner.session_id,
      orchestratorAgentId: binding.agent_id,
      sourceMessageId: null,
      sourceRevision: null,
      sourceOption: null,
      title: "Gate Wakeup Proposal",
      summary: dag.objective,
      missionSpecContract: null,
      plannerContext: {
        provider_id: connectionId,
        model,
        orchestrator_agent_id: binding.agent_id,
        system_prompt_summary: null,
        fallback_used: false,
        fallback_reason: null,
      },
      dagDraft: {},
      routeCompare: null,
    });
    proposal.status = "confirmed";
    proposal.confirmed_at = new Date().toISOString();
    proposal.confirmed_by = "test";
    proposal.compiled_agent_dag_id = dag.dag_id;
    saveDagProposal(proposal);

    // First run pauses at the human gate (waiting_human + pending gate).
    await server.app.locals.runAgentDag("default", dag.dag_id);
    const waiting = getAgentDag("default", dag.dag_id)!;
    assert.equal(waiting.status, "waiting_human");
    const gates = listAgentDagGates("default", dag.dag_id);
    assert.equal(gates.length, 1);
    assert.equal(gates[0]!.status, "pending");

    // P1-2: Calling /run with the prop_... alias MUST return 409 while the gate is pending.
    const propRunRes = await postJson(`${server.baseUrl}/api/agent-dags/${encodeURIComponent(proposal.proposal_id)}/run`, {});
    assert.equal(propRunRes.status, 409, `Expected 409 on prop alias run, got ${propRunRes.status}: ${JSON.stringify(propRunRes.body)}`);
    assert.equal(propRunRes.body.code, "agent_dag_waiting_human");

    // While pending, supervisor must NOT execute the waiting_human DAG.
    const pendingSummary = server.app.locals.superviseAgentDags();
    assert.equal(pendingSummary.executed.includes(dag.dag_id), false);
    assert.equal(pendingSummary.waiting_human.includes(dag.dag_id), true);
    await server.app.locals.waitForAgentDagSupervisorIdle();

    // Simulate approval persisting to store while in-memory wakeup was lost (restart / lease contention).
    resolveAgentDagGate({
      workspaceId: "default",
      gateId: gates[0]!.gate_id,
      approved: true,
      response: { note: "Approved offline" },
      resolvedBy: "tester",
    });
    assert.equal(getAgentDag("default", dag.dag_id)!.status, "waiting_human");
    assert.equal(hasActionableWaitingHumanWakeup(getAgentDag("default", dag.dag_id)!, undefined, { autoResumeOnly: true }), true);

    // P0-2: Supervisor tick MUST discover and execute the approved waiting_human DAG!
    const wakeupSummary = server.app.locals.superviseAgentDags();
    assert.equal(wakeupSummary.executed.includes(dag.dag_id), true, `Expected supervisor to execute approved DAG, got: ${JSON.stringify(wakeupSummary)}`);
    await server.app.locals.waitForAgentDagSupervisorIdle();

    const finalDag = getAgentDag("default", dag.dag_id)!;
    assert.equal(finalDag.status, "completed");
    assert.equal(finalDag.nodes.find((n) => n.node_id === workerNode.node.node_id)?.status, "completed");
  } finally {
    await server.close();
  }
});

test("P0-4: manually interrupting a follow-up turn seals carried-over coding Change Set back to awaiting_review", async () => {
  resetTestRoot();
  const { connectionId, model } = setupFixtureProvider();
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-batch-a-coding-"));
  fs.writeFileSync(path.join(workspaceRoot, "hello.txt"), "v1\n", "utf8");

  let providerEntered!: () => void;
  const entered = new Promise<void>((resolve) => { providerEntered = resolve; });
  const server = await startTestServer({
    conversation: {
      fetchImpl: withSyntheticProviderToolProbe(async (_url, init) => {
        providerEntered();
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("Aborted by user"), { name: "AbortError" }));
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }),
    },
  });

  try {
    const session = createSession({
      title: "Carry-over Change Set Stop Guard",
      provider_connection_id: connectionId,
      model,
    });
    saveSession(session);
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId: session.session_id,
      desktopInstanceId: "batch-a-desktop",
      capabilityId: "batch-a-coding-cap",
      rootPath: workspaceRoot,
      displayName: "Coding Workspace",
      access: "sandbox-write",
      scope: "session",
    });

    // Stage 1: Create initial pending Change Set (status = awaiting_review).
    applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "batch-a-op-1",
      operations: [{ kind: "write", path: "hello.txt", content: "v2\n" }],
    });
    const cs1 = finalizeConversationCodingTransaction(session);
    assert.ok(cs1);
    assert.equal(getConversationCodingTransaction(session.session_id)?.status, "awaiting_review");
    assert.equal(conversationChangeSetUpdating(cs1), false);

    // Reopen coding transaction (as happens when a follow-up turn edits in the same sandbox).
    applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "batch-a-op-2",
      operations: [{ kind: "write", path: "hello.txt", content: "v3\n" }],
    });
    assert.equal(getConversationCodingTransaction(session.session_id)?.status, "active");
    assert.equal(conversationChangeSetUpdating(cs1), true);

    // Run a follow-up turn and manually abort it via AbortController.
    const controller = new AbortController();
    const turnPromise = server.app.locals.streamConversationTurn({
      sessionId: session.session_id,
      content: "Continue editing hello.txt",
      signal: controller.signal,
      onDelta: () => {},
    });
    await entered;
    controller.abort(Object.assign(new Error("User clicked Stop"), { code: "conversation_manual_interrupt" }));
    await assert.rejects(() => turnPromise);

    // P0-4: Transaction MUST be sealed back to awaiting_review so Apply/Reject never deadlock on 409!
    assert.equal(getConversationCodingTransaction(session.session_id)?.status, "awaiting_review");
    assert.equal(conversationChangeSetUpdating(cs1), false);
  } finally {
    await server.close();
    fs.rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test("P0-5: unrecoverable Provider error over WebSocket emits conversation.error instead of conversation.completed", async () => {
  resetTestRoot();
  const { connectionId, model } = setupFixtureProvider();
  const app = createApp({
    conversation: {
      fetchImpl: withSyntheticProviderToolProbe(async () => new Response(
        JSON.stringify({ error: { message: "Invalid API key (401)", type: "authentication_error" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      )),
    },
  });
  const httpServer = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(httpServer);
  const port = await new Promise<number>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => {
      const address = httpServer.address();
      if (!address || typeof address === "string") throw new Error("Server address unavailable");
      resolve(address.port);
    });
  });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Trigger an unrecoverable 401 error",
      provider_connection_id: connectionId,
      model,
      defer_conversation_reply: true,
    });
    assert.equal(created.status, 201);
    const sessionId = created.body.session.session_id as string;

    const wsUrl = `ws://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/conversation`;
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const events: Array<Record<string, unknown>> = [];
    const terminalPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for terminal WS event; got: ${JSON.stringify(events.map((e) => e.type))}`)), 15_000);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
        events.push(parsed);
        if (["conversation.completed", "conversation.error", "conversation.interrupted", "conversation.blocked"].includes(String(parsed.type))) {
          clearTimeout(timer);
          resolve(parsed);
        }
      });
    });

    ws.send(JSON.stringify({
      type: "conversation.send",
      request_id: "req-unrecoverable-401",
      resume_latest_user: true,
      provider_connection_id: connectionId,
      model,
    }));

    const terminal = await terminalPromise;
    ws.close();
    assert.notEqual(terminal.type, "conversation.completed", `Unrecoverable 401 must NEVER emit conversation.completed: ${JSON.stringify(terminal)}`);
    assert.ok(
      ["conversation.error", "conversation.blocked", "conversation.interrupted"].includes(String(terminal.type)),
      `Unexpected terminal type: ${JSON.stringify(terminal)}`,
    );
  } finally {
    hub.close();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("P0-6: concurrent sibling finishing while another task is paused/resumed does not throw agent_dag_task_status_mismatch", async () => {
  resetTestRoot();
  const { connectionId, model, binding } = setupFixtureProvider();
  const owner = createSession({
    title: "Concurrent Reconcile Sync",
    provider_connection_id: connectionId,
    model,
  });
  saveSession(owner);

  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: owner.session_id,
    idempotencyKey: "batch-a-concurrent-sync",
    title: "Concurrent Pause/Resume DAG",
    objective: "Pause one parallel sibling while the other sibling completes cleanly.",
    orchestratorBinding: binding,
    createdBy: "test",
    policy: { max_concurrency: 2 },
  });
  const nodeA = addAgentDagTask({
    dag,
    name: "Worker A",
    objective: "TASK_A",
    binding,
    allowedTools: [],
    idempotencyKey: "worker-a",
  });
  const nodeB = addAgentDagTask({
    dag,
    name: "Worker B",
    objective: "TASK_B",
    binding,
    allowedTools: [],
    idempotencyKey: "worker-b",
  });
  saveAgentDag(dag);

  let aStarted!: () => void;
  const aEntered = new Promise<void>((resolve) => { aStarted = resolve; });
  let bStarted!: () => void;
  const bEntered = new Promise<void>((resolve) => { bStarted = resolve; });
  let releaseB!: () => void;
  const bHold = new Promise<void>((resolve) => { releaseB = resolve; });
  let aAttempts = 0;

  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      if (input.content?.includes("TASK_A")) {
        aAttempts += 1;
        if (aAttempts === 1) {
          aStarted();
          return await new Promise((_resolve, reject) => {
            const onAbort = () => reject(input.signal?.reason || new Error("Aborted"));
            if (input.signal?.aborted) onAbort();
            else input.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return {
          session: owner,
          assistantMessage: {
            message_id: `msg-a-${aAttempts}`,
            session_id: input.sessionId,
            role: "orchestrator",
            kind: "text",
            content: { text: "Worker A resumed and completed." },
            linked_run_id: null,
            linked_node_run_id: null,
            created_at: new Date().toISOString(),
          },
          toolRoundsUsed: 0,
        };
      }
      bStarted();
      await bHold;
      return {
        session: owner,
        assistantMessage: {
          message_id: "msg-b-1",
          session_id: input.sessionId,
          role: "orchestrator",
          kind: "text",
          content: { text: "Worker B completed cleanly." },
          linked_run_id: null,
          linked_node_run_id: null,
          created_at: new Date().toISOString(),
        },
        toolRoundsUsed: 0,
      };
    },
  });

  const runPromise = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  await Promise.all([aEntered, bEntered]);

  // Pause Worker A while Worker B is still running in the same dispatch pool.
  runner.interruptTask({
    workspaceId: "default",
    dagId: dag.dag_id,
    taskId: nodeA.task.task_id,
    mode: "pause",
    reason: "Pause A while B finishes",
  });

  // Now let Worker B finish — before P0-6 fix, Worker B's saveDag() crashed with agent_dag_task_status_mismatch!
  releaseB();

  // Wait briefly for B to complete, then resume A cleanly.
  await new Promise((r) => setTimeout(r, 150));
  const afterB = getAgentDag("default", dag.dag_id)!;
  assert.equal(afterB.nodes.find((n) => n.node_id === nodeB.node.node_id)?.status, "completed");

  runner.resumeTask({
    workspaceId: "default",
    dagId: dag.dag_id,
    taskId: nodeA.task.task_id,
    reason: "Resume A cleanly",
  });

  const firstResult = await runPromise;
  if (firstResult.status !== "completed") {
    await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  }
  const finalDag = getAgentDag("default", dag.dag_id)!;
  assert.equal(finalDag.status, "completed", `Expected DAG to complete without task_status_mismatch, got: ${JSON.stringify(finalDag.nodes.map((n) => ({ name: n.name, status: n.status })))}`);
  assert.equal(finalDag.nodes.find((n) => n.node_id === nodeA.node.node_id)?.status, "completed");
  assert.equal(finalDag.nodes.find((n) => n.node_id === nodeB.node.node_id)?.status, "completed");
});
